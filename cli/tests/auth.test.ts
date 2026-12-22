// Tests for the CLI auth stack: the PKCE and authorize-URL helpers, the
// loopback listener and the pasted login code (`aex login --no-browser`),
// `runLogin` end to end against an in-process mock platform, the credential
// store's tagged-union round-trip + file permissions + refresh lock, and the
// JWT expiry decoding the refresh logic keys on. The aex clear test launches
// the CLI against a fixture host to check saved sign-in and archive results.

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parsePastedCode,
  runLogin,
  startLoopbackReceiver,
  WAITLIST_HINT,
} from "../src/cli/auth";
import {
  CLI_CLIENT_ID,
  CLI_CODE_PAGE_PATH,
  CLI_LOGIN_SCOPE,
  CLI_TOKEN_AUDIENCE,
} from "../src/cli/cliAuth";
import {
  credentialOrigin,
  credentialsPath,
  deleteCredentials,
  hasLegacyCredential,
  loadCredentials,
  saveCredentials,
  withCredentialLock,
} from "../src/cli/credentials";
import {
  buildAuthorizeUrl,
  createPkcePair,
  exchangeAuthorizationCode,
  TokenEndpointError,
} from "../src/cli/oauthTokens";
import { decodeJwtExpiryMs } from "../src/cli/rpcClient";
import { stubFetch } from "./support/fetch";

/** Points XDG_CONFIG_HOME at a fresh temp dir for each test in the block. */
function useTempConfigHome(prefix: string) {
  let configDir = "";
  let originalXdg: string | undefined;
  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), prefix));
    originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDir;
  });
  afterEach(async () => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    await rm(configDir, { recursive: true, force: true });
  });
  return { dir: () => configDir };
}

describe("PKCE and the authorize URL", () => {
  test("the challenge is the S256 of the verifier", () => {
    const pair = createPkcePair();
    expect(pair.verifier.length).toBeGreaterThanOrEqual(43);
    expect(pair.challenge).toBe(
      createHash("sha256").update(pair.verifier).digest("base64url"),
    );
    expect(createPkcePair().verifier).not.toBe(pair.verifier);
  });

  test("the authorize URL names the aex client, S256 and every parameter", () => {
    const url = new URL(
      buildAuthorizeUrl("http://localhost:5173/", {
        redirectUri: "http://127.0.0.1:4567/callback",
        state: "st",
        codeChallenge: "ch",
        scope: CLI_LOGIN_SCOPE,
      }),
    );
    expect(url.origin + url.pathname).toBe(
      "http://localhost:5173/api/auth/oauth2/authorize",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: "code",
      client_id: CLI_CLIENT_ID,
      redirect_uri: "http://127.0.0.1:4567/callback",
      scope: CLI_LOGIN_SCOPE,
      state: "st",
      code_challenge: "ch",
      code_challenge_method: "S256",
    });
    expect(CLI_LOGIN_SCOPE.split(" ")).toContain("offline_access");
  });

  test("a token request is form-encoded, for the aex client and the CLI audience", async () => {
    let sent: URLSearchParams | undefined;
    const fetchImpl = stubFetch(async (input, init) => {
      expect(String(input)).toBe("http://p.test/api/auth/oauth2/token");
      sent = new URLSearchParams(String(init?.body));
      return Response.json({
        access_token: "at",
        refresh_token: "rt",
        expires_in: 900,
        scope: "agent:read offline_access",
      });
    });
    const tokens = await exchangeAuthorizationCode(
      "http://p.test",
      { code: "c", codeVerifier: "v", redirectUri: "http://r.test/cb" },
      fetchImpl,
    );
    expect(Object.fromEntries(sent ?? [])).toEqual({
      grant_type: "authorization_code",
      code: "c",
      code_verifier: "v",
      redirect_uri: "http://r.test/cb",
      client_id: CLI_CLIENT_ID,
      resource: CLI_TOKEN_AUDIENCE,
    });
    expect(tokens.accessToken).toBe("at");
    expect(tokens.refreshToken).toBe("rt");
    expect(tokens.scope).toBe("agent:read offline_access");
    const expiresIn =
      Date.parse(tokens.accessTokenExpiresAt ?? "") - Date.now();
    expect(expiresIn).toBeGreaterThan(890_000);
    expect(expiresIn).toBeLessThanOrEqual(900_000);
  });

  test("a refused token request is a TokenEndpointError with the OAuth code", async () => {
    const fetchImpl = stubFetch(() =>
      Response.json(
        { error: "invalid_grant", error_description: "code expired" },
        { status: 401 },
      ),
    );
    const exchange = exchangeAuthorizationCode(
      "http://p.test",
      { code: "c", codeVerifier: "v", redirectUri: "http://r.test/cb" },
      fetchImpl,
    );
    await expect(exchange).rejects.toBeInstanceOf(TokenEndpointError);
    await expect(exchange).rejects.toMatchObject({
      error: "invalid_grant",
      grantIsDead: true,
      message: expect.stringContaining("code expired"),
    });
  });
});

