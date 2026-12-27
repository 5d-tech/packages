// Browser sign-in for one Portal connection. Tokens never enter chat state or the Agency credential store.
import { publicHttp } from "@pic-protocol/core/safe-http";
import {
  authorizationServerMetadataUrls,
  isResourceMetadataUrl,
  isScopeString,
  parseBearerChallenge,
} from "@portal-protocol/core/v1";
import { z } from "zod";
import { startLoopbackReceiver } from "./auth";
import { createPkcePair, createState } from "./oauthTokens";

const Resource = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()).nonempty(),
});
const Provider = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  revocation_endpoint: z.string().optional(),
  registration_endpoint: z.string().optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
});
const Client = z.object({ client_id: z.string().min(1) });
const Tokens = z.object({
  id_token: z.string().optional(),
  access_token: z.string().min(1),
  token_type: z.string().refine((value) => value.toLowerCase() === "bearer"),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().refine(isScopeString).optional(),
});
interface Grant {
  account?: string;
  revoke?: URL;
  tokens: z.infer<typeof Tokens>;
  endpoint: string;
  clientId: string;
  scope: string;
}

export interface SignInPrompt {
  id: string;
  resource: string;
  scope: string;
  reason?: string;
  additionalScope?: string;
  waiting: boolean;
}

/** Only an explicitly local agent can direct the browser or the CLI to a loopback provider. */
function local(url: URL): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** Validate before discovery, before opening the browser and before sending any grant. */
function endpoint(value: string, allowLocal: boolean): URL {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    (local(url)
      ? !allowLocal || !["http:", "https:"].includes(url.protocol)
      : url.protocol !== "https:")
  )
    throw new Error("Unsafe Portal OAuth endpoint");
  return url;
}

/** Bound discovery and exchange requests and refuse redirects, including same-origin redirects. */
async function request(
  url: URL,
  signal: AbortSignal,
  body?: URLSearchParams | string,
) {
  const options = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    method: body === undefined ? ("GET" as const) : ("POST" as const),
    headers: {
      accept: "application/json",
      "content-type":
        body instanceof URLSearchParams
          ? "application/x-www-form-urlencoded"
          : "application/json",
    },
    body: body?.toString(),
  };
  if (local(url)) return fetch(url, { ...options, redirect: "error" });
  const result = await publicHttp(url.href, {
    ...options,
    maxRedirects: 0,
    maxBytes: 1024 * 1024,
  });
  return new Response(Uint8Array.from(result.body), { status: result.status });
}

export class ChatOAuthHttpError extends Error {
  constructor(
    step: string,
    readonly status: number,
  ) {
    super(`Portal ${step} failed (HTTP ${status})`);
  }
}

/** Keep OAuth error bodies, which may contain codes or tokens, out of diagnostics. */
async function read<T>(
  response: Response,
  schema: z.ZodType<T>,
  step: string,
): Promise<T> {
  if (!response.ok) throw new ChatOAuthHttpError(step, response.status);
  const result = schema.safeParse(await response.json().catch(() => undefined));
  if (!result.success) throw new Error(`Invalid Portal ${step} response`);
  return result.data;
}

/** Discover only the first issuer and require exact resource and issuer matches. */
async function discover(
  resource: string,
  metadata: string,
  signal: AbortSignal,
) {
  const agent = endpoint(resource, true);
  const allowLocal = local(agent);
  if (!isResourceMetadataUrl(metadata))
    throw new Error("Invalid Portal resource metadata URL");
  const info = await read(
    await request(endpoint(metadata, allowLocal), signal),
    Resource,
    "resource discovery",
  );
  if (info.resource !== resource)
    throw new Error("Portal OAuth resource mismatch");
  const issuer = info.authorization_servers[0];
  if (!issuer || endpoint(issuer, allowLocal).search)
    throw new Error("Invalid Portal OAuth issuer");
  for (const path of authorizationServerMetadataUrls(issuer) ?? []) {
    const response = await request(endpoint(path, allowLocal), signal);
    if (!response.ok) {
      await response.body?.cancel();
      continue;
    }
    const server = await read(response, Provider, "issuer discovery");
    if (server.issuer !== issuer)
      throw new Error("Portal OAuth issuer mismatch");
    if (
      server.code_challenge_methods_supported &&
      !server.code_challenge_methods_supported.includes("S256")
    )
      throw new Error("Portal OAuth provider does not support S256 PKCE");
    if (!server.registration_endpoint)
      throw new Error(
        "Portal OAuth provider does not offer dynamic client registration",
      );
    return {
      issuer,
      requireIssuer: server.authorization_response_iss_parameter_supported,
      revoke: server.revocation_endpoint
        ? endpoint(server.revocation_endpoint, allowLocal)
        : undefined,
      register: endpoint(server.registration_endpoint, allowLocal),
      authorize: endpoint(server.authorization_endpoint, allowLocal),
      token: endpoint(server.token_endpoint, allowLocal),
    };
  }
  throw new Error("Portal OAuth provider discovery failed");
}

