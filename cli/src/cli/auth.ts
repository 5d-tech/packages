// `aex login` / `aex logout` / `aex whoami` — CLI authentication against the
// Agency platform with the OAuth 2.0 authorization code grant and PKCE
// (RFC 6749 §4.1, RFC 7636), as the public client `aex`.
//
// Two ways to receive the authorization code:
//
//   - Default, a loopback redirect (RFC 8252 §7.3): aex listens on
//     127.0.0.1 on a random port, opens the browser at the authorization
//     URL, and the platform redirects back to the listener with the code.
//   - `--no-browser`, for a machine without a browser (an SSH session): aex
//     prints the authorization URL, the user opens it on any machine, and the
//     platform's code page (CLI_CODE_PAGE_PATH) shows a login code to paste
//     back into the terminal.
//
// Either way the code is single-use, expires in minutes, and is worthless
// without this process's PKCE verifier. aex redeems it for a JWT access token
// and a rotating refresh token (oauthTokens.ts), stores both (credentials.ts),
// and confirms the login with the WhoAmI RPC.
//
// `logout` revokes the refresh token server-side and deletes the credential
// file.

import { spawn } from "node:child_process";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createInterface } from "node:readline/promises";
import {
  CLI_CODE_PAGE_PATH,
  CLI_LOGIN_SCOPE,
  CLI_LOOPBACK_REDIRECT_URI,
} from "./cliAuth";
import { setConfiguredPlatform } from "./config";
import {
  deleteCredentials,
  hasLegacyCredential,
  loadCredentials,
  saveCredentials,
} from "./credentials";
import {
  buildAuthorizeUrl,
  createPkcePair,
  createState,
  exchangeAuthorizationCode,
  revokeRefreshToken,
} from "./oauthTokens";
import {
  createAuthenticatedAppClient,
  credentialFromTokens,
} from "./rpcClient";
import { approvalWebOrigin } from "./run";

/** How long the loopback listener waits for the browser to come back. */
const LOOPBACK_TIMEOUT_MS = 10 * 60 * 1000;

/** The separator between the code and the state in a pasted login code. */
const PASTED_CODE_SEPARATOR = ".";

/**
 * Best-effort browser open; a headless machine just uses the printed URL.
 * The opener is detached and unreferenced so the login, not the browser,
 * decides when this process exits; a missing opener surfaces as an async
 * `error` event, which is swallowed for the same reason.
 */
export function openBrowser(url: string): void {
  const [file, ...args] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
        : ["xdg-open", url];
  try {
    const child = spawn(file, args, { stdio: "ignore", detached: true });
    child.once("error", () => {
      // Headless/no opener — the printed URL is the fallback.
    });
    child.unref();
  } catch {
    // Headless/no opener — the printed URL is the fallback.
  }
}

/** One namespace (organization) the account may publish into. */
export interface IdentityNamespace {
  /** The unique handle (organization slug), e.g. `erik` or `acme`. */
  handle: string;
  displayName: string;
  /** "personal" | "team". */
  kind: string;
  /** The caller's role: "owner" | "admin" | "member". */
  role: string;
}

/** The identity a successful login/whoami resolves to. */
export interface Identity {
  userId: string;
  username: string;
  displayUsername: string;
  email: string;
  /** Namespaces the account belongs to, personal first. */
  namespaces: IdentityNamespace[];
}

/** A running loopback listener waiting for one authorization redirect. */
export interface LoopbackReceiver {
  /** The redirect URI to send, with the listener's port. */
  redirectUri: string;
  /** Resolves with the authorization code; rejects on an error or timeout. */
  code: Promise<string>;
  /** Stops the listener. Safe to call more than once. */
  close(): void;
}

/**
 * Starts the loopback listener on 127.0.0.1 with a port the OS picks. It
 * answers `/callback` and nothing else. A redirect whose `state` differs is
 * not this login's (another local process probing the port); it gets a 400
 * and the listener keeps waiting. An `error` redirect (the user denied, or
 * the platform refused) rejects `code`.
 */
