// Credential storage for `aex` — the files `aex login` writes and every
// authenticated command reads.
//
// Credentials are NAMESPACED BY PLATFORM ORIGIN, one file per origin:
//
//   ~/.config/aex/credentials/https%3A%2F%2Fapp.agency.json     (0600)
//   ~/.config/aex/credentials/http%3A%2F%2Flocalhost%3A3000.json
//
// Earlier versions used `~/.config/silver`; configHome.ts copies those files
// into the new directory once, so an existing login keeps working.
//
// The origin binding is a security property, not a convenience: a credential
// minted by one platform must NEVER be sent to another. Without it, running
// `aex --platform https://evil.example …` (or just switching environments)
// would leak the durable production refresh token to whatever host the flag
// points at. Reads key strictly on the normalized origin of the platform URL
// in use, so the worst a wrong `--platform` gets is "not logged in".
//
// One-file-per-origin (rather than one map file) is deliberate concurrency
// design: there is NO read-modify-write anywhere, so concurrent logins,
// token refreshes, and logouts for different origins can never clobber each
// other's entries. Writes go to a temp file and rename() into place —
// atomic on POSIX — so a reader never observes a torn file; racing writers
// for the SAME origin end with one complete credential (last write wins),
// which is safe because every credential a login/refresh writes is valid.
// (The pre-per-origin single-file formats carried no origin binding and are
// ignored — they read as logged-out.)
//
// Each file holds a tagged union so a future credential kind (e.g. a
// long-lived CI API key) slots in without a format break:
//
//   { kind: "oauth2", refreshToken, accessToken?, accessTokenExpiresAt?, scope? }
//
// `refreshToken` is the durable credential: an OAuth refresh token issued to
// the public client `aex` by Agency's OAuth provider (authorization code +
// PKCE, see auth.ts). The provider stores only its hash, rotates it on every
// use, and revokes the whole family when a rotated token is replayed.
// `aex logout` revokes it. `accessToken` is the short-lived JWT the RPC
// client actually sends, refreshed transparently (see rpcClient.ts) and
// cached here so back-to-back commands don't re-mint.
//
// Rotation makes a refresh a read-modify-write of this file: two aex
// processes that refresh with the same token at once would look like a
// replay and log the user out. `withCredentialLock` serializes refreshes per
// origin, and the refresher re-reads the file under the lock.
//
// Earlier versions stored `{ kind: "oauth", sessionToken, … }`, a better-auth
// session token from the device grant. This version cannot use those,
// so such a file reads as logged out; `hasLegacyCredential` lets commands say
// why.

import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type JsonObject, parseJsonObjectText } from "@portal-protocol/core/v1";
import { aexConfigDir, prepareConfigDir } from "./configHome";

/** OAuth 2.0 credential set from the authorization code grant (the only kind
 * today). */
export interface OAuthCredential {
  kind: "oauth2";
  /** Rotating refresh token — durable, server-revocable. */
  refreshToken: string;
  /** Cached short-lived JWT access token for RPC calls, if one was minted. */
  accessToken?: string;
  /** ISO timestamp the cached access token expires at. */
  accessTokenExpiresAt?: string;
  /** Space-delimited scope set granted at login. */
  scope?: string;
}

export type StoredCredential = OAuthCredential;

/** How long a refresh may hold the per-origin lock before others take it. */
const LOCK_STALE_MS = 30_000;

/** How long to wait for another process's refresh before giving up. */
const LOCK_WAIT_MS = 15_000;

/** Pause between attempts to take a held lock. */
const LOCK_RETRY_MS = 50;

/**
 * Normalizes a platform URL to the origin credentials are keyed by
 * (scheme + host + port; path/trailing slashes ignored). Throws on an
 * unparsable URL so a typo'd `--platform` fails loudly instead of silently
 * creating a parallel credential namespace.
 */
export function credentialOrigin(platformUrl: string): string {
  return new URL(platformUrl).origin;
}

/** Resolves the per-origin credential file path for `platformUrl`, honoring
 * `$XDG_CONFIG_HOME`. The origin is percent-encoded into a single flat
 * filename (no path separators or drive-letter colons survive encoding). */
export function credentialsPath(platformUrl: string): string {
  return join(
    aexConfigDir(),
    "credentials",
    `${encodeURIComponent(credentialOrigin(platformUrl))}.json`,
  );
}

