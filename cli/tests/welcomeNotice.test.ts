// Tests for the welcome-credit message `aex login` prints: the formatter and
// the best-effort lookup, against an in-process mock platform that answers
// AppService GetAllocation.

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
import { saveCredentials } from "../src/cli/credentials";
import { fetchWelcomeNotice } from "../src/cli/welcomeNotice";

/** Points XDG_CONFIG_HOME at a fresh temp dir for each test in the file. */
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
}

function makeJwt(expiresAtMs: number): string {
  const encode = (value: Record<string, string | number>) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none" })}.${encode({ exp: Math.floor(expiresAtMs / 1000) })}.sig`;
}

type Handler = (req: Request) => Response | Promise<Response>;
let handler: Handler = () => new Response("unset", { status: 500 });
let seenBearer = "";

const platformServer = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/api/v1/rpc/silver.v1.AppService/GetAllocation") {
      seenBearer = req.headers.get("authorization") ?? "";
      return handler(req);
    }
    return new Response("not found", { status: 404 });
  },
});
const platform = `http://localhost:${platformServer.port}`;
afterAll(() => platformServer.stop(true));

/** Answers GetAllocation with these proto-JSON fields. */
function allocation(fields: Record<string, string>) {
  handler = () => Response.json(fields);
}

const noColor = { isTTY: false };

describe("fetchWelcomeNotice", () => {
  useTempConfigHome("aex-welcome-");
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    seenBearer = "";
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    await saveCredentials(platform, {
      kind: "oauth2",
      refreshToken: "refresh-1",
      accessToken: makeJwt(Date.now() + 15 * 60 * 1000),
      accessTokenExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    });
  });
  afterEach(() => {
    process.env.NO_COLOR = savedEnv.NO_COLOR;
    process.env.FORCE_COLOR = savedEnv.FORCE_COLOR;
    if (savedEnv.NO_COLOR === undefined) delete process.env.NO_COLOR;
    if (savedEnv.FORCE_COLOR === undefined) delete process.env.FORCE_COLOR;
  });

  test("shows the amount when the welcome credit is unspent", async () => {
    allocation({
      welcomeGrantedUsd: "10.000000",
      welcomeRemainingUsd: "10.000000",
    });
    const lines = await fetchWelcomeNotice({
      platformUrl: platform,
      stream: noColor,
    });
    expect(seenBearer).toStartWith("Bearer ");
    expect(lines).toEqual([
      "welcome to Agency! we've gifted you $10 of credits.",
      "you can use them to:",
      "",
      "  build agents     aex init",
      "  run agents       aex run",
      "  explore agents   https://app.agency",
      "",
      "publish with --public or --open to get an invite link",
      "(whoever signs up with it skips the waitlist).",
      "",
      "share what you're building: https://discord.gg/7GGDJJB7h3",
      "",
    ]);
  });

  test("formats a fractional amount with two decimals", async () => {
    allocation({
      welcomeGrantedUsd: "12.500000",
      welcomeRemainingUsd: "12.5",
    });
    const lines = await fetchWelcomeNotice({
      platformUrl: platform,
      stream: noColor,
    });
    expect(lines?.[0]).toContain("gifted you $12.50 of credits.");
  });

  test("shows nothing once some credit is spent", async () => {
    allocation({
      welcomeGrantedUsd: "10.000000",
      welcomeRemainingUsd: "9.990000",
    });
    expect(
      await fetchWelcomeNotice({ platformUrl: platform, stream: noColor }),
    ).toBeUndefined();
  });

  test("shows nothing when granted is 0", async () => {
    allocation({ welcomeGrantedUsd: "0.000000", welcomeRemainingUsd: "0" });
    expect(
      await fetchWelcomeNotice({ platformUrl: platform, stream: noColor }),
    ).toBeUndefined();
  });

  test("shows nothing when the fields are missing (proto JSON omits zero)", async () => {
    allocation({});
    expect(
      await fetchWelcomeNotice({ platformUrl: platform, stream: noColor }),
    ).toBeUndefined();
  });

  test("shows nothing on PermissionDenied (an older backend)", async () => {
    handler = () =>
      Response.json(
        { code: "permission_denied", message: "not allowed" },
        { status: 403 },
      );
    expect(
      await fetchWelcomeNotice({ platformUrl: platform, stream: noColor }),
    ).toBeUndefined();
  });

  test("shows nothing on Unavailable", async () => {
    handler = () => new Response("down", { status: 503 });
    expect(
      await fetchWelcomeNotice({ platformUrl: platform, stream: noColor }),
    ).toBeUndefined();
  });

  test("shows nothing, and returns promptly, when the call times out", async () => {
    handler = () => new Promise<Response>(() => {});
    const started = Date.now();
    const lines = await fetchWelcomeNotice({
      platformUrl: platform,
      stream: noColor,
      timeoutMs: 100,
    });
    expect(lines).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("has no ANSI escapes when color is off", async () => {
    process.env.NO_COLOR = "1";
    process.env.FORCE_COLOR = "1";
    allocation({
      welcomeGrantedUsd: "10.000000",
      welcomeRemainingUsd: "10.000000",
    });
    const lines = await fetchWelcomeNotice({
      platformUrl: platform,
      stream: { isTTY: true },
    });
    expect(lines?.join("\n")).not.toContain("\x1b");
  });

  test("has no ANSI escapes when stdout is not a TTY", async () => {
    allocation({
      welcomeGrantedUsd: "10.000000",
      welcomeRemainingUsd: "10.000000",
    });
    const lines = await fetchWelcomeNotice({
      platformUrl: platform,
      stream: { isTTY: false },
    });
    expect(lines?.join("\n")).not.toContain("\x1b");
  });

  test("styles the message when color is forced", async () => {
    process.env.FORCE_COLOR = "1";
    allocation({
      welcomeGrantedUsd: "10.000000",
      welcomeRemainingUsd: "10.000000",
    });
    const lines = await fetchWelcomeNotice({
      platformUrl: platform,
      stream: { isTTY: false },
    });
    expect(lines).toEqual([
      "\x1b[1mwelcome to Agency!\x1b[22m we've gifted you \x1b[38;5;202m\x1b[1m$10\x1b[22m\x1b[39m of credits.",
      "you can use them to:",
      "",
      "  \x1b[2mbuild agents\x1b[22m     \x1b[1maex init\x1b[22m",
      "  \x1b[2mrun agents\x1b[22m       \x1b[1maex run\x1b[22m",
      "  \x1b[2mexplore agents\x1b[22m   \x1b[1mhttps://app.agency\x1b[22m",
      "",
      "publish with --public or --open to get an invite link",
      "(whoever signs up with it skips the waitlist).",
      "",
      "share what you're building: https://discord.gg/7GGDJJB7h3",
      "",
    ]);
    // One accent only: orange on the amount, no other foreground color.
    const esc = String.fromCharCode(27);
    const foreground = new RegExp(`${esc}\\[(3[0-8]|38;[0-9;]+|9[0-7])m`, "g");
    const colors = (lines ?? []).join("\n").match(foreground);
    expect(colors).toEqual(["\x1b[38;5;202m"]);
  });
});