/** Register a public native client for this ephemeral loopback port and redeem a PKCE-bound code. */
async function login(
  resource: string,
  metadata: string,
  scope: string,
  open: (url: string) => void,
  signal: AbortSignal,
): Promise<Grant> {
  const provider = await discover(resource, metadata, signal);
  const state = createState();
  const nonce = createState();
  const receiver = await startLoopbackReceiver(state, 300_000, provider);
  signal.addEventListener("abort", receiver.close, { once: true });
  try {
    signal.throwIfAborted();
    const redirect_uri = receiver.redirectUri;
    const registration = await request(
      provider.register,
      signal,
      JSON.stringify({
        client_name: "aex chat",
        application_type: "native",
        redirect_uris: [redirect_uri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    );
    const { client_id } = await read(
      registration,
      Client,
      "client registration",
    );
    const { verifier, challenge } = createPkcePair();
    const common = { client_id, redirect_uri, resource };
    const url = provider.authorize;
    for (const [key, value] of Object.entries({
      ...common,
      response_type: "code",
      nonce,
      state,
      scope,
      code_challenge_method: "S256",
      code_challenge: challenge,
    }))
      url.searchParams.set(key, value);
    signal.throwIfAborted();
    open(url.href);
    const code = await receiver.code;
    const params = new URLSearchParams({
      ...common,
      code,
      grant_type: "authorization_code",
      code_verifier: verifier,
    });
    const tokens = await read(
      await request(provider.token, signal, params),
      Tokens,
      "token exchange",
    );
    if (
      tokens.scope !== undefined &&
      !scope.split(" ").every((s) => tokens.scope?.split(" ").includes(s))
    )
      throw new Error("Portal sign-in did not grant the requested permissions");
    return {
      tokens,
      account: accountLabel(tokens.id_token, provider.issuer, client_id, nonce),
      revoke: provider.revoke,
      endpoint: provider.token.href,
      clientId: client_id,
      scope,
    };
  } finally {
    signal.removeEventListener("abort", receiver.close);
    receiver.close();
  }
}

/** Display only claims received directly from the discovered token endpoint in this code exchange. */
function accountLabel(
  idToken: string | undefined,
  issuer: string,
  client: string,
  nonce: string,
) {
  const payload = idToken?.split(".")[1];
  if (!payload) return;
  try {
    const claims = z
      .object({
        iss: z.literal(issuer),
        aud: z.literal(client),
        nonce: z.literal(nonce),
        exp: z.number().gt(Date.now() / 1000),
        sub: z.string().min(1),
        name: z.string().optional(),
        email: z.string().optional(),
      })
      .parse(JSON.parse(Buffer.from(payload, "base64url").toString()));
    return claims.name || claims.email || claims.sub;
  } catch {
    return undefined;
  }
}

/** One agent connection owns discovery, pending consent and the current bearer grant. */
export class ChatOAuth {
  metadata?: string;
  onPrompt?: (prompt?: SignInPrompt) => void;
  onGrant?: (scope: string) => void;
  #resource = "";
  #grant?: Grant;
  #pending?: {
    id: string;
    confirm: (ok: boolean) => void;
    abort: AbortController;
  };
  #refreshing?: Promise<void>;
  readonly #lifetime = new AbortController();
  readonly fetch: typeof fetch;

  constructor(
    private readonly open: (url: string) => void,
    transport: typeof fetch,
  ) {
    this.fetch = Object.assign(this.#send.bind(this, transport), {
      preconnect: transport.preconnect,
    });
  }

  /** Only the visible prompt can start the browser. Cancellation also stops a pending callback. */
  answer(id: string, allow: boolean) {
    const pending = this.#pending;
    if (!pending || pending.id !== id) return;
    pending.confirm(allow);
    if (!allow) pending.abort.abort();
  }

  /** OAuth permits omitting scope when the requested permissions were granted unchanged. */
  get grantedScope() {
    return this.#grant?.tokens.scope ?? this.#grant?.scope;
  }

  /** A missing identity claim still leaves a signed-in connection. */
  get status() {
    if (this.#grant)
      return this.#grant.account
        ? `Signed in as ${this.#grant.account}`
        : "Signed in";
    return undefined;
  }

  /** Drop the local grant even if the issuer is unreachable. */
  async signOut() {
    const grant = this.#grant;
    this.dispose();
    if (!grant?.revoke) return;
    const { refresh_token, access_token } = grant.tokens;
    for (const token of [refresh_token, access_token]) {
      if (!token) continue;
      const response = await request(
        grant.revoke,
        AbortSignal.timeout(10000),
        new URLSearchParams({ client_id: grant.clientId, token }),
      );
      if (response.ok) {
        await response.body?.cancel();
        continue;
      }
      // Some servers can revoke refresh tokens but cannot revoke self-contained access tokens.
      const unsupported = z.object({
        error: z.literal("unsupported_token_type"),
      });
      if (
        response.status === 400 &&
        unsupported.safeParse(await response.json().catch(() => undefined))
          .success
      )
        continue;
      throw new Error("Portal token revocation failed");
    }
  }

  /** Cancel any outstanding sign-in on a URL change or terminal exit. */
  dispose() {
    this.#lifetime.abort();
    if (this.#pending) this.answer(this.#pending.id, false);
    this.#grant = undefined;
  }

  /** Ask before opening a browser, including on an HTTP challenge before session creation. */
  async signIn(scope: string, reason?: string): Promise<boolean> {
    const metadata = this.metadata;
    if (
      !metadata ||
      !this.onPrompt ||
      this.#pending ||
      this.#lifetime.signal.aborted
    )
      return false;
    if (!isScopeString(scope)) return false;
    const granted = this.grantedScope;
    const existing = new Set(granted?.split(" "));
    const additionalScope = granted
      ? scope
          .split(" ")
          .filter((s) => !existing.has(s))
          .join(" ") || undefined
      : undefined;
    const prompt = {
      additionalScope,
      id: crypto.randomUUID(),
      resource: this.#resource,
      scope,
      reason,
      waiting: false,
    };
    const consent = Promise.withResolvers<boolean>();
    const abort = new AbortController();
    this.#pending = { id: prompt.id, confirm: consent.resolve, abort };
    try {
      this.onPrompt(prompt);
      if (!(await consent.promise)) return false;
      this.onPrompt({ ...prompt, waiting: true });
      const grant = await login(
        this.#resource,
        metadata,
        scope,
        this.open,
        abort.signal,
      );
      abort.signal.throwIfAborted();
      this.#grant = grant;
      this.onGrant?.(grant.tokens.scope ?? grant.scope);
      return true;
    } catch (error) {
      if (abort.signal.aborted) return false;
      throw error;
    } finally {
      this.#pending = undefined;
      this.onPrompt(undefined);
    }
  }

  /** Share a single refresh among a reconnecting event stream and concurrent commands. */
  async #refresh(grant: Grant, refresh_token: string) {
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token,
      client_id: grant.clientId,
      resource: this.#resource,
    });
    const response = await request(
      new URL(grant.endpoint),
      this.#lifetime.signal,
      params,
    );
    const tokens = await read(response, Tokens, "token refresh");
    tokens.refresh_token ??= refresh_token;
    if (this.#grant !== grant) return;
    const previous = this.grantedScope;
    tokens.scope ??= previous;
    this.#grant = { ...grant, tokens };
    if (tokens.scope && tokens.scope !== previous) this.onGrant?.(tokens.scope);
  }

  /** Bind to the SDK-selected protocol root on session creation. Retry a rejected request at most once. */
  async #send(
    transport: typeof fetch,
    input: string | URL | Request,
    init?: RequestInit,
  ) {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.origin + url.pathname;
    if (
      !this.#resource &&
      init?.method === "POST" &&
      /\/(portal|agentrpc)\.v1\/sessions$/.test(path)
    )
      this.#resource = path.slice(0, -"/sessions".length);
    if (
      !this.#resource ||
      !path.startsWith(`${this.#resource}/`) ||
      path === `${this.#resource}/`
    )
      return transport(input, init);
    const send = () => {
      const headers = new Headers(init?.headers);
      if (this.#grant)
        headers.set(
          "authorization",
          `Bearer ${this.#grant.tokens.access_token}`,
        );
      return transport(input, { ...init, headers, redirect: "error" });
    };
    const grant = this.#grant;
    const response = await send();
    if (response.status !== 401 && response.status !== 403) return response;
    const challenge = parseBearerChallenge(
      response.headers.get("www-authenticate") ?? "",
    );
    if (
      !challenge ||
      (response.status === 403 && challenge.error !== "insufficient_scope") ||
      init?.body instanceof ReadableStream ||
      this.#lifetime.signal.aborted
    )
      return response;
    if (grant === this.#grant) {
      if (challenge.resource_metadata)
        this.metadata = challenge.resource_metadata;
      if (
        response.status === 401 &&
        challenge.error === "invalid_token" &&
        grant?.tokens.refresh_token
      ) {
        this.#refreshing ??= this.#refresh(
          grant,
          grant.tokens.refresh_token,
        ).finally(() => {
          this.#refreshing = undefined;
        });
        await this.#refreshing;
      } else if (
        !(await this.signIn(challenge.scope ?? grant?.scope ?? "openid"))
      )
        return response;
    }
    await response.body?.cancel();
    return send();
  }
}
