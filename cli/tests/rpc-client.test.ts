// Integration tests for the authenticated RPC client (src/cli/rpcClient.ts)
// against a real in-process HTTP server (Bun.serve) that plays the backend's
// two roles: the OAuth token endpoint (`POST /api/auth/oauth2/token`, the
// refresh_token grant with rotation and reuse detection) and the RPC surface
// (WhoAmI over the Connect JSON protocol). This exercises the pieces unit
// tests can't: header injection, the refresh-before-request path, the 401 →
// force-refresh → retry-once path, the dead-login surface, and that
// concurrent refreshes never spend one refresh token twice.

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_CLIENT_ID, CLI_TOKEN_AUDIENCE } from "../src/cli/cliAuth";
import {
  credentialsPath,
  loadCredentials,
  saveCredentials,
} from "../src/cli/credentials";
import {
  cliErrorMessage,
  createAuthenticatedAppClient,
  getAccessToken,
  NotLoggedInError,
} from "../src/cli/rpcClient";

const FIRST_REFRESH_TOKEN = "refresh-0";

/** Builds an unsigned-but-well-formed compact JWT with the given exp (ms). */
function makeJwt(expiresAtMs: number, marker: string): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({
    exp: Math.floor(expiresAtMs / 1000),
    marker,
  })}.sig`;
}

/** Mutable behavior knobs the tests turn between requests. */
const state = {
  tokenCalls: 0,
  rpcCalls: 0,
  /** How many RPCs to 401 before succeeding (the retry-path knob). */
  failRpcs: 0,
  /** When true the token endpoint refuses every grant (revoked login). */
  loginDead: false,
  /** The one refresh token the server accepts next. */
  currentRefresh: FIRST_REFRESH_TOKEN,
  /** Refresh tokens already spent; presenting one revokes the login. */
  spentRefresh: new Set<string>(),
  /** The freshest token the server issued; RPCs only accept this one. */
  issuedToken: "",
};

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/auth/oauth2/token") {
      state.tokenCalls += 1;
      const body = new URLSearchParams(await req.text());
      const presented = body.get("refresh_token") ?? "";
      if (
        body.get("grant_type") !== "refresh_token" ||
        body.get("client_id") !== CLI_CLIENT_ID ||
        body.get("resource") !== CLI_TOKEN_AUDIENCE
      ) {
        return Response.json({ error: "invalid_request" }, { status: 400 });
      }
      if (state.spentRefresh.has(presented)) {
        // Reuse detection, as the provider does: the whole family dies.
        state.loginDead = true;
      }
      if (state.loginDead || presented !== state.currentRefresh) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      state.spentRefresh.add(presented);
      state.currentRefresh = `refresh-${state.tokenCalls}`;
      state.issuedToken = makeJwt(Date.now() + 15 * 60 * 1000, "minted");
      return Response.json({
        access_token: state.issuedToken,
        refresh_token: state.currentRefresh,
        expires_in: 900,
        token_type: "Bearer",
      });
    }
    if (url.pathname === "/api/v1/rpc/silver.v1.AppService/WhoAmI") {
      state.rpcCalls += 1;
      if (state.failRpcs > 0) {
        state.failRpcs -= 1;
        return Response.json(
          { code: "unauthenticated", message: "token rejected" },
          { status: 401 },
        );
      }
      const bearer = req.headers.get("authorization") ?? "";
      if (state.issuedToken && bearer !== `Bearer ${state.issuedToken}`) {
        return Response.json(
          { code: "unauthenticated", message: "unknown token" },
          { status: 401 },
        );
      }
      return Response.json({
        userId: "user-1",
        username: "tester",
        displayUsername: "Tester",
        email: "tester@example.test",
      });
    }
    return new Response("not found", { status: 404 });
  },
});
const platform = `http://localhost:${server.port}`;

afterAll(() => {
  server.stop(true);
});

/** Stores a login whose access token expired a minute ago. */
async function saveStaleLogin(): Promise<void> {
  await saveCredentials(platform, {
    kind: "oauth2",
    refreshToken: FIRST_REFRESH_TOKEN,
    accessToken: makeJwt(Date.now() - 60 * 1000, "stale"),
    accessTokenExpiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
  });
}

