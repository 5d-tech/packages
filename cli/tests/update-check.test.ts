// The update notice (src/cli/updateCheck.ts) against a fake platform on port 0
// that answers HEAD <platform>/aex/kit/version like the host's contract and
// counts the requests. The lookup sends no login; a stored login (real, under
// a temp XDG_CONFIG_HOME) must make no difference. The cache file lives under
// a temp XDG_CACHE_HOME. The clock is a parameter, so "an hour later" needs no
// waiting.
//
// Accepts: another version gives the notice; within the hour the saved answer
//   gives it again with no request; an hour later the platform is asked again;
//   a saved answer for another platform does not count; a damaged cache file
//   is replaced; no login, a fresh login and an expired login all give the
//   notice, and the request carries no authorization header.
// Silent: the installed version, no kit, a 404 from an older platform, a 503,
//   a bad version header, a platform slower than the timeout, a plain-http
//   platform that is not this machine.
// Also: which runs want the notice at all, and what `aex --version` prints.

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { saveCredentials } from "../src/cli/credentials";
import { aexVersionText } from "../src/cli/kit";
import {
  kitUpdateNotice,
  UPDATE_CHECK_INTERVAL_MS,
  updateCheckPath,
  wantsUpdateNotice,
} from "../src/cli/updateCheck";

/** An unsigned JWT with the given exp (ms), the shape the CLI reads. */
function makeJwt(expiresAtMs: number): string {
  const encode = (value: { alg: string } | { exp: number }) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({ exp: Math.floor(expiresAtMs / 1000) })}.sig`;
}

/** The fake platform's response and counts for all requests and kit lookups. */
const fake = {
  header: "0.2.0-bbbbbbb",
  status: 0,
  delayMs: 0,
  heads: 0,
  requests: 0,
  authorized: 0,
};

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    fake.requests += 1;
    if (req.headers.has("authorization")) fake.authorized += 1;
    if (new URL(req.url).pathname !== "/aex/kit/version") {
      return new Response("not found", { status: 404 });
    }
    fake.heads += 1;
    if (fake.delayMs) await Bun.sleep(fake.delayMs);
    if (fake.status) return new Response(null, { status: fake.status });
    const headers = new Headers();
    if (fake.header) headers.set("x-aex-kit-version", fake.header);
    return new Response(null, { headers });
  },
});
const platform = `http://localhost:${server.port}`;

afterAll(() => {
  server.stop(true);
});

let dir: string;
let kit: string;
/** The running file of the fixture kit. */
let entry: string;
/** The variables the check reads here: the cache folder. */
type TestEnv = { XDG_CACHE_HOME: string };

let env: TestEnv;
let originalXdg: string | undefined;
const start = Date.UTC(2026, 10, 20, 12);

/** Stores a login with a fresh access token by default. */
async function login(expiresAt = Date.now() + 10 * 60 * 1000): Promise<void> {
  await saveCredentials(platform, {
    kind: "oauth2",
    refreshToken: "refresh-0",
    accessToken: makeJwt(expiresAt),
    accessTokenExpiresAt: new Date(expiresAt).toISOString(),
  });
}

