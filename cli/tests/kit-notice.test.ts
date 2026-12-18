// The kit deprecation line and `aex upgrade`, through real processes. Each
// test runs `index.ts` by way of a fixture `aex.mjs` (a kit's running file is
// `<kit>/aex/aex.mjs`; an npm aex's is not) with stdin, stdout and stderr
// piped, so there is no terminal. A fake platform on port 0 is the configured
// platform (AEX_PLATFORM_URL) and records every request: a kit command must
// send none.
//
// Accepts: a kit command prints the line once on stderr with no terminal, in
//   CI, with AEX_NO_UPDATE_CHECK, and with --json (stdout still parses).
// Rejects: nothing prints it on npm (AEX_HOME at a kit or not), or for
//   `upgrade` and `completion` on a kit.
// `upgrade` on a kit prints the switch steps, with the link aex was started
//   from, and exits 0.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KIT_DEPRECATION_NOTICE } from "../src/cli/kitNotice";

const INDEX = join(import.meta.dir, "..", "index.ts");

const requests: string[] = [];
const platform = Bun.serve({
  port: 0,
  fetch(req) {
    requests.push(`${req.method} ${new URL(req.url).pathname}`);
    return new Response("no", { status: 404 });
  },
});

let dir: string;
let kitEntry: string;
let npmEntry: string;

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "aex-kit-notice-")));
  const source = `import ${JSON.stringify(INDEX)};\n`;
  kitEntry = join(dir, "kit", "aex", "aex.mjs");
  npmEntry = join(dir, "npm", "dist", "aex.mjs");
  await mkdir(join(dir, "kit", "aex"), { recursive: true });
  await mkdir(join(dir, "npm", "dist"), { recursive: true });
  await writeFile(kitEntry, source);
  await writeFile(npmEntry, source);
});

afterAll(async () => {
  platform.stop(true);
  await rm(dir, { recursive: true, force: true });
});

/** Runs `aex <args>` from `entry`, with no terminal, and returns what it printed. */
async function aex(
  entry: string,
  args: string[],
  extra: Record<string, string> = {},
) {
  requests.length = 0;
  const proc = Bun.spawn(["bun", entry, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: join(dir, "home"),
      XDG_CONFIG_HOME: join(dir, "config"),
      XDG_CACHE_HOME: join(dir, "cache"),
      AEX_PLATFORM_URL: `http://localhost:${platform.port}`,
      ...extra,
    },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

describe("on a kit", () => {
  test("a command prints the line once on stderr, with no terminal", async () => {
    const run = await aex(kitEntry, ["sessions"]);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe(`${KIT_DEPRECATION_NOTICE}\n`);
    expect(KIT_DEPRECATION_NOTICE).toBe(
      "the aex kit is deprecated — run aex upgrade to see how to switch to npm",
    );
    expect(requests).toEqual([]);
  });

  test("a command that fails and exits on its own still prints it", async () => {
    const run = await aex(kitEntry, ["whoami"]);
    expect(run.code).toBe(1);
    expect(run.stderr.split("\n")[0]).toBe(KIT_DEPRECATION_NOTICE);
  });

  test("with --json, stdout is only the JSON", async () => {
    const run = await aex(kitEntry, ["sessions", "--json"]);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual([]);
    expect(run.stderr).toBe(`${KIT_DEPRECATION_NOTICE}\n`);
  });

  test.each([
    ["CI", { CI: "1" }],
    ["AEX_NO_UPDATE_CHECK", { AEX_NO_UPDATE_CHECK: "1" }],
  ])("it shows with %s set", async (_, env) => {
    const run = await aex(kitEntry, ["sessions", "--json"], env);
    expect(JSON.parse(run.stdout)).toEqual([]);
    expect(run.stderr).toBe(`${KIT_DEPRECATION_NOTICE}\n`);
  });

  test("upgrade prints the steps with the path it started from, exits 0, and sends nothing", async () => {
    const run = await aex(kitEntry, ["upgrade"], {
      HOME: join(dir, "elsewhere"),
    });
    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      [
        "the aex kit is deprecated. to switch to npm, run:",
        "  npm i -g @5d-tech/aex-cli",
        `  rm ${kitEntry}`,
        "",
        "your login and sessions carry over",
        "",
      ].join("\n"),
    );
    // The notice is for the other commands: upgrade shows the full steps.
    expect(run.stderr).toBe("");
    expect(requests).toEqual([]);
  });

  test("completion prints its script and no notice", async () => {
    const run = await aex(kitEntry, ["completion", "zsh"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("compdef");
    expect(run.stderr).toBe("");
  });

  test("no command sends a request", async () => {
    for (const args of [["sessions"], ["whoami"], ["upgrade"], ["config"]]) {
      await aex(kitEntry, args);
      expect(requests).toEqual([]);
    }
  });
});

describe("on npm", () => {
  test.each([
    ["unset", undefined],
    ["pointing at a kit", "kit"],
  ])("a command prints no notice with AEX_HOME %s", async (_, name) => {
    const extra: Record<string, string> = name
      ? { AEX_HOME: join(dir, name) }
      : {};
    const run = await aex(npmEntry, ["sessions", "--json"], extra);
    expect(JSON.parse(run.stdout)).toEqual([]);
    expect(run.stderr).toBe("");
    expect(requests).toEqual([]);
  });

  test("upgrade says how to update with npm", async () => {
    const run = await aex(npmEntry, ["upgrade"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toBe(
      "this aex was installed with npm. to update it, run:\n  npm i -g @5d-tech/aex-cli@latest\n",
    );
    expect(run.stderr).toBe("");
    expect(requests).toEqual([]);
  });
});
