// The update notice (src/cli/updateCheck.ts) against a fake npm registry on
// port 0, which records each request. The entry file, its link and the cache
// are real files under a temp folder. The environment, terminal, clock and URL
// are parameters.
//
// Accepts: a strictly newer saved version gives the line (compared as numbers),
//   also when the saved answer is stale.
// Silent: a check that throws, the same or an older version, no saved answer yet, a failed answer
//   (saved, not asked again that day), a server that hangs, a damaged cache, a
//   cache folder that cannot be written.
// Rejects, with no request: not an npm install, no terminal, CI,
//   AEX_NO_UPDATE_CHECK, `upgrade`, `completion`.

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkForUpdate,
  type UpdateCheckOptions,
  updateCheckPath,
} from "../src/cli/updateCheck";

/** One request the fake registry got. */
interface Asked {
  path: string;
  authorization: string | null;
}

const asked: Asked[] = [];

/** How the fake registry hangs: it sends nothing, or stops after headers. */
type Hang = "answer" | "body" | undefined;

/** What the fake registry answers. */
interface Answer {
  body: string;
  status: number;
  hang: Hang;
}

const fake: Answer = {
  body: "",
  status: 200,
  hang: undefined,
};

const server = Bun.serve({
  port: 0,
  fetch(req) {
    asked.push({
      path: new URL(req.url).pathname,
      authorization: req.headers.get("authorization"),
    });
    if (fake.hang === "answer") return new Promise<Response>(() => {});
    if (fake.hang === "body") return new Response(new ReadableStream());
    return new Response(fake.body, { status: fake.status });
  },
});

afterAll(() => {
  server.stop(true);
});

const start = Date.UTC(2026, 11, 1, 12);
const DAY = 24 * 60 * 60 * 1000;
let dir: string;
/** An npm install's running file, reached through its bin link. */
let bin: string;
/** The variables the check reads here: the cache folder. */
type TestEnv = { XDG_CACHE_HOME: string };
let env: TestEnv;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aex-update-check-"));
  const file = join(dir, "lib/node_modules/@5d-tech/aex-cli/dist/aex.mjs");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "");
  bin = join(dir, "aex");
  await symlink(file, bin);
  env = { XDG_CACHE_HOME: join(dir, "cache") };
  publish("0.1.7");
  Object.assign(fake, { status: 200, hang: undefined });
  asked.length = 0;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Makes `version` the latest on the fake registry. */
function publish(version: string): void {
  fake.body = JSON.stringify({ name: "@5d-tech/aex-cli", version });
}

/** One run of `aex sessions` at 0.1.6, with its check awaited. */
async function run(at = start, options: Partial<UpdateCheckOptions> = {}) {
  const result = await checkForUpdate({
    version: "0.1.6",
    args: ["sessions"],
    entry: bin,
    env,
    stderrIsTerminal: true,
    now: () => at,
    url: `http://127.0.0.1:${server.port}/@5d-tech%2Faex-cli/latest`,
    ...options,
  });
  await result.check;
  return result.notice;
}

describe("the line", () => {
  test("the second command names the newer version, with no login sent", async () => {
    expect(await run()).toBeUndefined();
    expect(await run(start + 1)).toBe(
      "a new aex is available: 0.1.7 (you have 0.1.6). to update, run: npm install --global @5d-tech/aex-cli@latest",
    );
    expect(asked).toEqual([
      { path: "/@5d-tech%2Faex-cli/latest", authorization: null },
    ]);
  });

  test.each([
    ["0.1.10", "0.1.9", true],
    ["1.0.0", "0.9.9", true],
    ["0.1.6", "0.1.6", false],
    ["0.1.9", "0.1.10", false],
    ["0.1.7-beta.1", "0.1.6", false],
  ])("latest %s over installed %s is announced: %p", async (latest, installed, announced) => {
    publish(latest);
    await run(start, { version: installed });
    const notice = await run(start + 1, { version: installed });
    expect(notice !== undefined).toBe(announced);
  });

  test("a saved answer is not announced after the update to it", async () => {
    await run();
    expect(await run(start + 1, { version: "0.1.7" })).toBeUndefined();
  });
});