describe("parsePastedCode", () => {
  test("returns the code when the state matches", () => {
    expect(parsePastedCode("  abc123.state-1 \n", "state-1")).toBe("abc123");
  });

  test("refuses text that is not a login code", () => {
    expect(() => parsePastedCode("abc123", "s")).toThrow(/not a login code/);
    expect(() => parsePastedCode(".s", "s")).toThrow(/not a login code/);
    expect(() => parsePastedCode("abc.", "s")).toThrow(/not a login code/);
  });

  test("refuses a code from another login attempt", () => {
    expect(() => parsePastedCode("abc.other", "mine")).toThrow(
      /different `aex login`/,
    );
  });
});

describe("startLoopbackReceiver", () => {
  test("listens on 127.0.0.1 and resolves the code for this state", async () => {
    const receiver = await startLoopbackReceiver("st-1");
    try {
      const redirect = new URL(receiver.redirectUri);
      expect(redirect.hostname).toBe("127.0.0.1");
      expect(redirect.pathname).toBe("/callback");
      expect(Number(redirect.port)).toBeGreaterThan(0);

      expect((await fetch(`${redirect.origin}/other`)).status).toBe(404);
      // A redirect for another state is not ours: refused, still waiting.
      const foreign = await fetch(`${receiver.redirectUri}?code=x&state=nope`);
      expect(foreign.status).toBe(400);

      const ok = await fetch(`${receiver.redirectUri}?code=good&state=st-1`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      expect(await receiver.code).toBe("good");
    } finally {
      receiver.close();
    }
  });

  // Node 22.0.0, which `engines.node` allows, has no `URL.parse`.
  test("takes the redirect on a runtime without URL.parse", async () => {
    const parse = Object.getOwnPropertyDescriptor(URL, "parse");
    if (!parse) throw new Error("this runtime has no URL.parse to remove");
    Reflect.deleteProperty(URL, "parse");
    let receiver: Awaited<ReturnType<typeof startLoopbackReceiver>> | undefined;
    try {
      receiver = await startLoopbackReceiver("st-4");
      const ok = await fetch(`${receiver.redirectUri}?code=good&state=st-4`, {
        signal: AbortSignal.timeout(2_000),
      });
      expect(ok.status).toBe(200);
      expect(await receiver.code).toBe("good");
    } finally {
      Object.defineProperty(URL, "parse", parse);
      receiver?.close();
    }
  });

  test("an error redirect rejects with the reason", async () => {
    const receiver = await startLoopbackReceiver("st-2");
    try {
      await fetch(`${receiver.redirectUri}?error=access_denied&state=st-2`);
      await expect(receiver.code).rejects.toThrow(/denied/);
    } finally {
      receiver.close();
    }
  });

  test("gives up after the timeout", async () => {
    const receiver = await startLoopbackReceiver("st-3", 10);
    try {
      await expect(receiver.code).rejects.toThrow(/timed out/);
    } finally {
      receiver.close();
    }
  });
});

/** A compact JWT with the given exp (ms); the CLI never verifies it. */
function makeJwt(expiresAtMs: number): string {
  const encode = (value: Record<string, string | number>) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({ exp: Math.floor(expiresAtMs / 1000) })}.sig`;
}

/** What the mock platform saw and checks during a login. */
interface MockPlatformState {
  /** The PKCE challenge of the authorization the mock "approved". */
  challenge: string;
  /** The redirect URI of that authorization. */
  redirectUri: string;
  tokenRequests: Record<string, string>[];
  whoAmIBearer: string;
}

const platformState: MockPlatformState = {
  challenge: "",
  redirectUri: "",
  tokenRequests: [],
  whoAmIBearer: "",
};

/** The mock platform: the token endpoint (checking PKCE) and WhoAmI. */
const platformServer = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/auth/oauth2/token") {
      const body = Object.fromEntries(new URLSearchParams(await req.text()));
      platformState.tokenRequests.push(body);
      const verifier = body.code_verifier ?? "";
      const pkceOk =
        createHash("sha256").update(verifier).digest("base64url") ===
        platformState.challenge;
      if (
        body.code !== "issued-code" ||
        !pkceOk ||
        body.redirect_uri !== platformState.redirectUri
      ) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({
        access_token: makeJwt(Date.now() + 15 * 60 * 1000),
        refresh_token: "refresh-1",
        expires_in: 900,
        scope: CLI_LOGIN_SCOPE,
      });
    }
    if (url.pathname === "/api/v1/rpc/silver.v1.AppService/WhoAmI") {
      platformState.whoAmIBearer = req.headers.get("authorization") ?? "";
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
const mockPlatform = `http://localhost:${platformServer.port}`;

afterAll(() => {
  platformServer.stop(true);
});

/** Plays the user and the authorization server for one authorize URL:
 * remembers its PKCE challenge and redirect, and returns its state. */
function approve(authorizeUrl: string) {
  const params = new URL(authorizeUrl).searchParams;
  platformState.challenge = params.get("code_challenge") ?? "";
  platformState.redirectUri = params.get("redirect_uri") ?? "";
  return {
    state: params.get("state") ?? "",
    redirectUri: platformState.redirectUri,
  };
}

describe("runLogin", () => {
  useTempConfigHome("aex-login-test-");
  let logSpy: ReturnType<typeof spyOn>;
  let logs: string[];

  beforeEach(() => {
    platformState.challenge = "";
    platformState.redirectUri = "";
    platformState.tokenRequests = [];
    platformState.whoAmIBearer = "";
    logs = [];
    logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    });
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  test("loopback: the browser redirect delivers the code, and the tokens are stored", async () => {
    const identity = await runLogin(
      { platformUrl: mockPlatform },
      {
        openUrl: (url) => {
          const { state, redirectUri } = approve(url);
          void fetch(`${redirectUri}?code=issued-code&state=${state}`);
        },
      },
    );
    expect(identity.username).toBe("tester");
    expect(platformState.redirectUri).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
    );
    const stored = await loadCredentials(mockPlatform);
    expect(stored?.kind).toBe("oauth2");
    expect(stored?.refreshToken).toBe("refresh-1");
    expect(platformState.whoAmIBearer).toBe(`Bearer ${stored?.accessToken}`);
  });

  test("both sign-in paths say what to do after a waitlist", async () => {
    await runLogin(
      { platformUrl: mockPlatform },
      {
        openUrl: (url) => {
          const { state, redirectUri } = approve(url);
          void fetch(`${redirectUri}?code=issued-code&state=${state}`);
        },
      },
    );
    expect(logs).toContain(`${WAITLIST_HINT}\n`);
    expect(WAITLIST_HINT).toContain("waitlist");
    expect(WAITLIST_HINT).toContain("`aex login`");
    const loopbackWaiting = logs.indexOf("waiting for the browser…");
    expect(logs[loopbackWaiting + 1]).toBe(`${WAITLIST_HINT}\n`);

    logs.length = 0;
    await runLogin(
      { platformUrl: mockPlatform, noBrowser: true },
      {
        prompt: async () => {
          const printed = logs.join("\n").match(/https?:\/\/\S+authorize\S+/);
          const { state } = approve(printed?.[0] ?? "");
          return `issued-code.${state}`;
        },
      },
    );
    expect(logs).toContain(`${WAITLIST_HINT}\n`);
  });

  test("--no-browser: the pasted code is redeemed with the code page as redirect", async () => {
    const identity = await runLogin(
      { platformUrl: mockPlatform, noBrowser: true },
      {
        prompt: async () => {
          const printed = logs.join("\n").match(/https?:\/\/\S+authorize\S+/);
          const { state } = approve(printed?.[0] ?? "");
          return `issued-code.${state}`;
        },
      },
    );
    expect(identity.username).toBe("tester");
    expect(platformState.redirectUri).toBe(
      `${mockPlatform}${CLI_CODE_PAGE_PATH}`,
    );
    expect((await loadCredentials(mockPlatform))?.refreshToken).toBe(
      "refresh-1",
    );
  });

  test("a code redeemed without the matching verifier fails and stores nothing", async () => {
    const login = runLogin(
      { platformUrl: mockPlatform, noBrowser: true },
      {
        prompt: async () => {
          const printed = logs.join("\n").match(/https?:\/\/\S+authorize\S+/);
          const { state } = approve(printed?.[0] ?? "");
          // Another login's challenge: this process's verifier cannot match.
          platformState.challenge = "someone-elses-challenge";
          return `issued-code.${state}`;
        },
      },
    );
    await expect(login).rejects.toThrow(/invalid_grant/);
    expect(await loadCredentials(mockPlatform)).toBeNull();
  });
});

