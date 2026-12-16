// Authenticated platform client for `aex` commands that talk to Agency (the
// plain-JSON AppService calls in platformApi.ts).
//
// Every call carries `Authorization: Bearer <JWT access token>`. Access tokens
// are short-lived by design; this module refreshes them transparently with the
// stored refresh token (the OAuth `refresh_token` grant, see oauthTokens.ts)
// when the cached one is missing or near expiry, and once more on an
// Unauthenticated response before retrying the RPC a single time. A dead
// login (revoked, expired, or a replayed refresh token) surfaces as
// `NotLoggedInError` telling the user to run `aex login`.
//
// Each refresh spends the stored refresh token, so refreshes are serialized:
// within this process by sharing one in-flight refresh, across processes by
// the per-origin credential lock (credentials.ts), under which the file is
// read again — another process may have rotated the token already.

import { parseJsonObjectText } from "@portal-protocol/core/v1";
import {
  hasLegacyCredential,
  loadCredentials,
  type OAuthCredential,
  saveCredentials,
  withCredentialLock,
} from "./credentials";
import {
  refreshTokens,
  TokenEndpointError,
  type TokenSet,
} from "./oauthTokens";
import {
  type AppServiceClient,
  Code,
  createAppServiceClient,
  PlatformError,
} from "./platformApi";

/** Builds a platform client that sends no credentials. */
export function createAnonymousAppClient(
  platformUrl: string,
): AppServiceClient {
  return createAppServiceClient(platformUrl, async () => undefined);
}

/** Thrown when a command needs credentials that are absent or no longer valid. */
export class NotLoggedInError extends Error {
  constructor(message = "not logged in — run `aex login`") {
    super(message);
    this.name = "NotLoggedInError";
  }
}

/**
 * True when a failure means the stored login is dead for good: a refused
 * refresh (`NotLoggedInError`) or a server-side Unauthenticated. Background
 * loops stop on it instead of retrying, since each retry asks the
 * authorization server for a token again and cannot succeed.
 */
export function isLoginDead(cause: unknown): boolean {
  return (
    cause instanceof NotLoggedInError ||
    (cause instanceof PlatformError && cause.code === Code.Unauthenticated)
  );
}

/**
 * Human-readable message for a CLI command failure. PlatformError prefixes its
 * message with the code ("[unauthenticated] …"); commands print the raw
 * message instead so users see "not logged in — run `aex login`" rather than
 * protocol bracket noise.
 *
 * Takes the raw caught value because that is what a `catch` binds: JavaScript
 * permits throwing anything, so the narrowing belongs here, once, rather than
 * at every command that reports a failure.
 */
export function cliErrorMessage(cause: unknown): string {
  if (cause instanceof PlatformError) return cause.rawMessage;
  return cause instanceof Error ? cause.message : String(cause);
}

/** Refresh when the cached access token has less life left than this. */
const REFRESH_SKEW_MS = 30_000;

/**
 * Decodes a compact JWT's `exp` claim (ms epoch) without verifying — the CLI
 * only needs a refresh hint; the backend does the real verification. Returns
 * null for anything unparsable.
 */
export function decodeJwtExpiryMs(token: string): number | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const decoded = parseJsonObjectText(
      Buffer.from(payload, "base64url").toString("utf8"),
    );
    const exp = decoded?.exp;
    return Number(exp) === exp && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** True when the credential's cached access token has life left. */
function hasFreshAccessToken(
  credential: OAuthCredential,
): credential is OAuthCredential & { accessToken: string } {
  const expiresAt = credential.accessTokenExpiresAt
    ? Date.parse(credential.accessTokenExpiresAt)
    : Number.NaN;
  return (
    credential.accessToken !== undefined &&
    Number.isFinite(expiresAt) &&
    expiresAt - Date.now() > REFRESH_SKEW_MS
  );
}

/** The stored credential for a freshly issued token set. */
export function credentialFromTokens(tokens: TokenSet): OAuthCredential {
  const credential: OAuthCredential = {
    kind: "oauth2",
    refreshToken: tokens.refreshToken,
    accessToken: tokens.accessToken,
  };
  const expiresAt =
    tokens.accessTokenExpiresAt ??
    (() => {
      const expiryMs = decodeJwtExpiryMs(tokens.accessToken);
      return expiryMs ? new Date(expiryMs).toISOString() : undefined;
    })();
  if (expiresAt !== undefined) credential.accessTokenExpiresAt = expiresAt;
  if (tokens.scope !== undefined) credential.scope = tokens.scope;
  return credential;
}

