// Host-owned MCP OAuth sessions: PKCE enrollment and serialized, issuer-bound token refresh.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type {
  OAuthClientProvider,
  OAuthDiscoveryState,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  type OAuthClientInformation,
  OAuthClientInformationSchema,
  type OAuthMetadata,
  OAuthMetadataSchema,
  type OAuthProtectedResourceMetadata,
  OAuthProtectedResourceMetadataSchema,
  type OAuthTokens,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
import { connectorUrl } from "./connectors";
import type { CredentialResolver } from "./contracts";
import { boundedText } from "./http";
import { publicHttp } from "./safe-http";
import { readPrivate, storageKey, withFileLock, writePrivate } from "./storage";

const Discovery = z.object({
  authorizationServerUrl: z.string(),
  resourceMetadataUrl: z.string().optional(),
  resourceMetadata: OAuthProtectedResourceMetadataSchema.optional(),
  authorizationServerMetadata: OAuthMetadataSchema,
});
const Session = z.object({
  endpoint: z.string(),
  redirectUrl: z.string(),
  client: OAuthClientInformationSchema.optional(),
  tokens: OAuthTokensSchema.optional(),
  expiresAt: z.number().optional(),
  discovery: Discovery.optional(),
});
export interface ConnectorOAuthSession {
  endpoint: string;
  redirectUrl: string;
  client?: OAuthClientInformation;
  tokens?: OAuthTokens;
  expiresAt?: number;
  discovery?: {
    authorizationServerUrl: string;
    resourceMetadataUrl?: string;
    resourceMetadata?: OAuthProtectedResourceMetadata;
    authorizationServerMetadata: OAuthMetadata;
  };
}
/** A transaction must serialize refreshes across every process using this account. */
export interface ConnectorOAuthStore {
  transaction<T>(
    operation: (
      session: ConnectorOAuthSession | undefined,
      save: (session: ConnectorOAuthSession) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T>;
}

/** Stores tokens separately from public configuration, with atomic private files and process locks. */
export function fileConnectorOAuthStore(
  directory: string,
  account: string,
): ConnectorOAuthStore {
  const root = join(directory, storageKey(account));
  const path = join(root, "oauth.json");
  return {
    transaction(operation) {
      return withFileLock(root, async () => {
        const text = await readPrivate(path, 64 * 1024);
        const session =
          text === undefined ? undefined : Session.parse(JSON.parse(text));
        return operation(session, async (next) => {
          const value = JSON.stringify(Session.parse(next));
          if (Buffer.byteLength(value) > 64 * 1024)
            throw new Error("OAuth session exceeds storage limit");
          await writePrivate(path, value);
        });
      });
    },
  };
}

/** Accepts only secure discovery/authorization URLs, never embedded credentials or fragments. */
function secureUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error(
      "OAuth endpoints must use HTTPS without embedded credentials or fragments",
    );
  return url;
}

/** Uses checked public addresses and pinned sockets for server-selected OAuth metadata endpoints. */
async function oauthFetch(
  input: string | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = secureUrl(String(input));
  const method = init?.method ?? "GET";
  if (method !== "GET" && method !== "POST")
    throw new Error("Unexpected OAuth method");
  const body = z
    .union([z.string().max(65536), z.instanceof(URLSearchParams)])
    .nullish()
    .parse(init?.body);
  const headers = new Headers(init?.headers);
  const result = await publicHttp(url.href, {
    method,
    body: body == null ? undefined : String(body),
    headers: Object.fromEntries(headers),
    maxRedirects: 0,
    maxBytes: 1024 * 1024,
    signal: AbortSignal.any([
      init?.signal ?? new AbortController().signal,
      AbortSignal.timeout(30_000),
    ]),
  });
  return new Response(Uint8Array.from(result.body), {
    status: result.status,
    headers: result.headers,
  });
}

/** Adds size, redirect and time limits even when a host supplies its own network transport. */
function boundedFetch(
  request: typeof oauthFetch,
  signal?: AbortSignal,
): typeof oauthFetch {
  return async (input, init) => {
    secureUrl(String(input));
    const response = await request(input, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([
        init?.signal ?? new AbortController().signal,
        signal ?? new AbortController().signal,
        AbortSignal.timeout(30_000),
      ]),
    });
    return new Response(await boundedText(response, 1024 * 1024), {
      status: response.status,
      headers: response.headers,
    });
  };
}