describe("how often npm is asked", () => {
  test("once a day, with the saved answer shown while the next check runs", async () => {
    await run();
    await run(start + DAY - 1);
    expect(asked.length).toBe(1);
    publish("0.1.8");
    expect(await run(start + DAY)).toContain("0.1.7");
    expect(asked.length).toBe(2);
    expect(await run(start + DAY + 1)).toContain("0.1.8");
  });

  test("a saved time in the future does not stop the check", async () => {
    await run(start + 2 * DAY);
    await run(start);
    expect(asked.length).toBe(2);
  });

  test.each([
    ["an error status", 503, JSON.stringify({ version: "9.0.0" })],
    ["a body that is not JSON", 200, "<html>"],
  ])("%s is saved and not retried within the day", async (_, status, body) => {
    Object.assign(fake, { status, body });
    expect(await run()).toBeUndefined();
    expect(await run(start + 1)).toBeUndefined();
    expect(asked.length).toBe(1);
    expect(JSON.parse(await readFile(updateCheckPath(env), "utf8"))).toEqual({
      checkedAt: start,
    });
  });

  test.each([
    "answer",
    "body",
  ] satisfies Hang[])("a server that hangs on the %s is given up on and saved", async (hang) => {
    fake.hang = hang;
    expect(await run()).toBeUndefined();
    expect(await run(start + 1)).toBeUndefined();
    expect(asked.length).toBe(1);
    // A failed request saves the time and no version.
    expect(JSON.parse(await readFile(updateCheckPath(env), "utf8"))).toEqual({
      checkedAt: start,
    });
  });

  test("the check is not awaited before the command starts", async () => {
    fake.hang = "answer";
    const result = await checkForUpdate({
      version: "0.1.6",
      args: [],
      entry: bin,
      env,
      stderrIsTerminal: true,
      url: `http://127.0.0.1:${server.port}/`,
    });
    const first = await Promise.race([
      result.check?.then(() => "check"),
      Promise.resolve("command"),
    ]);
    expect(first).toBe("command");
    await result.check;
  });

  test("a damaged cache file is replaced", async () => {
    await mkdir(dirname(updateCheckPath(env)), { recursive: true });
    await writeFile(updateCheckPath(env), "{not json");
    expect(await run()).toBeUndefined();
    expect(await run(start + 1)).toContain("0.1.7");
  });

  // Another aex may be reading while this one saves.
  test("a save replaces the cache file without rewriting it in place", async () => {
    await run();
    const path = updateCheckPath(env);
    const before = await readFile(path, "utf8");
    const reader = await open(path);
    try {
      await run(start + DAY);
      expect(await reader.readFile("utf8")).toBe(before);
    } finally {
      await reader.close();
    }
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      checkedAt: start + DAY,
      latest: "0.1.7",
    });
    expect(await readdir(dirname(path))).toEqual(["update-check.json"]);
  });

  test("a cache folder that cannot be written is silent", async () => {
    await writeFile(env.XDG_CACHE_HOME, "a file, not a folder");
    expect(await run()).toBeUndefined();
    expect(asked.length).toBe(1);
  });
});

// A user id with no home folder: `homedir()` throws, and the check once took
// the whole command down with it. The fixture stands in for such a system.
test("a check that throws does not stop the command", async () => {
  const entry = join(dir, "lib/node_modules/@5d-tech/aex-cli/dist/aex.mjs");
  await writeFile(
    entry,
    `import { mock } from "bun:test";
import * as os from "node:os";

const real = { ...os };
mock.module("node:os", () => ({
  ...real,
  homedir: () => {
    throw new Error("no home folder");
  },
}));
process.stderr.isTTY = true;
await import(${JSON.stringify(join(import.meta.dir, "..", "index.ts"))});
`,
  );
  const proc = Bun.spawn(["bun", entry, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect({ stderr, code }).toEqual({ stderr: "", code: 0 });
  expect(stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
});

describe("no line and no request", () => {
  test.each([
    ["no terminal", { stderrIsTerminal: false }, {}],
    ["CI", {}, { CI: "true" }],
    ["AEX_NO_UPDATE_CHECK", {}, { AEX_NO_UPDATE_CHECK: "1" }],
    ["upgrade", { args: ["upgrade"] }, {}],
    ["completion", { args: ["completion", "zsh"] }, {}],
    ["an option first", { args: ["--json", "completion", "zsh"] }, {}],
  ])("%s", async (_, options, extra) => {
    // A saved newer version, which each case must also keep quiet.
    await run();
    asked.length = 0;
    expect(
      await run(start + DAY, {
        ...options,
        env: { ...env, ...extra },
      }),
    ).toBeUndefined();
    expect(asked).toEqual([]);
  });

  test.each([
    ["a clone", "packages/cli/index.ts"],
    ["a kit", "kit/aex/aex.mjs"],
    ["another package", "node_modules/other/dist/aex.mjs"],
  ])("%s is not an npm install", async (_, path) => {
    const entry = join(dir, path);
    await mkdir(dirname(entry), { recursive: true });
    await writeFile(entry, "");
    expect(await run(start, { entry })).toBeUndefined();
    expect(asked).toEqual([]);
  });
});