/**
 * Refreshes `held` under the origin's credential lock and stores the result.
 * Under the lock the file is read again: when another process already
 * rotated the refresh token, its fresh access token is used as is (or its
 * new refresh token is spent, if that access token is stale too or `force`d
 * by a 401). Throws `NotLoggedInError` when the server refuses the grant.
 */
async function refreshStoredCredential(
  platformUrl: string,
  held: OAuthCredential,
  force: boolean,
  fetchImpl: typeof fetch,
): Promise<OAuthCredential> {
  return withCredentialLock(platformUrl, async () => {
    const stored = await loadCredentials(platformUrl);
    if (!stored) throw new NotLoggedInError();
    const rotatedElsewhere = stored.refreshToken !== held.refreshToken;
    if (rotatedElsewhere && hasFreshAccessToken(stored)) return stored;
    // `force` asks for a token other than the one the server just refused.
    // Another process's newer token qualifies; ours does not.
    if (!force && hasFreshAccessToken(stored)) return stored;
    let tokens: TokenSet;
    try {
      tokens = await refreshTokens(platformUrl, stored.refreshToken, fetchImpl);
    } catch (error) {
      if (error instanceof TokenEndpointError && error.grantIsDead) {
        throw new NotLoggedInError(
          "login expired or revoked — run `aex login`",
        );
      }
      throw error;
    }
    const next = credentialFromTokens(tokens);
    await saveCredentials(platformUrl, next);
    return next;
  });
}

/** In-flight refreshes by platform origin: parallel callers share one. */
const inflightRefreshes = new Map<string, Promise<OAuthCredential>>();

/**
 * Gets an access token for a platform: the stored credential's cached token
 * while it has life left, else a refresh with the
 * stored refresh token (persisted before it returns). `force` skips the
 * cached token, for a caller whose server just answered 401. Parallel calls
 * for one platform share one refresh. Throws a coded Unauthenticated
 * `PlatformError` when no credential is stored, and `NotLoggedInError` when
 * the login is dead.
 */
export async function getAccessToken(
  platformUrl: string,
  { force = false, fetchImpl = fetch }: GetAccessTokenOptions = {},
): Promise<string> {
  // Origin-scoped read: only the credential minted by THIS platform's
  // origin is ever loaded, so a token can't leak to a different
  // `--platform` target (see credentials.ts).
  const held = await loadCredentials(platformUrl);
  if (!held) {
    const message = (await hasLegacyCredential(platformUrl))
      ? "your login is from an older aex that the platform no longer accepts — run `aex login`"
      : new NotLoggedInError().message;
    // A coded PlatformError, not a bare Error: callers (toLoginHintError,
    // cliErrorMessage) branch on the Unauthenticated code.
    throw new PlatformError(message, Code.Unauthenticated);
  }
  if (!force && hasFreshAccessToken(held) && held.accessToken) {
    return held.accessToken;
  }
  let inflight = inflightRefreshes.get(platformUrl);
  if (!inflight) {
    inflight = refreshStoredCredential(
      platformUrl,
      held,
      force,
      fetchImpl,
    ).finally(() => {
      inflightRefreshes.delete(platformUrl);
    });
    inflightRefreshes.set(platformUrl, inflight);
  }
  const { accessToken } = await inflight;
  if (!accessToken) throw new Error("token refresh returned no access token");
  return accessToken;
}

/** Options of `getAccessToken`. */
export interface GetAccessTokenOptions {
  /** Refresh even when the cached token has life left. */
  force?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Builds a platform client that authenticates every call with the stored
 * credential, refreshing the access token before requests and retrying ONCE
 * on an Unauthenticated response (with a forced refresh in between). Throws
 * `NotLoggedInError`'s message as an Unauthenticated PlatformError from the
 * first call when no credential is stored.
 */
export function createAuthenticatedAppClient(
  platformUrl: string,
  fetchImpl: typeof fetch = fetch,
): AppServiceClient {
  return createAppServiceClient(
    platformUrl,
    (force) => getAccessToken(platformUrl, { force, fetchImpl }),
    fetchImpl,
  );
}
