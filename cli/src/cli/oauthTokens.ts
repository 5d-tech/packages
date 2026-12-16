// The OAuth 2.0 wire calls `aex` makes to Agency's authorization server
// (better-auth's oauth-provider, mounted under `/api/auth/oauth2`), plus the
// PKCE and state values a login needs.
//
// `aex` is a public client (no secret), so every grant is bound by something
// else: the authorization code by its PKCE verifier (RFC 7636, S256 only),
// a refresh token by rotation (each use returns a new one; replaying a used
// one revokes the login). Every token request names the `resource`
// CLI_TOKEN_AUDIENCE (RFC 8707), which is what makes the platform return a
// JWT access token the RPC surface accepts.
//
// This module only speaks the protocol. The login flows are in auth.ts, and
// the refresh-on-expiry logic in rpcClient.ts.

import { createHash, randomBytes } from "node:crypto";
import { type JsonObject, parseJsonObjectText } from "@portal-protocol/core/v1";
import { CLI_CLIENT_ID, CLI_TOKEN_AUDIENCE } from "./cliAuth";
import { jsonNonEmptyString, jsonNumber, jsonString } from "./json";

/** The tokens one successful token request returns. */
export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  /** ISO timestamp the access token expires at, when the server said. */
  accessTokenExpiresAt?: string;
  /** The space-delimited scope set the tokens carry. */
  scope?: string;
}

/**
 * A token endpoint refusal. `error` is the RFC 6749 §5.2 code
 * (`invalid_grant`, `invalid_client`, …) when the server sent one.
 */
export class TokenEndpointError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly error: string | undefined,
  ) {
    super(message);
    this.name = "TokenEndpointError";
  }

  /**
   * True when the refusal means the grant itself is dead (expired, revoked,
   * replayed, or for a client the server no longer knows), so only a new
   * login can help. A server error or an outage is not.
   */
  get grantIsDead(): boolean {
    return this.error === "invalid_grant" || this.error === "invalid_client";
  }
}

/** A PKCE verifier and its S256 challenge (RFC 7636 §4.1–4.2). */
export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** Makes a fresh PKCE pair: 32 random bytes as the base64url verifier. */
export function createPkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** Makes a fresh `state` value: 16 random bytes, base64url. */
export function createState(): string {
  return randomBytes(16).toString("base64url");
}

/** What the authorization URL carries for one login attempt. */
export interface AuthorizeRequest {
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope: string;
}

/**
 * Builds the authorization endpoint URL on `webOrigin`, the origin the user
 * signs in on (the web app; in local development it is not the API origin).
 */
export function buildAuthorizeUrl(
  webOrigin: string,
  request: AuthorizeRequest,
): string {
  const url = new URL("/api/auth/oauth2/authorize", webOrigin);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", CLI_CLIENT_ID);
  url.searchParams.set("redirect_uri", request.redirectUri);
  url.searchParams.set("scope", request.scope);
  url.searchParams.set("state", request.state);
  url.searchParams.set("code_challenge", request.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/**
 * Redeems an authorization code with its PKCE verifier. `redirectUri` must be
 * the exact one the authorization request used.
 */
export async function exchangeAuthorizationCode(
  platformUrl: string,
  grant: { code: string; codeVerifier: string; redirectUri: string },
  fetchImpl: typeof fetch = fetch,
): Promise<TokenSet> {
  return requestTokens(
    platformUrl,
    {
      grant_type: "authorization_code",
      code: grant.code,
      code_verifier: grant.codeVerifier,
      redirect_uri: grant.redirectUri,
    },
    fetchImpl,
  );
}

/**
 * Trades a refresh token for new tokens. The old refresh token is spent: the
 * caller must store the returned one before anything else uses the login.
 */
export async function refreshTokens(
  platformUrl: string,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TokenSet> {
  return requestTokens(
    platformUrl,
    { grant_type: "refresh_token", refresh_token: refreshToken },
    fetchImpl,
  );
}

/** The result of a revocation request. */
export type RevokeOutcome =
  | { kind: "revoked" }
  /** The server does not know the token: it is already revoked or expired. */
  | { kind: "already_invalid" }
  | { kind: "failed"; detail: string };

/**
 * Revokes a refresh token (RFC 7009). The server answers 400
 * `invalid_request` for a token it no longer knows, which is the logged-out
 * end state, not a failure. Never throws.
 */
export async function revokeRefreshToken(
  platformUrl: string,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RevokeOutcome> {
  let res: Response;
  try {
    res = await fetchImpl(`${platformUrl}/api/auth/oauth2/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLI_CLIENT_ID,
        token: refreshToken,
        token_type_hint: "refresh_token",
      }),
    });
  } catch {
    return { kind: "failed", detail: "the backend could not be reached" };
  }
  if (res.ok) return { kind: "revoked" };
  const body = parseJsonObjectText(await res.text().catch(() => ""));
  if (res.status === 400 && jsonString(body?.error) === "invalid_request") {
    return { kind: "already_invalid" };
  }
  return {
    kind: "failed",
    detail: `the backend refused the revocation (${res.status} ${res.statusText})`,
  };
}

/**
 * POSTs one form-encoded token request as the `aex` client for the CLI
 * audience, and parses the token response. Throws TokenEndpointError on a
 * refusal or a response without both tokens.
 */
async function requestTokens(
  platformUrl: string,
  params: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<TokenSet> {
  const res = await fetchImpl(`${platformUrl}/api/auth/oauth2/token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      ...params,
      client_id: CLI_CLIENT_ID,
      resource: CLI_TOKEN_AUDIENCE,
    }),
  });
  const body = parseJsonObjectText(await res.text().catch(() => ""));
  const tokens = res.ok ? parseTokenResponse(body) : undefined;
  if (tokens) return tokens;
  const error = jsonString(body?.error);
  const description = jsonString(body?.error_description);
  throw new TokenEndpointError(
    `token request failed: ${description ?? error ?? `${res.status} ${res.statusText}`}`,
    res.status,
    error,
  );
}

/** Reads a token response, or undefined when either token is missing. */
function parseTokenResponse(
  body: JsonObject | undefined,
): TokenSet | undefined {
  const accessToken = jsonNonEmptyString(body?.access_token);
  const refreshToken = jsonNonEmptyString(body?.refresh_token);
  if (!accessToken || !refreshToken) return undefined;
  const tokens: TokenSet = { accessToken, refreshToken };
  const expiresIn = jsonNumber(body?.expires_in);
  if (expiresIn !== undefined) {
    tokens.accessTokenExpiresAt = new Date(
      Date.now() + expiresIn * 1000,
    ).toISOString();
  }
  const scope = jsonString(body?.scope);
  if (scope !== undefined) tokens.scope = scope;
  return tokens;
}