export async function startLoopbackReceiver(
  state: string,
  timeoutMs: number = LOOPBACK_TIMEOUT_MS,
  provider?: { issuer: string; requireIssuer?: boolean },
): Promise<LoopbackReceiver> {
  const callbackPath = new URL(CLI_LOOPBACK_REDIRECT_URI).pathname;
  const settled = Promise.withResolvers<string>();
  // Observed so an early rejection (a timeout before anyone awaits) is never
  // reported as unhandled; the caller still sees it through `code`.
  settled.promise.catch(() => {});

  const server = createServer((req, res) => {
    const origin = `http://127.0.0.1:${req.socket.localPort}`;
    const url = URL.canParse(req.url ?? "/", origin)
      ? new URL(req.url ?? "/", origin)
      : null;
    if (
      req.method !== "GET" ||
      req.headers.host !== url?.host ||
      url?.origin !== origin ||
      url.pathname !== callbackPath
    ) {
      respond(res, 404, "Not found.");
      return;
    }
    if (
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.get("state") !== state
    ) {
      respond(res, 400, "This sign-in link is not for the waiting aex login.");
      return;
    }
    const error = url.searchParams.get("error");
    const received = url.searchParams.get("code");
    const issuers = url.searchParams.getAll("iss");
    if (
      provider &&
      (issuers.length || provider.requireIssuer) &&
      (issuers.length !== 1 || issuers[0] !== provider.issuer)
    ) {
      respond(res, 400, "Unexpected sign-in provider.");
      settled.reject(new Error("OAuth callback issuer mismatch"));
      return;
    }
    if (
      error !== null ||
      !received ||
      url.searchParams.getAll("code").length !== 1
    ) {
      respond(res, 400, "Sign-in was not completed. You can close this tab.");
      settled.reject(
        new Error(
          provider
            ? "Portal sign-in was declined or failed"
            : loginErrorMessage(url.searchParams),
        ),
      );
      return;
    }
    respond(
      res,
      200,
      "Signed in. You can close this tab and return to the terminal.",
    );
    settled.resolve(received);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  // A TCP listener's address is an AddressInfo; only a pipe's is a string.
  const port = Number(Object(server.address()).port);
  if (!Number.isInteger(port) || port <= 0) {
    server.close();
    throw new Error("the loopback listener has no port");
  }
  const timer = setTimeout(() => {
    settled.reject(new Error("timed out waiting for the browser sign-in"));
  }, timeoutMs);
  timer.unref();

  const redirect = new URL(CLI_LOOPBACK_REDIRECT_URI);
  redirect.port = String(port);
  let closed = false;
  return {
    redirectUri: redirect.toString(),
    code: settled.promise,
    close() {
      if (closed) return;
      closed = true;
      settled.reject(new Error("Sign-in cancelled"));
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Answers the browser with a small plain page. */
function respond(
  res: ServerResponse<IncomingMessage>,
  status: number,
  message: string,
): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  res.end(
    `<!doctype html><meta charset="utf-8"><title>aex login</title><p>${message}</p>`,
  );
}

/** The CLI message for an authorization `error` redirect. */
function loginErrorMessage(params: URLSearchParams): string {
  const error = params.get("error");
  if (error === "access_denied") return "login denied in the browser";
  const description = params.get("error_description");
  return `login failed: ${description ?? error ?? "no code in the redirect"}`;
}

/**
 * Reads the login code the platform's code page shows: the authorization
 * code and this login's `state`, joined by a dot. Throws when the text is
 * not one, or belongs to another login attempt.
 */
export function parsePastedCode(pasted: string, expectedState: string): string {
  const text = pasted.trim();
  const separator = text.lastIndexOf(PASTED_CODE_SEPARATOR);
  const code = separator > 0 ? text.slice(0, separator) : "";
  const state = separator > 0 ? text.slice(separator + 1) : "";
  if (!code || !state) {
    throw new Error(
      "that is not a login code — copy the whole code from the page",
    );
  }
  if (state !== expectedState) {
    throw new Error(
      "that login code is for a different `aex login` — use the URL this command printed",
    );
  }
  return code;
}

export interface LoginOptions {
  platformUrl: string;
  /**
   * Do not listen on loopback or open a browser: print the URL and read the
   * login code from the terminal (for a machine without a browser).
   */
  noBrowser?: boolean;
}

/** Test seams for {@link runLogin}. */
export interface LoginDeps {
  fetchImpl?: typeof fetch;
  /** Opens the authorization URL; the default spawns the OS opener. */
  openUrl?: (url: string) => void;
  /** Asks one question on the terminal and returns the answer. */
  prompt?: (question: string) => Promise<string>;
}

/** Asks one question on stdin/stdout. */
async function promptLine(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** What both ways of getting a code need from the login attempt. */
interface AuthorizeParams {
  state: string;
  codeChallenge: string;
}

/** Printed while a sign-in is in progress: where a waitlisted sign-up ends. */
export const WAITLIST_HINT =
  "if sign-up puts you on the waitlist, run `aex login` again once you're in.";

/**
 * Gets an authorization code through the loopback listener: opens the
 * browser at the authorization URL and waits for the redirect.
 */
async function codeViaLoopback(
  webOrigin: string,
  params: AuthorizeParams,
  deps: LoginDeps,
): Promise<{ code: string; redirectUri: string }> {
  const receiver = await startLoopbackReceiver(params.state);
  try {
    const url = buildAuthorizeUrl(webOrigin, {
      ...params,
      redirectUri: receiver.redirectUri,
      scope: CLI_LOGIN_SCOPE,
    });
    console.log(
      `\nOpening the browser to sign in. If it does not open, visit:\n\n  ${url}\n`,
    );
    console.log(
      "If your browser is on another machine, stop this and run `aex login --no-browser`.\n",
    );
    (deps.openUrl ?? openBrowser)(url);
    console.log("waiting for the browser…");
    console.log(`${WAITLIST_HINT}\n`);
    return { code: await receiver.code, redirectUri: receiver.redirectUri };
  } finally {
    receiver.close();
  }
}

/**
 * Gets an authorization code through the platform's code page: prints the
 * authorization URL and reads the login code the page shows.
 */
async function codeViaPaste(
  platformUrl: string,
  webOrigin: string,
  params: AuthorizeParams,
  deps: LoginDeps,
): Promise<{ code: string; redirectUri: string }> {
  const redirectUri = `${new URL(platformUrl).origin}${CLI_CODE_PAGE_PATH}`;
  const url = buildAuthorizeUrl(webOrigin, {
    ...params,
    redirectUri,
    scope: CLI_LOGIN_SCOPE,
  });
  console.log(
    `\nTo sign in, open this URL in a browser on any machine:\n\n  ${url}\n`,
  );
  console.log("After you sign in, the page shows a login code.");
  console.log(`${WAITLIST_HINT}\n`);
  const pasted = await (deps.prompt ?? promptLine)("Paste the login code: ");
  return { code: parsePastedCode(pasted, params.state), redirectUri };
}

/**
 * Runs the interactive authorization code login end to end and stores the
 * resulting credential. Returns the confirmed identity.
 */
export async function runLogin(
  opts: LoginOptions,
  deps: LoginDeps = {},
): Promise<Identity> {
  const pkce = createPkcePair();
  const params = { state: createState(), codeChallenge: pkce.challenge };
  // The user signs in on the web app, which in local development is not the
  // API origin.
  const webOrigin = approvalWebOrigin(opts.platformUrl);
  const { code, redirectUri } = opts.noBrowser
    ? await codeViaPaste(opts.platformUrl, webOrigin, params, deps)
    : await codeViaLoopback(webOrigin, params, deps);

  const tokens = await exchangeAuthorizationCode(
    opts.platformUrl,
    { code, codeVerifier: pkce.verifier, redirectUri },
    deps.fetchImpl,
  );
  // Stored under this platform's origin only — the credential is never
  // presented to any other host (see credentials.ts).
  await saveCredentials(opts.platformUrl, credentialFromTokens(tokens));

  // Logging in IS choosing your platform (the `gh auth login` model): persist
  // it as the default so subsequent commands need no --platform flag. An
  // explicit flag or $AEX_PLATFORM_URL still overrides per invocation.
  const { origin, previous } = await setConfiguredPlatform(opts.platformUrl);
  if (previous !== null && previous !== origin) {
    console.log(`default platform changed: ${previous} → ${origin}`);
  }

  return runWhoami({ platformUrl: opts.platformUrl }, deps.fetchImpl);
}

/**
 * Revokes the stored refresh token server-side and deletes the local
 * credential. Local deletion happens even when revocation fails (offline
 * backend or a server error) so a broken platform can't pin a credential on
 * disk — but the outcome is reported honestly: a plain "logged out" is only
 * printed when the server confirmed the revocation (or no longer knew the
 * token); anything else warns that the server-side login may still be alive
 * until it expires. A login from an older aex (a device-grant session token)
 * is only deleted locally.
 */
export async function runLogout(
  opts: { platformUrl: string },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const credential = await loadCredentials(opts.platformUrl);
  if (!credential) {
    if (await hasLegacyCredential(opts.platformUrl)) {
      await deleteCredentials(opts.platformUrl);
      console.log("logged out");
      return;
    }
    console.log("not logged in");
    return;
  }
  const outcome = await revokeRefreshToken(
    opts.platformUrl,
    credential.refreshToken,
    fetchImpl,
  );
  await deleteCredentials(opts.platformUrl);
  if (outcome.kind !== "failed") {
    console.log("logged out");
    return;
  }
  console.warn(
    `warning: ${outcome.detail}; the local credential was removed but the ` +
      "server-side login may remain active until it expires",
  );
}

/** Resolves the authenticated identity via the WhoAmI RPC. */
export async function runWhoami(
  opts: { platformUrl: string },
  fetchImpl: typeof fetch = fetch,
): Promise<Identity> {
  const client = createAuthenticatedAppClient(opts.platformUrl, fetchImpl);
  const res = await client.whoAmI({});
  return {
    userId: res.userId,
    username: res.username,
    displayUsername: res.displayUsername,
    email: res.email,
    namespaces: res.namespaces.map((ns) => ({
      handle: ns.handle,
      displayName: ns.displayName,
      kind: ns.kind,
      role: ns.role,
    })),
  };
}