describe("credential store", () => {
  const home = useTempConfigHome("aex-cred-test-");

  const platform = "https://api.agency.test";

  test("round-trips the oauth credential and writes 0600", async () => {
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: "sess-token",
      accessToken: "jwt-token",
      accessTokenExpiresAt: "2026-01-01T00:00:00.000Z",
      scope: "agent:publish agent:read",
    });
    const loaded = await loadCredentials(platform);
    expect(loaded).toEqual({
      kind: "oauth2",
      refreshToken: "sess-token",
      accessToken: "jwt-token",
      accessTokenExpiresAt: "2026-01-01T00:00:00.000Z",
      scope: "agent:publish agent:read",
    });
    const mode = (await stat(credentialsPath(platform))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  test("concurrent writes across origins never lose entries", async () => {
    // Regression for the read-modify-write race: with a single map file, two
    // interleaved saves could each read the empty map and the second rename
    // would erase the first origin's login. Per-origin files make the race
    // structurally impossible — verify a burst of concurrent logins,
    // refreshes, and a logout all land.
    const origins = Array.from(
      { length: 8 },
      (_, i) => `https://platform-${i}.example`,
    );
    await Promise.all(
      origins.map((origin, i) =>
        saveCredentials(origin, { kind: "oauth2", refreshToken: `tok-${i}` }),
      ),
    );
    for (const [i, origin] of origins.entries()) {
      expect((await loadCredentials(origin))?.refreshToken).toBe(`tok-${i}`);
    }

    // Concurrent same-origin refresh + cross-origin delete: the surviving
    // same-origin credential is one COMPLETE write (no torn state), and the
    // delete only affects its own origin.
    const target = "https://platform-0.example";
    const deleted = "https://platform-1.example";
    const untouched = "https://platform-2.example";
    await Promise.all([
      saveCredentials(target, { kind: "oauth2", refreshToken: "refresh-a" }),
      saveCredentials(target, { kind: "oauth2", refreshToken: "refresh-b" }),
      deleteCredentials(deleted),
    ]);
    const survivor = (await loadCredentials(target))?.refreshToken ?? "";
    expect(["refresh-a", "refresh-b"]).toContain(survivor);
    expect(await loadCredentials(deleted)).toBeNull();
    expect((await loadCredentials(untouched))?.refreshToken).toBe("tok-2");
  });

  test("credentialOrigin normalizes to scheme+host+port and rejects garbage", () => {
    expect(credentialOrigin("https://api.agency.test/some/path?x=1")).toBe(
      "https://api.agency.test",
    );
    expect(credentialOrigin("http://localhost:3000/")).toBe(
      "http://localhost:3000",
    );
    expect(() => credentialOrigin("not a url")).toThrow();
  });

  test("credentials are bound to their issuing origin", async () => {
    // The core security property: a credential minted by one platform is
    // NEVER visible to another, so a hostile/typo'd --platform gets nothing.
    await saveCredentials(platform, { kind: "oauth2", refreshToken: "prod" });
    expect(await loadCredentials("https://evil.example")).toBeNull();
    expect(await loadCredentials("http://localhost:3000")).toBeNull();
    // Path/trailing-slash variants of the SAME origin resolve to it.
    expect(await loadCredentials(`${platform}/`)).not.toBeNull();

    // Parallel logins coexist and delete independently.
    await saveCredentials("http://localhost:3000", {
      kind: "oauth2",
      refreshToken: "dev",
    });
    await deleteCredentials(platform);
    expect(await loadCredentials(platform)).toBeNull();
    expect((await loadCredentials("http://localhost:3000"))?.refreshToken).toBe(
      "dev",
    );
  });

  test("missing files and unknown credential kinds load as null", async () => {
    expect(await loadCredentials(platform)).toBeNull();
    // A future credential kind in this origin's file reads as logged-out for
    // an older CLI, never a crash.
    await saveCredentials(platform, { kind: "oauth2", refreshToken: "x" });
    await Bun.write(
      credentialsPath(platform),
      JSON.stringify({ kind: "apiKey", key: "future-format" }),
    );
    expect(await loadCredentials(platform)).toBeNull();
    // The legacy single-map file (pre-per-origin) is simply not consulted.
    await Bun.write(
      join(home.dir(), "silver", "credentials.json"),
      JSON.stringify({ kind: "oauth", sessionToken: "legacy-flat" }),
    );
    expect(await loadCredentials("https://legacy.example")).toBeNull();
  });

  test("malformed oauth fields are rejected at the credential boundary", async () => {
    await Bun.write(
      credentialsPath(platform),
      JSON.stringify({ kind: "oauth2", refreshToken: 42 }),
    );
    expect(await loadCredentials(platform)).toBeNull();

    await Bun.write(
      credentialsPath(platform),
      JSON.stringify({
        kind: "oauth2",
        refreshToken: "valid-session",
        accessToken: { unexpected: true },
      }),
    );
    expect(await loadCredentials(platform)).toEqual({
      kind: "oauth2",
      refreshToken: "valid-session",
    });
  });

  test("a device-grant login from an older aex reads as logged out, but is recognized", async () => {
    await Bun.write(
      credentialsPath(platform),
      JSON.stringify({ kind: "oauth", sessionToken: "old-session" }),
    );
    expect(await loadCredentials(platform)).toBeNull();
    expect(await hasLegacyCredential(platform)).toBe(true);
    expect(await hasLegacyCredential("https://other.example")).toBe(false);
  });

  test("withCredentialLock runs refreshes for one origin one at a time", async () => {
    const order: string[] = [];
    const run = (name: string) =>
      withCredentialLock(platform, async () => {
        order.push(`${name}:start`);
        await Bun.sleep(20);
        order.push(`${name}:end`);
      });
    await Promise.all([run("a"), run("b")]);
    expect(order[1]).toBe(`${order[0]?.slice(0, 1)}:end`);
    expect(order).toHaveLength(4);
  });

  test("withCredentialLock takes over a lock left by a dead process", async () => {
    const lockPath = `${credentialsPath(platform)}.lock`;
    await saveCredentials(platform, { kind: "oauth2", refreshToken: "x" });
    await writeFile(lockPath, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(lockPath, old, old);
    expect(await withCredentialLock(platform, async () => "ran")).toBe("ran");
  });

  test("deleteCredentials removes the entry and tolerates absence", async () => {
    await saveCredentials(platform, { kind: "oauth2", refreshToken: "x" });
    await deleteCredentials(platform);
    expect(await loadCredentials(platform)).toBeNull();
    await deleteCredentials(platform); // second delete is a no-op
  });
});

describe("aex clear", () => {
  const home = useTempConfigHome("aex-clear-");

  test("archives through the selected platform and reports the count or error", async () => {
    const requests: Array<{
      path: string;
      bearer: string | null;
      body: string;
    }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        requests.push({
          path: new URL(request.url).pathname,
          bearer: request.headers.get("authorization"),
          body: await request.text(),
        });
        if (requests.length === 1) return Response.json({ archivedCount: 2 });
        if (requests.length === 2) return Response.json({});
        return Response.json(
          { code: "permission_denied", message: "Archive refused" },
          { status: 403 },
        );
      },
    });
    const platform = server.url.origin;
    try {
      await saveCredentials(platform, {
        kind: "oauth2",
        refreshToken: "test-refresh",
        accessToken: "test-access",
        accessTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
      });
      for (const [code, stdout, stderr] of [
        [0, "Archived 2 local chats.\n", ""],
        [0, "No local chats to archive.\n", ""],
        [1, "", "clear failed: Archive refused\n"],
      ] as const) {
        const proc = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            join(import.meta.dir, "../index.ts"),
            "clear",
            "--platform",
            platform,
          ],
          {
            stdout: "pipe",
            stderr: "pipe",
            timeout: 5_000,
            env: { ...process.env, XDG_CONFIG_HOME: home.dir() },
          },
        );
        const result = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        expect(result).toEqual([code, stdout, stderr]);
      }
      expect(requests).toEqual(
        Array.from({ length: 3 }, () => ({
          path: "/api/v1/rpc/silver.v1.AppService/ArchiveLocalDevChats",
          bearer: "Bearer test-access",
          body: "{}",
        })),
      );
    } finally {
      server.stop(true);
    }
  }, 20_000); // Three sequential CLI processes each have a five-second deadline.
});

describe("decodeJwtExpiryMs", () => {
  test("reads exp from an unsigned-but-well-formed compact JWT", () => {
    const payload = Buffer.from(JSON.stringify({ exp: 1750000000 })).toString(
      "base64url",
    );
    expect(decodeJwtExpiryMs(`eyJhbGciOiJub25lIn0.${payload}.sig`)).toBe(
      1750000000 * 1000,
    );
  });

  test("returns null for garbage", () => {
    expect(decodeJwtExpiryMs("not-a-jwt")).toBeNull();
    expect(decodeJwtExpiryMs("a.b.c")).toBeNull();
  });
});