describe("authenticated RPC client", () => {
  let configDir: string;
  let originalXdg: string | undefined;

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), "aex-rpc-test-"));
    originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDir;
    state.tokenCalls = 0;
    state.rpcCalls = 0;
    state.failRpcs = 0;
    state.loginDead = false;
    state.currentRefresh = FIRST_REFRESH_TOKEN;
    state.spentRefresh = new Set();
    state.issuedToken = "";
  });

  afterEach(async () => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    await rm(configDir, { recursive: true, force: true });
  });

  test("no stored credential → actionable not-logged-in error, no requests sent", async () => {
    const client = createAuthenticatedAppClient(platform);
    await client.whoAmI({}).then(
      () => {
        throw new Error("expected the RPC to fail");
      },
      (error) => {
        expect(cliErrorMessage(error)).toBe("not logged in — run `aex login`");
      },
    );
    expect(state.tokenCalls).toBe(0);
    expect(state.rpcCalls).toBe(0);
  });

  test("a login from an older aex asks for a new login", async () => {
    await Bun.write(
      credentialsPath(platform),
      JSON.stringify({ kind: "oauth", sessionToken: "old-session" }),
    );
    await createAuthenticatedAppClient(platform)
      .whoAmI({})
      .then(
        () => {
          throw new Error("expected the RPC to fail");
        },
        (error) => {
          expect(cliErrorMessage(error)).toContain("older aex");
          expect(cliErrorMessage(error)).toContain("run `aex login`");
        },
      );
    expect(state.tokenCalls).toBe(0);
  });

  test("a fresh cached access token is used as-is (no token round trip)", async () => {
    const cached = makeJwt(Date.now() + 10 * 60 * 1000, "cached");
    state.issuedToken = cached; // the RPC surface accepts exactly this token
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: FIRST_REFRESH_TOKEN,
      accessToken: cached,
      accessTokenExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    const who = await createAuthenticatedAppClient(platform).whoAmI({});
    expect(who.username).toBe("tester");
    expect(state.tokenCalls).toBe(0);
    expect(state.rpcCalls).toBe(1);
  });

  test("an expired cached token is refreshed before the request; the rotated refresh token is persisted", async () => {
    await saveStaleLogin();
    const who = await createAuthenticatedAppClient(platform).whoAmI({});
    expect(who.userId).toBe("user-1");
    expect(state.tokenCalls).toBe(1);
    expect(state.rpcCalls).toBe(1);
    // The new tokens were written back so the next invocation reuses them,
    // and the next refresh spends the NEW refresh token.
    const persisted = await loadCredentials(platform);
    expect(persisted?.accessToken).toBe(state.issuedToken);
    expect(persisted?.refreshToken).toBe(state.currentRefresh);
    expect(persisted?.refreshToken).not.toBe(FIRST_REFRESH_TOKEN);
    expect(Date.parse(persisted?.accessTokenExpiresAt ?? "")).toBeGreaterThan(
      Date.now(),
    );
  });

  test("an Unauthenticated RPC forces one refresh and retries exactly once", async () => {
    const cached = makeJwt(Date.now() + 10 * 60 * 1000, "looks-fine");
    state.issuedToken = cached;
    state.failRpcs = 1; // reject the first attempt regardless of token
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: FIRST_REFRESH_TOKEN,
      accessToken: cached,
      accessTokenExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    const who = await createAuthenticatedAppClient(platform).whoAmI({});
    expect(who.username).toBe("tester");
    expect(state.rpcCalls).toBe(2); // original + single retry
    expect(state.tokenCalls).toBe(1); // the forced refresh between them
  });

  test("a persistently-rejecting backend fails after the single retry", async () => {
    state.failRpcs = 99;
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: FIRST_REFRESH_TOKEN,
    });
    await expect(
      createAuthenticatedAppClient(platform).whoAmI({}),
    ).rejects.toThrow();
    expect(state.rpcCalls).toBe(2); // never more than one retry
  });

  test("a revoked login surfaces as a re-login prompt", async () => {
    state.loginDead = true;
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: FIRST_REFRESH_TOKEN,
    });
    await createAuthenticatedAppClient(platform)
      .whoAmI({})
      .then(
        () => {
          throw new Error("expected the RPC to fail");
        },
        (error) => {
          expect(cliErrorMessage(error)).toContain("run `aex login`");
        },
      );
    expect(state.rpcCalls).toBe(0); // died at the refresh, never reached the RPC
  });

  test("parallel calls on one client share one refresh", async () => {
    await saveStaleLogin();
    const client = createAuthenticatedAppClient(platform);
    await Promise.all([
      client.whoAmI({}),
      client.whoAmI({}),
      client.whoAmI({}),
    ]);
    expect(state.tokenCalls).toBe(1);
    expect(state.loginDead).toBe(false);
  });

  test("two clients (as two aex processes) never spend one refresh token twice", async () => {
    await saveStaleLogin();
    // Separate clients hold separate in-memory copies of the stale login,
    // like two processes started at once. Without the lock and the re-read,
    // the second refresh would replay refresh-0 and revoke the login.
    const first = createAuthenticatedAppClient(platform);
    const second = createAuthenticatedAppClient(platform);
    await Promise.all([first.whoAmI({}), second.whoAmI({})]);
    expect(state.loginDead).toBe(false);
    expect(state.tokenCalls).toBe(1);
  });
});

describe("getAccessToken", () => {
  let configDir: string;
  let originalXdg: string | undefined;

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), "aex-token-test-"));
    originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDir;
    state.tokenCalls = 0;
    state.loginDead = false;
    state.currentRefresh = FIRST_REFRESH_TOKEN;
    state.spentRefresh = new Set();
    state.issuedToken = "";
  });

  afterEach(async () => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    await rm(configDir, { recursive: true, force: true });
  });

  test("a fresh stored token is returned without a token round trip", async () => {
    const cached = makeJwt(Date.now() + 10 * 60 * 1000, "cached");
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: FIRST_REFRESH_TOKEN,
      accessToken: cached,
      accessTokenExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    expect(await getAccessToken(platform)).toBe(cached);
    expect(state.tokenCalls).toBe(0);
  });

  test("an expired token is refreshed and the new login is stored", async () => {
    await saveStaleLogin();
    const token = await getAccessToken(platform);
    expect(token).toBe(state.issuedToken);
    expect(state.tokenCalls).toBe(1);
    expect((await loadCredentials(platform))?.accessToken).toBe(token);
    expect((await loadCredentials(platform))?.refreshToken).toBe("refresh-1");
  });

  test("force refreshes a token that still has life left", async () => {
    const cached = makeJwt(Date.now() + 10 * 60 * 1000, "cached");
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: FIRST_REFRESH_TOKEN,
      accessToken: cached,
      accessTokenExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    const token = await getAccessToken(platform, { force: true });
    expect(token).not.toBe(cached);
    expect(state.tokenCalls).toBe(1);
  });

  test("a dead login throws the not-logged-in error", async () => {
    await saveStaleLogin();
    state.loginDead = true;
    await expect(getAccessToken(platform)).rejects.toThrow(NotLoggedInError);
  });
});