/** Runs the check at `at` (ms since the epoch) against the fake platform. */
function check(at: number, platformUrl = platform, timeoutMs = 2000) {
  return kitUpdateNotice({
    platformUrl,
    env,
    entry,
    now: () => at,
    timeoutMs,
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aex-update-check-test-"));
  kit = join(dir, "kit");
  await mkdir(join(kit, "aex"), { recursive: true });
  await writeFile(join(kit, "aex", "aex.mjs"), "");
  entry = join(kit, "aex", "aex.mjs");
  await writeFile(join(kit, "VERSION"), "0.1.0-aaaaaaa\n");
  env = { XDG_CACHE_HOME: join(dir, "cache") };
  originalXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  Object.assign(fake, {
    header: "0.2.0-bbbbbbb",
    status: 0,
    delayMs: 0,
    heads: 0,
    requests: 0,
    authorized: 0,
  });
});

afterEach(async () => {
  if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdg;
  await rm(dir, { recursive: true, force: true });
});

describe("kitUpdateNotice", () => {
  test("another kit on the platform gives the notice", async () => {
    await login();
    const notice = await check(start);
    expect(notice).toContain("0.2.0-bbbbbbb");
    expect(notice).toContain("installed: 0.1.0-aaaaaaa");
    expect(notice).toContain("aex upgrade");
    expect(fake.heads).toBe(1);
    expect(fake.authorized).toBe(0);
  });

  test("asks at most once an hour, and shows the saved answer between", async () => {
    await login();
    await check(start);
    expect(await check(start + 30 * 60 * 1000)).toContain("0.2.0-bbbbbbb");
    expect(await check(start + UPDATE_CHECK_INTERVAL_MS - 1)).toContain(
      "0.2.0-bbbbbbb",
    );
    expect(fake.heads).toBe(1);
    fake.header = "0.1.0-aaaaaaa";
    expect(await check(start + UPDATE_CHECK_INTERVAL_MS)).toBeUndefined();
    expect(fake.heads).toBe(2);
  });

  test("the installed version gives no notice", async () => {
    await login();
    fake.header = "0.1.0-aaaaaaa";
    expect(await check(start)).toBeUndefined();
  });

  test("no login still gives the notice, with no authorization sent", async () => {
    const notice = await check(start);
    expect(notice).toContain("0.2.0-bbbbbbb");
    expect(fake.heads).toBe(1);
    expect(fake.authorized).toBe(0);
  });

  test("an expired login still gives the notice, with no authorization sent", async () => {
    await login(Date.now() - 60_000);
    expect(await check(start)).toContain("0.2.0-bbbbbbb");
    expect(fake.heads).toBe(1);
    expect(fake.authorized).toBe(0);
  });

  test("a 404 from an older platform is silent and asked again an hour later", async () => {
    fake.status = 404;
    expect(await check(start)).toBeUndefined();
    expect(await check(start + 60 * 1000)).toBeUndefined();
    expect(fake.heads).toBe(1);
    expect(await readFile(updateCheckPath(env), "utf8")).toContain(
      '"latest":null',
    );
    expect(await check(start + UPDATE_CHECK_INTERVAL_MS)).toBeUndefined();
    expect(fake.heads).toBe(2);
  });

  test("a failing platform is silent and asked again an hour later", async () => {
    await login();
    fake.status = 503;
    expect(await check(start)).toBeUndefined();
    expect(await check(start + 60 * 1000)).toBeUndefined();
    expect(fake.heads).toBe(1);
    fake.status = 0;
    expect(await check(start + UPDATE_CHECK_INTERVAL_MS)).toContain(
      "0.2.0-bbbbbbb",
    );
    expect(fake.heads).toBe(2);
  });

  test("a bad or missing version header is ignored", async () => {
    await login();
    fake.header = "../../etc";
    expect(await check(start)).toBeUndefined();
    fake.header = "";
    expect(await check(start + UPDATE_CHECK_INTERVAL_MS)).toBeUndefined();
  });

  test("a platform slower than the timeout is silent", async () => {
    await login();
    fake.delayMs = 500;
    const began = Date.now();
    expect(await check(start, platform, 50)).toBeUndefined();
    expect(Date.now() - began).toBeLessThan(400);
  });

  test("a saved answer for another platform does not count", async () => {
    await login();
    const path = updateCheckPath(env);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      JSON.stringify({
        platform: "https://other.example",
        checkedAt: start,
        latest: "9.9.9",
      }),
    );
    expect(await check(start + 1)).toContain("0.2.0-bbbbbbb");
    expect(fake.heads).toBe(1);
  });

  test("a damaged cache file is replaced", async () => {
    await login();
    const path = updateCheckPath(env);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{not json");
    expect(await check(start)).toContain("0.2.0-bbbbbbb");
    expect(await readFile(path, "utf8")).toContain('"latest":"0.2.0-bbbbbbb"');
  });

  test("no kit, or a kit without a version: no notice and no request", async () => {
    await login();
    const npm = join(dir, "npm", "dist", "aex.mjs");
    await mkdir(dirname(npm), { recursive: true });
    await writeFile(npm, "");
    entry = npm;
    expect(await check(start)).toBeUndefined();
    entry = join(kit, "aex", "aex.mjs");
    await rm(join(kit, "VERSION"));
    expect(await check(start)).toBeUndefined();
    expect(fake.heads).toBe(0);
  });

  test("an npm aex with AEX_HOME at a kit gets no notice", async () => {
    await login();
    const npm = join(dir, "npm", "dist", "aex.mjs");
    await mkdir(dirname(npm), { recursive: true });
    await writeFile(npm, "");
    entry = npm;
    const previous = process.env.AEX_HOME;
    process.env.AEX_HOME = kit;
    try {
      expect(
        await kitUpdateNotice({
          platformUrl: platform,
          env: { ...env, AEX_HOME: kit },
          entry,
          now: () => start,
        }),
      ).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.AEX_HOME;
      else process.env.AEX_HOME = previous;
    }
    expect(fake.heads).toBe(0);
  });

  test("plain http to another machine is never asked", async () => {
    expect(await check(start, "http://platform.example")).toBeUndefined();
  });
});

describe("wantsUpdateNotice", () => {
  test("a person at a terminal running an ordinary command", () => {
    expect(wantsUpdateNotice("pack", {}, true)).toBe(true);
  });

  test("not when stderr is not a terminal", () => {
    expect(wantsUpdateNotice("pack", {}, false)).toBe(false);
  });

  test("not for upgrade, login or logout", () => {
    for (const command of ["upgrade", "login", "logout"]) {
      expect(wantsUpdateNotice(command, {}, true)).toBe(false);
    }
  });

  test("not with AEX_NO_UPDATE_CHECK or in CI", () => {
    expect(wantsUpdateNotice("pack", { AEX_NO_UPDATE_CHECK: "1" }, true)).toBe(
      false,
    );
    expect(wantsUpdateNotice("pack", { CI: "true" }, true)).toBe(false);
    expect(
      wantsUpdateNotice(
        "pack",
        { AEX_NO_UPDATE_CHECK: "0", CI: "false" },
        true,
      ),
    ).toBe(true);
  });
});

describe("aexVersionText", () => {
  test("adds the installed kit's version", async () => {
    expect(await aexVersionText("0.1.0", entry)).toBe(
      "0.1.0 (aex kit 0.1.0-aaaaaaa)",
    );
  });

  test("is the CLI version alone without a kit", async () => {
    expect(await aexVersionText("0.1.0", join(dir, "nowhere"))).toBe("0.1.0");
  });
});
