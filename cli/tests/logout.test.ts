// Tests for `aex logout`'s outcome reporting (src/cli/auth.ts runLogout)
// against an in-process mock backend. The review-hardened contract: plain
// "logged out" is only printed when the server confirmed the revocation (2xx)
// or no longer knew the refresh token (400 invalid_request); any other
// outcome warns that the server-side login may survive — while the LOCAL
// credential is deleted in every case so a broken backend can't pin a token
// on disk.

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLogout } from "../src/cli/auth";
import {
  credentialsPath,
  hasLegacyCredential,
  loadCredentials,
  saveCredentials,
} from "../src/cli/credentials";

/** What the mock backend answers and what it last received. */
interface RevokeServerState {
  revokeStatus: number;
  /** The form body of the last revocation request. */
  revoked: Record<string, string>;
}

const state: RevokeServerState = {
  revokeStatus: 200,
  revoked: {},
};

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/auth/oauth2/revoke" && req.method === "POST") {
      state.revoked = Object.fromEntries(new URLSearchParams(await req.text()));
      return Response.json(
        state.revokeStatus < 400 ? null : { error: "invalid_request" },
        { status: state.revokeStatus },
      );
    }
    return new Response("not found", { status: 404 });
  },
});
const platform = `http://localhost:${server.port}`;

afterAll(() => {
  server.stop(true);
});

describe("runLogout", () => {
  let configDir: string;
  let originalXdg: string | undefined;
  let logs: string[];
  let warns: string[];
  let logSpy: ReturnType<typeof spyOn>;
  let warnSpy: ReturnType<typeof spyOn>;

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), "aex-logout-test-"));
    originalXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configDir;
    state.revokeStatus = 200;
    state.revoked = {};
    logs = [];
    warns = [];
    logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    });
    warnSpy = spyOn(console, "warn").mockImplementation(
      (...args: unknown[]) => {
        warns.push(args.join(" "));
      },
    );
  });

  afterEach(async () => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
    await rm(configDir, { recursive: true, force: true });
  });

  test("server-confirmed revocation prints 'logged out' and deletes the credential", async () => {
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: "refresh-abc",
    });
    await runLogout({ platformUrl: platform });
    expect(state.revoked).toEqual({
      client_id: "aex",
      token: "refresh-abc",
      token_type_hint: "refresh_token",
    });
    expect(logs).toContain("logged out");
    expect(warns).toEqual([]);
    expect(await loadCredentials(platform)).toBeNull();
  });

  test("an unknown token (400 invalid_request) counts as already revoked: clean 'logged out'", async () => {
    state.revokeStatus = 400;
    await saveCredentials(platform, { kind: "oauth2", refreshToken: "dead" });
    await runLogout({ platformUrl: platform });
    expect(logs).toContain("logged out");
    expect(warns).toEqual([]);
    expect(await loadCredentials(platform)).toBeNull();
  });

  test("a server error warns that the session may survive, but still deletes locally", async () => {
    state.revokeStatus = 500;
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: "refresh",
    });
    await runLogout({ platformUrl: platform });
    expect(logs).not.toContain("logged out");
    expect(warns.join("\n")).toContain("may remain active");
    expect(await loadCredentials(platform)).toBeNull();
  });

  test("an unreachable backend warns, and still deletes locally", async () => {
    // A port nothing listens on — connection refused, not an HTTP status.
    const deadPlatform = "http://localhost:1";
    await saveCredentials(deadPlatform, {
      kind: "oauth2",
      refreshToken: "refresh",
    });
    await runLogout({ platformUrl: deadPlatform });
    expect(warns.join("\n")).toContain("could not be reached");
    expect(await loadCredentials(deadPlatform)).toBeNull();
  });

  test("logging out while logged out is a friendly no-op", async () => {
    await runLogout({ platformUrl: platform });
    expect(logs).toContain("not logged in");
    expect(state.revoked).toEqual({});
  });

  test("a device-grant login from an older aex is deleted locally", async () => {
    await Bun.write(
      credentialsPath(platform),
      JSON.stringify({ kind: "oauth", sessionToken: "old" }),
    );
    await runLogout({ platformUrl: platform });
    expect(logs).toContain("logged out");
    expect(state.revoked).toEqual({});
    expect(await hasLegacyCredential(platform)).toBe(false);
  });
});