/** Checks discovery before the SDK can send registration data, refresh tokens or authorization codes. */
function checkedDiscovery(
  value: OAuthDiscoveryState,
): z.infer<typeof Discovery> {
  const parsed = Discovery.parse(value);
  const issuer = secureUrl(parsed.authorizationServerUrl);
  const metadata = parsed.authorizationServerMetadata;
  if (
    secureUrl(metadata.issuer).href !== issuer.href ||
    !metadata.code_challenge_methods_supported?.includes("S256")
  )
    throw new Error("OAuth issuer mismatch or missing S256 PKCE support");
  for (const endpoint of [
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.registration_endpoint,
  ])
    if (endpoint) secureUrl(endpoint);
  return parsed;
}

/** Adapts a locked session to the SDK without exposing host credential storage to an MCP server. */
function sessionProvider(
  session: ConnectorOAuthSession,
  save: (session: ConnectorOAuthSession) => Promise<void>,
  interaction?: {
    state: string;
    redirect(url: URL): Promise<void>;
  },
): OAuthClientProvider {
  let verifier: string | undefined;
  return {
    redirectUrl: session.redirectUrl,
    clientMetadata: {
      client_name: "AEX",
      redirect_uris: [session.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    state: () => interaction?.state ?? "",
    clientInformation: () => session.client,
    async saveClientInformation(client) {
      session.client = client;
    },
    tokens: () => session.tokens,
    async saveTokens(tokens) {
      if (
        tokens.token_type.toLowerCase() !== "bearer" ||
        !tokens.issuer ||
        tokens.issuer !== session.discovery?.authorizationServerUrl
      )
        throw new Error("OAuth token issuer or type mismatch");
      session.tokens = {
        ...tokens,
        refresh_token: tokens.refresh_token ?? session.tokens?.refresh_token,
      };
      session.expiresAt =
        tokens.expires_in === undefined
          ? undefined
          : Date.now() + tokens.expires_in * 1000;
      await save(session);
    },
    async redirectToAuthorization(url) {
      secureUrl(url.href);
      if (!interaction)
        throw new Error(
          "Connector needs OAuth login; run aex credentials configure INSTANCE --oauth",
        );
      await interaction.redirect(url);
    },
    async saveCodeVerifier(value) {
      verifier = value;
    },
    async invalidateCredentials(scope) {
      // A failed new login must not replace the account's previous working session.
      if (!interaction) {
        if (scope === "tokens" || scope === "all") {
          delete session.tokens;
          delete session.expiresAt;
        }
        if (scope === "client" || scope === "all") delete session.client;
        if (scope === "discovery" || scope === "all") delete session.discovery;
        await save(session);
      }
      // Do not replay a rejected refresh token or silently start registration from a running agent.
      throw new Error(
        "Connector OAuth credentials were rejected; sign in again",
      );
    },
    async codeVerifier() {
      if (!verifier) throw new Error("Missing OAuth PKCE verifier");
      return verifier;
    },
    discoveryState() {
      return session.discovery;
    },
    async saveDiscoveryState(value) {
      const discovery = checkedDiscovery(value);
      if (
        session.client?.issuer &&
        secureUrl(session.client.issuer).href !==
          secureUrl(discovery.authorizationServerUrl).href
      )
        throw new Error("OAuth client belongs to a different issuer");
      session.discovery = discovery;
    },
  };
}

/** Keeps authorization-server error bodies and tokens out of CLI diagnostics. */
async function authorize(
  provider: OAuthClientProvider,
  options: Parameters<
    typeof import("@modelcontextprotocol/sdk/client/auth.js").auth
  >[1],
) {
  const { auth } = await import("@modelcontextprotocol/sdk/client/auth.js");
  try {
    return await auth(provider, options);
  } catch {
    throw new Error(
      "Connector OAuth authorization failed or was cancelled; check registration and sign in again",
    );
  }
}

/** Completes explicit host-side consent; callback state and issuer are checked before exchanging the code. */
export async function authorizeConnectorOAuth(options: {
  endpoint: string;
  store: ConnectorOAuthStore;
  redirectUrl: string;
  authorizationResponse(url: URL): Promise<URL>;
  clientId?: string;
  issuer?: string;
  signal?: AbortSignal;
  fetch?: typeof oauthFetch;
}): Promise<void> {
  const endpoint = connectorUrl(options.endpoint);
  secureUrl(endpoint);
  const redirect = new URL(options.redirectUrl);
  if (
    redirect.protocol !== "http:" ||
    redirect.hostname !== "127.0.0.1" ||
    redirect.username ||
    redirect.password ||
    redirect.search ||
    redirect.hash
  )
    throw new Error("OAuth callback must be an HTTP IPv4 loopback URL");
  await options.store.transaction(async (_old, save) => {
    const session: ConnectorOAuthSession = {
      endpoint,
      redirectUrl: redirect.href,
    };
    if (options.clientId) {
      if (!options.issuer)
        throw new Error("A pre-registered OAuth client requires --issuer");
      secureUrl(options.issuer);
      session.client = { client_id: options.clientId, issuer: options.issuer };
    }
    const state = randomBytes(32).toString("base64url");
    let callback: URL | undefined;
    const provider = sessionProvider(session, save, {
      state,
      async redirect(url) {
        callback = await options.authorizationResponse(url);
      },
    });
    const common = {
      serverUrl: endpoint,
      fetchFn: boundedFetch(options.fetch ?? oauthFetch, options.signal),
    };
    if ((await authorize(provider, common)) !== "REDIRECT" || !callback)
      throw new Error("OAuth authorization did not redirect");
    const result = new URL(callback);
    if (
      result.origin !== redirect.origin ||
      result.pathname !== redirect.pathname ||
      result.hash ||
      result.searchParams.getAll("state").length !== 1 ||
      result.searchParams.get("state") !== state
    )
      throw new Error("OAuth callback state mismatch");
    const issuer = result.searchParams.get("iss");
    const issuerRequired =
      session.discovery?.authorizationServerMetadata
        .authorization_response_iss_parameter_supported === true;
    if (
      (issuerRequired && !issuer) ||
      (issuer &&
        (result.searchParams.getAll("iss").length !== 1 ||
          secureUrl(issuer).href !==
            secureUrl(session.discovery?.authorizationServerUrl ?? "").href))
    )
      throw new Error("OAuth callback issuer mismatch");
    if (result.searchParams.has("error"))
      throw new Error("OAuth authorization was declined");
    const code = result.searchParams.get("code");
    if (!code || result.searchParams.getAll("code").length !== 1)
      throw new Error("Missing OAuth authorization code");
    if (
      (await authorize(provider, { ...common, authorizationCode: code })) !==
      "AUTHORIZED"
    )
      throw new Error("OAuth login did not complete");
  });
}

/** Returns only an access token, refreshing under the account lock and refusing endpoint changes. */
export function connectorOAuthCredential(options: {
  endpoint: string;
  store: ConnectorOAuthStore;
  fetch?: typeof oauthFetch;
}): CredentialResolver {
  const endpoint = connectorUrl(options.endpoint);
  /** Refreshes only the rejected version so concurrent requests cannot rotate the same token twice. */
  async function resolve(rejected?: string): Promise<string> {
    return options.store.transaction(async (session, save) => {
      if (
        !session ||
        session.endpoint !== endpoint ||
        !session.tokens ||
        !session.discovery
      )
        throw new Error("Connector needs OAuth login for this endpoint");
      checkedDiscovery(session.discovery);
      if (session.tokens.issuer !== session.discovery.authorizationServerUrl)
        throw new Error("Stored OAuth issuer mismatch");
      if (
        session.tokens.access_token !== rejected &&
        (session.expiresAt === undefined ||
          session.expiresAt > Date.now() + 60_000)
      )
        return session.tokens.access_token;
      if (!session.tokens.refresh_token)
        throw new Error("Connector OAuth session expired; sign in again");
      if (
        (await authorize(sessionProvider(session, save), {
          serverUrl: endpoint,
          fetchFn: boundedFetch(options.fetch ?? oauthFetch),
        })) !== "AUTHORIZED"
      )
        throw new Error("Connector OAuth refresh requires sign-in");
      return session.tokens.access_token;
    });
  }
  return { resolve: () => resolve(), refresh: resolve };
}