/** Parses a credential shape this CLI version understands.
 * Unknown kinds read as null rather than fatal so an older CLI reading a
 * newer file degrades to "not logged in" for that origin only. */
function parseStoredCredential(
  value: JsonObject | undefined,
): StoredCredential | null {
  if (!value || value.kind !== "oauth2") {
    return null;
  }
  const refreshToken = value.refreshToken;
  if (String(refreshToken) !== refreshToken || refreshToken.length === 0) {
    return null;
  }

  const credential: OAuthCredential = { kind: "oauth2", refreshToken };
  const accessToken = value.accessToken;
  if (String(accessToken) === accessToken && accessToken.length > 0) {
    credential.accessToken = accessToken;
  }
  const accessTokenExpiresAt = value.accessTokenExpiresAt;
  if (String(accessTokenExpiresAt) === accessTokenExpiresAt) {
    credential.accessTokenExpiresAt = accessTokenExpiresAt;
  }
  const scope = value.scope;
  if (String(scope) === scope) {
    credential.scope = scope;
  }
  return credential;
}

/** Reads and parses this origin's credential file, or undefined. */
async function readCredentialFile(
  platformUrl: string,
): Promise<JsonObject | undefined> {
  try {
    await prepareConfigDir();
    const raw = await readFile(credentialsPath(platformUrl), "utf8");
    return parseJsonObjectText(raw);
  } catch {
    return undefined;
  }
}

/**
 * True when `platformUrl`'s origin holds a login from an aex version that
 * used the device grant (`kind: "oauth"` with a session token). This version
 * cannot use that token; this only lets a command tell the user to log in
 * again instead of a bare "not logged in".
 */
export async function hasLegacyCredential(
  platformUrl: string,
): Promise<boolean> {
  return (await readCredentialFile(platformUrl))?.kind === "oauth";
}

/** Reads the credential stored for `platformUrl`'s origin, or null. A
 * credential minted by a different origin is never returned. */
export async function loadCredentials(
  platformUrl: string,
): Promise<StoredCredential | null> {
  return parseStoredCredential(await readCredentialFile(platformUrl));
}

/**
 * Stores `credential` for `platformUrl`'s origin with owner-only permissions
 * (directory 0700, file 0600). The write is temp-file + rename, so a
 * concurrent reader sees either the old or the new credential, never a torn
 * one; other origins' files are untouched by construction.
 */
export async function saveCredentials(
  platformUrl: string,
  credential: StoredCredential,
): Promise<void> {
  await prepareConfigDir();
  const path = credentialsPath(platformUrl);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
  await writeFile(tempPath, `${JSON.stringify(credential, null, 2)}\n`, {
    mode: 0o600,
  });
  // chmod explicitly: writeFile's mode is masked by the process umask, and a
  // previously loose file being replaced should be tightened regardless.
  await chmod(tempPath, 0o600);
  await rename(tempPath, path);
}

/** Removes the credential for `platformUrl`'s origin; other origins keep
 * theirs (separate files). Missing is fine (already logged out). */
export async function deleteCredentials(platformUrl: string): Promise<void> {
  // Copy a legacy login first, so a later read cannot bring back the
  // credential this call deletes.
  await prepareConfigDir();
  await rm(credentialsPath(platformUrl), { force: true });
}

/**
 * Runs `fn` while holding this origin's credential lock, a sibling
 * `<file>.lock` created with O_EXCL. Used around a token refresh, which must
 * read, rotate and write the refresh token without another aex process doing
 * the same in between (a second use of the old token would revoke the
 * login). A lock older than {@link LOCK_STALE_MS} belongs to a process that
 * died mid-refresh and is taken over. Throws if the lock stays held for
 * {@link LOCK_WAIT_MS}.
 */
export async function withCredentialLock<T>(
  platformUrl: string,
  fn: () => Promise<T>,
): Promise<T> {
  await prepareConfigDir();
  const lockPath = `${credentialsPath(platformUrl)}.lock`;
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.close();
      break;
    } catch (error) {
      // EEXIST: another process holds the lock. Anything else is real.
      if (Object(error).code !== "EEXIST") throw error;
    }
    const held = await stat(lockPath).catch(() => null);
    if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) {
      await rm(lockPath, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `another aex process is refreshing the login (lock ${lockPath})`,
      );
    }
    await sleep(LOCK_RETRY_MS);
  }
  try {
    return await fn();
  } finally {
    await rm(lockPath, { force: true });
  }
}
