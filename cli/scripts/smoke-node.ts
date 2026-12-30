// Smoke test: the built CLI must run under Node, with no Bun on the path of
// the code under test.
//
// The unit and integration suites run the CLI's source under Bun, so nothing
// else in CI would notice a Bun-only API or dependency reaching the shipped
// bundle (the Biome guard covers the `Bun` global, not a library that needs
// Bun). This script is the check: it builds dist/aex.mjs, then drives it with
// the `node` binary through the commands that need no backend: version, clear
// while signed out, init, pack, check, inspect, and chat. Chat covers both the
// no-terminal refusal and the TUI against a fixture agent. An npm-style copy
// of the bundle must also exit soon when the DNS server never answers its
// update check. The script also
// packs the same directory under Bun and checks for byte-identical archives:
// format pins one deflate stream so a bundle's bytes do not depend on the
// runtime that packed it (axe/specs/file-format.md §3.5).
//
// The script is tooling and runs under Bun (`bun scripts/smoke-node.ts`, or
// `bun run smoke:node`); only the child processes are Node. The chat
// step runs in a pseudo-terminal provided by the Bun test driver.

import { strict as assert } from "node:assert";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { hashBytes } from "@axe-protocol/core";
import { createFixtureAgent, fixtureRunTurn } from "@portal-protocol/core/v1";
import { runPack } from "../src/cli/pack";

const cliDir = join(import.meta.dir, "..");
const bundle = join(cliDir, "dist", "aex.mjs");
/** How long the chat may take to connect to the in-process fixture agent. */
const CHAT_READY_TIMEOUT_MS = 20_000;

/** Launch the shipped HTTP server with an isolated on-device model fixture. */
async function checkPicServer(root: string) {
  const cwd = join(root, "standalone");
  await mkdir(cwd);
  const fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/api/tags":
          return Response.json({ models: [{ model: "test:1" }] });
        case "/api/show":
          return Response.json({ capabilities: ["completion"] });
        case "/v1/chat/completions":
          return Response.json({
            model: "test:1",
            choices: [{ message: { role: "assistant", content: "hello" } }],
          });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    for (const args of [
      [
        "providers",
        "add",
        "ollama",
        "--name",
        "local-models",
        "--base-url",
        "http://127.0.0.1:" + fixture.port,
      ],
      [
        "providers",
        "use",
        "local-models",
        "--for",
        "models",
        "--profile",
        "work",
        "--model",
        "test:1",
      ],
    ]) {
      const run = runNode(args, cwd);
      assert.equal(run.exitCode, 0, run.output);
    }
    const child = Bun.spawn(
      [
        "node",
        bundle,
        "pic",
        "serve",
        "--profile",
        "work",
        "--model",
        "ollama:test:1",
        "--port",
        "0",
      ],
      {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "inherit",
        env: {
          ...process.env,
          XDG_CONFIG_HOME: join(cwd, "xdg"),
          AEX_HOME: join(cwd, "kit"),
        },
      },
    );
    const timeout = setTimeout(() => child.kill("SIGKILL"), 20000);
    try {
      const reader = child.stdout.getReader();
      let text = "";
      while (!text.includes("/pic/mcp")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Listener did not start: " + text);
        text += new TextDecoder().decode(chunk.value);
      }
      const base = text.match(/http:\/\/127\.0\.0\.1:\d+\/pic/u)?.[0];
      assert(base);
      const send = (
        path: string,
        body: Record<string, string | number | Record<string, string>[]>,
      ) =>
        fetch(base + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });
      const reply = await send("/tokens/chat/completions", {
        model: "default",
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(reply.status, 200);
      assert.match(await reply.text(), /hello/u);
      const tools = await send("/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      });
      assert.equal(tools.status, 200);
      assert.match(await tools.text(), /"tools"/u);
      child.kill("SIGTERM");
      assert.equal(await child.exited, 0);
      console.log("✓ PIC serves local inference and MCP on the same port");
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
  } finally {
    fixture.stop(true);
  }
}

/** One finished `node dist/aex.mjs …` run. */
interface NodeRun {
  exitCode: number;
  output: string;
}

/** Runs the bundle under `node` with stdin closed, capturing both streams. */
function runNode(
  args: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): NodeRun {
  const proc = Bun.spawnSync(["node", bundle, ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // A scratch config home keeps the run off the developer's real config.
    // A scratch AEX_HOME keeps sessions off the developer's own ~/.aex.
    env: {
      ...process.env,
      TOKENS_URL: "",
      AEX_SMOKE_PROVIDER_KEY: "fixture-private-value",
      XDG_CONFIG_HOME: join(cwd, "xdg"),
      AEX_HOME: join(cwd, "kit"),
      ...extraEnv,
    },
  });
  return {
    exitCode: proc.exitCode ?? 1,
    output: `${proc.stdout.toString()}${proc.stderr.toString()}`,
  };
}

/** Require one parseable document and ensure local credentials never enter reports. */
function jsonReport(cwd: string, args: string[], exitCode = 0): unknown {
  const run = runNode([...args, "--json"], cwd);
  const step = `${args.join(" ")} --json`;
  if (run.exitCode !== exitCode) fail(step, `unexpected exit ${run.exitCode}`);
  if (run.output.includes("fixture-private-value"))
    fail(step, "credential exposed");
  const value: unknown = JSON.parse(run.output);
  console.log(`✓ ${step}`);
  return value;
}

/** Fails the smoke test with the step's name and what the CLI printed. */
function fail(step: string, detail: string): never {
  console.error(`✗ ${step}\n${detail}`);
  process.exit(1);
}

/** Runs one CLI step and requires an exit code and a substring of its output. */
function expectRun(
  step: string,
  run: NodeRun,
  expected: { exitCode: number; includes: string },
): void {
  if (
    run.exitCode !== expected.exitCode ||
    !run.output.includes(expected.includes)
  ) {
    fail(
      step,
      `expected exit ${expected.exitCode} and output containing ${JSON.stringify(expected.includes)}; got exit ${run.exitCode}:\n${run.output}`,
    );
  }
  console.log(`✓ ${step}`);
}

/**
 * Packs `sourceDir` in this Bun process and requires the archive to equal the
 * one `node` packed at `nodeArchive`, byte for byte.
 */
async function expectSameBytesAsBun(
  sourceDir: string,
  nodeArchive: string,
  cwd: string,
): Promise<void> {
  const step = "pack under node and under bun gives the same bytes";
  const bunArchive = join(cwd, "smoke-bun.axe");
  await runPack({ sourceDir, outputPath: bunArchive });
  const nodeSha = hashBytes(await readFile(nodeArchive));
  const bunSha = hashBytes(await readFile(bunArchive));
  if (nodeSha !== bunSha) {
    fail(step, `node packed sha256 ${nodeSha}\nbun  packed sha256 ${bunSha}`);
  }
  console.log(`✓ ${step} (sha256 ${nodeSha.slice(0, 12)}…)`);
}

/**
 * Runs an npm-style copy of the bundle with a DNS server that never answers.
 * The update check's lookup must be cancelled, so each command exits at once.
 */
async function expectDeadDnsNotToHold(cwd: string): Promise<void> {
  const step = "a DNS server that never answers does not hold a command";
  const installed = join(cwd, "node_modules/@5d-tech/aex-cli/dist/aex.mjs");
  await mkdir(dirname(installed), { recursive: true });
  await copyFile(bundle, installed);
  // Sends the check's resolver to the silent server, and stands in a terminal.
  const preload = join(cwd, "dead-dns.cjs");
  await writeFile(
    preload,
    `const { Resolver } = require("node:dns");
const resolve4 = Resolver.prototype.resolve4;
Resolver.prototype.resolve4 = function (...args) {
  this.setServers([process.env.AEX_SMOKE_DNS]);
  return resolve4.apply(this, args);
};
process.stderr.isTTY = true;
`,
  );
  for (const command of ["--version", "sessions"]) {
    const silent = createSocket("udp4");
    let queries = 0;
    silent.on("message", () => queries++);
    silent.bind(0, "127.0.0.1");
    await once(silent, "listening");
    const env: Record<string, string | undefined> = {
      ...process.env,
      AEX_SMOKE_DNS: `127.0.0.1:${silent.address().port}`,
      XDG_CACHE_HOME: join(cwd, "dead-dns-cache"),
      XDG_CONFIG_HOME: join(cwd, "xdg"),
    };
    delete env.CI;
    delete env.AEX_NO_UPDATE_CHECK;
    await rm(join(cwd, "dead-dns-cache"), { recursive: true, force: true });
    const started = Date.now();
    const proc = Bun.spawn(["node", "--require", preload, installed, command], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const exitCode = await proc.exited;
    const elapsed = Date.now() - started;
    silent.close();
    if (exitCode !== 0 || queries === 0 || elapsed > 5000) {
      fail(
        step,
        `aex ${command}: exit ${exitCode}, ${queries} DNS queries, ${elapsed} ms`,
      );
    }
  }
  console.log(`✓ ${step}`);
}

/** Exercises conversation rendering and terminal commands in the shipped Node UI. */
async function expectChatConversation(
  args: string[],
  cwd: string,
  quitKey: string,
): Promise<void> {
  const step = `${args[0]} renders Markdown and tools, steers, reports command errors, and confirms ${quitKey === "\x03" ? "raw" : "Kitty"} Ctrl+C`;
  const separateReplies =
    /Agent\s+Let me look that up\.\s+\/tool 1\s+Completed Looking up[^\r\n]*\s+Agent\s+The tool says: result for weather\s+tomorrow/;
  const markdownTable = /┌[─┬]+┐\s+│ Area\s+│ Contents\s+│\s+├[─┼]+┤/;
  let screen = "";
  let sent = false;
  let confirmed = false;
  let phase:
    | "conversation"
    | "slow turn"
    | "steering"
    | "command note"
    | "first hint"
    | "reset"
    | "second hint"
    | "done" = "conversation";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(["node", bundle, ...args], {
    cwd,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(cwd, "xdg"),
      SMOKE_PORTAL_TOKEN: "fixture-token",
      TERM_PROGRAM: "vscode",
      PI_HYPERLINKS: "1",
    },
    terminal: {
      cols: 80,
      rows: 24,
      data(terminal, data) {
        screen += decoder.decode(data, { stream: true });
        if (
          !sent &&
          screen.includes("\x1b[>3u") &&
          screen.includes("● Ready")
        ) {
          sent = true;
          terminal.write("tool weather\x1b[13;2utomorrow\r");
        }
        const text = stripVTControlCharacters(screen);
        if (
          phase === "conversation" &&
          separateReplies.test(text) &&
          markdownTable.test(text) &&
          /│ Portal\s+│ Protocol spec\s+│/.test(text)
        ) {
          phase = "slow turn";
          terminal.write("slow\r");
        } else if (phase === "slow turn" && text.includes("tick0")) {
          phase = "steering";
          screen = "";
          terminal.write("/steer focus on tests\r");
        } else if (
          phase === "steering" &&
          text.includes("(steered: focus on tests)") &&
          text.includes("● Ready")
        ) {
          phase = "command note";
          screen = "";
          terminal.write("/tool 999\r");
        } else if (
          phase === "command note" &&
          text.includes("No such tool call.")
        ) {
          phase = "first hint";
          screen = "";
          terminal.write(quitKey);
        } else if (
          phase === "first hint" &&
          text.includes("Press Ctrl+C again to exit")
        ) {
          phase = "reset";
          screen = "";
          // Raw ETX waits for expiry. Kitty reports a held key, its release,
          // then ordinary typing that dismisses the hint and edits the draft.
          if (quitKey !== "\x03")
            terminal.write("\x1b[99;5:2u\x1b[99;5:3ukeep my draft");
        } else if (
          phase === "reset" &&
          text.includes("Enter send") &&
          (quitKey === "\x03" || text.includes("keep my draft"))
        ) {
          if (quitKey === "\x03") {
            // Two quick presses can arrive together in a single terminal read.
            phase = "done";
            confirmed = true;
            terminal.write("\x03\x03");
          } else {
            phase = "second hint";
            screen = "";
            terminal.write(quitKey);
          }
        } else if (
          phase === "second hint" &&
          text.includes("Press Ctrl+C again to exit")
        ) {
          phase = "done";
          confirmed = true;
          terminal.write(quitKey);
        }
      },
    },
  });
  const timer = setTimeout(() => proc.kill("SIGKILL"), CHAT_READY_TIMEOUT_MS);
  const code = await proc.exited;
  clearTimeout(timer);
  proc.terminal?.close();
  if (code !== 0 || !confirmed)
    fail(step, `exit ${code} during ${phase}\n${screen}`);
  console.log(`✓ ${step}`);
}

/** A token the agent refuses must end the run with the agent's own hint. */
async function expectRefusedToken(url: string, cwd: string): Promise<void> {
  const step = "run names the token variable an agent refused";
  let screen = "";
  const decoder = new TextDecoder();
  const proc = Bun.spawn(
    ["node", bundle, "run", url, "--token-env", "SMOKE_PORTAL_TOKEN"],
    {
      cwd,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: join(cwd, "xdg"),
        SMOKE_PORTAL_TOKEN: "wrong-token",
      },
      terminal: {
        cols: 80,
        rows: 24,
        data(_terminal, data) {
          screen += decoder.decode(data, { stream: true });
        },
      },
    },
  );
  const timer = setTimeout(() => proc.kill("SIGKILL"), CHAT_READY_TIMEOUT_MS);
  const code = await proc.exited;
  clearTimeout(timer);
  proc.terminal?.close();
  const text = stripVTControlCharacters(screen);
  if (
    code !== 1 ||
    !text.includes(
      "hint: The agent refused the token in SMOKE_PORTAL_TOKEN. Check that it is current and meant for this agent.",
    ) ||
    text.includes("aex login") ||
    text.includes("wrong-token")
  )
    fail(step, `exit ${code}\n${text}`);
  console.log(`✓ ${step}`);
}

const build = Bun.spawnSync(["bun", join(cliDir, "scripts", "build.ts")], {
  cwd: cliDir,
  stdout: "inherit",
  stderr: "inherit",
});
if (build.exitCode !== 0) fail("build", "bun scripts/build.ts failed");

const nodeVersion = Bun.spawnSync(["node", "--version"])
  .stdout.toString()
  .trim();
console.log(`smoke-testing ${bundle} under node ${nodeVersion}`);

const workDir = await mkdtemp(join(tmpdir(), "aex-smoke-node-"));
await mkdir(join(workDir, "kit", "aex"), { recursive: true });
const fixture = createFixtureAgent({
  async runTurn(ctx) {
    await fixtureRunTurn(ctx);
    const message = ctx.message();
    message.text(
      "| Area | Contents |\n| --- | --- |\n| [Portal](https://example.test) | **Protocol spec** |",
    );
    message.end();
  },
});
const server = Bun.serve({ port: 0, fetch: fixture.fetch });
try {
  const adapterSmoke = join(workDir, "runtime-adapters.mjs");
  const adapterBuild = await Bun.build({
    entrypoints: [join(cliDir, "scripts/pic-node-smoke.ts")],
    target: "node",
    format: "esm",
    outdir: workDir,
    naming: "runtime-adapters.mjs",
  });
  if (!adapterBuild.success)
    throw new Error("Runtime Node fixture failed to build");
  const adapterProcess = Bun.spawnSync(["node", adapterSmoke], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  expectRun(
    "runtime adapters under Node",
    {
      exitCode: adapterProcess.exitCode ?? 1,
      output: `${adapterProcess.stdout.toString()}${adapterProcess.stderr.toString()}`,
    },
    { exitCode: 0, includes: "runtime Node adapters passed" },
  );
  // Register a trusted path without executing it until its profile is selected.
  const moduleFile = join(workDir, "custom.mjs");
  await writeFile(
    moduleFile,
    'throw new Error("custom PIC entered at launch");',
  );
  const separate = join(workDir, "custom-home");
  await mkdir(separate);
  expectRun(
    "register custom PIC",
    runNode(["pic", "add", "coded", "--module", moduleFile], separate),
    { exitCode: 0, includes: "coded" },
  );
  assert.partialDeepStrictEqual(jsonReport(separate, ["pic", "list"]), {
    profiles: [
      { name: "agency" },
      { name: "coded", kind: "custom", transport: "module" },
    ],
  });
  const dir = join(separate, "fixture");
  await mkdir(dir);
  await writeFile(join(dir, "agent.js"), "");
  await writeFile(
    join(dir, "agent.json"),
    JSON.stringify({
      manifestVersion: 1,
      name: "fixture",
      version: "1.0.0",
      entrypoint: "node agent.js",
    }),
  );
  expectRun(
    "load a trusted PIC module under Node",
    runNode(["run", dir, "--pic", "coded", "--yes"], separate),
    { exitCode: 1, includes: "custom PIC entered at launch" },
  );
  const version = runNode(["--version"], workDir);
  expectRun("--version", version, {
    exitCode: 0,
    includes: "0.",
  });
  assert.partialDeepStrictEqual(jsonReport(workDir, ["--version"]), {
    version: version.output.trim().split(" ")[0],
  });
  assert.partialDeepStrictEqual(
    jsonReport(workDir, ["pic", "list", "--help"]),
    { usage: "aex pic list [options]" },
  );
  assert.partialDeepStrictEqual(jsonReport(workDir, ["completion", "bash"]), {
    shell: "bash",
  });
  assert.deepEqual(
    jsonReport(workDir, ["sessions"]),
    jsonReport(workDir, ["sessions", "ls"]),
  );
  assert.partialDeepStrictEqual(
    jsonReport(workDir, ["scenes", "install", "--dry-run"]),
    { browser: "chromium" },
  );
  // The build has no skill when vendor/protocols is missing (a copy of this
  // repository in another one may not have it).
  if (existsSync(join(cliDir, "dist/skills/build-agent/SKILL.md"))) {
    // dist/aex.mjs is not in a kit, so the skill is the npm copy even when
    // AEX_HOME names a folder (here one with a kit's layout).
    const skills = runNode(
      ["skills", "install", "--dry-run", "--json"],
      workDir,
      {
        AEX_HOME: join(workDir, "kit"),
        HOME: workDir,
      },
    );
    if (skills.exitCode !== 0)
      fail("skills install --dry-run --json", skills.output);
    const report: { kind?: string; source?: string } = JSON.parse(
      skills.output,
    );
    assert.equal(report.kind, "npm");
    assert.match(report.source ?? "", /dist[\\/]skills[\\/]build-agent$/);
    console.log("✓ skills install --dry-run --json");
  } else {
    console.log("- skills install: skipped, the build has no skill");
  }
  expectRun(
    "matching scene browser installer",
    runNode(["scenes", "install", "--dry-run"], workDir),
    {
      exitCode: 0,
      includes: "chromium",
    },
  );
  expectRun("local PIC help", runNode(["run", "--help"], workDir), {
    exitCode: 0,
    includes: "--pic",
  });
  expectRun("provider registry", runNode(["providers", "list"], workDir), {
    exitCode: 0,
    includes: "Vercel AI Gateway",
  });
  expectRun(
    "provider add",
    runNode(["providers", "add", "openrouter", "--name", "personal"], workDir),
    { exitCode: 0, includes: "Added personal" },
  );
  expectRun(
    "credential environment reference",
    runNode(
      [
        "credentials",
        "configure",
        "personal",
        "--env",
        "AEX_SMOKE_PROVIDER_KEY",
      ],
      workDir,
    ),
    { exitCode: 0, includes: "reference saved" },
  );
  expectRun(
    "profile binding",
    runNode(
      [
        "providers",
        "use",
        "personal",
        "--for",
        "models",
        "--profile",
        "personal",
        "--model",
        "test/model",
      ],
      workDir,
    ),
    { exitCode: 0, includes: "" },
  );
  expectRun(
    "default PIC is Agency",
    runNode(["config", "get", "pic"], workDir),
    { exitCode: 0, includes: "agency" },
  );
  expectRun(
    "select local PIC",
    runNode(["config", "set", "pic", "personal"], workDir),
    { exitCode: 0, includes: "pic = personal" },
  );
  expectRun("local setup", runNode(["setup", "--help"], workDir), {
    exitCode: 0,
    includes: "model and context providers",
  });
  await checkPicServer(workDir);
  expectRun("PIC serve", runNode(["pic", "serve", "--help"], workDir), {
    exitCode: 0,
    includes: "--port",
  });
  expectRun("PIC list", runNode(["pic", "list"], workDir), {
    exitCode: 0,
    includes:
      "profile personal (default)\n  Provider     personal\n  Model        test/model\n  Memory       local-files\n  Maintenance  disabled",
  });
  assert.deepEqual(jsonReport(workDir, ["config", "get", "pic"]), {
    key: "pic",
    value: "personal",
  });
  assert.deepEqual(jsonReport(workDir, ["config", "get", "image"]), {
    key: "image",
    value: null,
  });
  assert.deepEqual(jsonReport(workDir, ["config", "pic-default"]), {
    defaultProfile: "personal",
  });
  assert.deepEqual(jsonReport(workDir, ["credentials", "list"]), {
    credentials: [
      {
        provider: "personal",
        kind: "environment",
        reference: "AEX_SMOKE_PROVIDER_KEY",
        present: true,
      },
      { provider: "local-files", kind: null, reference: null, present: null },
    ],
  });
  const profiles = {
    defaultProfile: "personal",
    profiles: [
      { name: "agency", kind: "agency" },
      {
        name: "personal",
        kind: "local",
        model: "test/model",
        models: "personal",
        memory: "local-files",
        maintenance: null,
        aliases: {},
      },
    ],
  };
  assert.deepEqual(jsonReport(workDir, ["pic", "list"]), profiles);
  assert.partialDeepStrictEqual(jsonReport(workDir, ["providers", "list"]), {
    ...profiles,
    providers: [
      { name: "personal", adapter: "openrouter" },
      { name: "local-files", adapter: "file-memory" },
    ],
  });
  assert(!runNode(["run", "--help"], workDir).output.includes("--agency"));
  expectRun(
    "hybrid PIC selection",
    runNode(["pic", "edit", "personal", "--context", "agency"], workDir),
    {
      exitCode: 0,
      includes: "context",
    },
  );
  assert.partialDeepStrictEqual(jsonReport(workDir, ["pic", "list"]), {
    profiles: [{ name: "agency" }, { name: "personal", agency: "context" }],
  });
  expectRun(
    "use the built-in Agency profile for both roles",
    runNode(["pic", "edit", "personal", "--models", "agency"], workDir),
    { exitCode: 1, includes: "built-in agency profile" },
  );
  expectRun(
    "restore local providers",
    runNode(["pic", "edit", "personal", "--context", "local"], workDir),
    { exitCode: 0, includes: "local context" },
  );
  assert.deepEqual(jsonReport(workDir, ["pic", "list"]), profiles);
  expectRun("PIC switch", runNode(["pic", "use", "agency"], workDir), {
    exitCode: 0,
    includes: "agency",
  });
  expectRun("PIC restore", runNode(["pic", "use", "personal"], workDir), {
    exitCode: 0,
    includes: "personal",
  });
  expectRun(
    "script needs explicit model",
    runNode(
      [
        "providers",
        "use",
        "personal",
        "--for",
        "maintenance",
        "--profile",
        "personal",
      ],
      workDir,
    ),
    { exitCode: 1, includes: "--model" },
  );
  expectRun(
    "profile config alias",
    runNode(["config", "pic-default"], workDir),
    { exitCode: 0, includes: "personal" },
  );
  expectRun(
    "unknown PIC",
    runNode(["config", "set", "pic", "missing"], workDir),
    { exitCode: 1, includes: "PIC profile not found" },
  );
  expectRun(
    "Agency overrides local PIC for one run",
    runNode(["run", "--pic", "agency"], workDir),
    { exitCode: 1, includes: "bring your own providers" },
  );
  expectRun(
    "saved PIC after one-off override",
    runNode(["config", "--json"], workDir),
    { exitCode: 0, includes: '"pic": "personal"' },
  );
  expectRun("restore Agency", runNode(["config", "unset", "pic"], workDir), {
    exitCode: 0,
    includes: "pic = agency",
  });
  expectRun("Agency listed", runNode(["providers", "list"], workDir), {
    exitCode: 0,
    includes: "profile agency (default)",
  });
  expectRun(
    "Exa provider",
    runNode(["providers", "add", "exa", "--name", "search"], workDir),
    { exitCode: 0, includes: "Added search" },
  );
  expectRun(
    "Exa credential",
    runNode(
      ["credentials", "configure", "search", "--env", "EXA_API_KEY"],
      workDir,
    ),
    { exitCode: 0, includes: "reference saved" },
  );
  expectRun(
    "Exa profile binding",
    runNode(
      ["providers", "use", "search", "--for", "tools", "--profile", "personal"],
      workDir,
    ),
    { exitCode: 0, includes: "" },
  );
  expectRun(
    "Base wallet provider",
    runNode(["providers", "add", "x402-base", "--name", "base"], workDir),
    { exitCode: 0, includes: "Added base" },
  );
  expectRun(
    "Base wallet key reference",
    runNode(
      ["credentials", "configure", "base", "--env", "BASE_PRIVATE_KEY"],
      workDir,
    ),
    { exitCode: 0, includes: "reference saved" },
  );
  expectRun(
    "Solana wallet provider",
    runNode(["providers", "add", "x402-solana", "--name", "solana"], workDir),
    { exitCode: 0, includes: "Added solana" },
  );
  expectRun(
    "Solana wallet key reference",
    runNode(
      ["credentials", "configure", "solana", "--env", "SOLANA_PRIVATE_KEY"],
      workDir,
    ),
    { exitCode: 0, includes: "reference saved" },
  );
  expectRun(
    "Base payment binding",
    runNode(
      [
        "providers",
        "use",
        "base",
        "--for",
        "payments",
        "--profile",
        "personal",
      ],
      workDir,
    ),
    { exitCode: 0, includes: "" },
  );
  expectRun(
    "Solana payment binding",
    runNode(
      [
        "providers",
        "use",
        "solana",
        "--for",
        "payments",
        "--profile",
        "personal",
      ],
      workDir,
    ),
    { exitCode: 0, includes: "" },
  );
  expectRun(
    "Maintenance model binding",
    runNode(
      [
        "providers",
        "use",
        "personal",
        "--for",
        "maintenance",
        "--model",
        "test/maintenance",
        "--profile",
        "personal",
      ],
      workDir,
    ),
    { exitCode: 0, includes: "" },
  );
  expectRun(
    "disable maintenance",
    runNode(["pic", "edit", "personal", "--no-maintenance"], workDir),
    { exitCode: 0, includes: "Disabled maintenance" },
  );
  expectRun(
    "Remote MCP provider",
    runNode(
      [
        "providers",
        "add",
        "remote-mcp",
        "--name",
        "calendar",
        "--url",
        "https://mcp.example.com/calendar",
      ],
      workDir,
    ),
    { exitCode: 0, includes: "calendar" },
  );
  expectRun(
    "Remote MCP binding",
    runNode(
      [
        "providers",
        "use",
        "calendar",
        "--for",
        "connectors",
        "--requirement",
        "calendar",
        "--profile",
        "personal",
      ],
      workDir,
    ),
    { exitCode: 0, includes: "" },
  );
  expectRun(
    "Image alias binding",
    runNode(
      [
        "providers",
        "use",
        "personal",
        "--for",
        "models",
        "--alias",
        "art",
        "--model",
        "example/image",
        "--profile",
        "personal",
      ],
      workDir,
    ),
    { exitCode: 0, includes: "" },
  );
  expectRun(
    "Payment ceiling",
    runNode(["config", "payment-limit", "personal", "0.10"], workDir),
    { exitCode: 0, includes: "" },
  );
  expectRun("credential status", runNode(["credentials", "list"], workDir), {
    exitCode: 0,
    includes: "AEX_SMOKE_PROVIDER_KEY",
  });
  expectRun(
    "noninteractive wizard refusal",
    runNode(["config", "configure"], workDir),
    { exitCode: 1, includes: "requires a terminal" },
  );
  expectRun(
    "clear asks for sign-in when there is no saved credential",
    runNode(["clear", "--platform", "http://127.0.0.1:1"], workDir),
    { exitCode: 1, includes: "clear failed: not logged in" },
  );
  expectRun("init", runNode(["init", "smoke-agent"], workDir), {
    exitCode: 0,
    includes: "smoke-agent/agent.json",
  });
  // Stands in for `bun run build`: the scaffold ships only dist/.
  await mkdir(join(workDir, "smoke-agent", "dist"));
  await writeFile(
    join(workDir, "smoke-agent", "dist", "agent.js"),
    'console.log("smoke");\n',
  );
  expectRun(
    "pack",
    runNode(["pack", "./smoke-agent", "-o", "smoke.axe"], workDir),
    { exitCode: 0, includes: "bundle written to smoke.axe" },
  );
  if (process.platform === "linux") {
    for (const [code, hint] of [
      ["EACCES", "newgrp kvm"],
      ["EPERM", "read/write access to /dev/kvm"],
      ["ENOENT", "nested virtualization"],
    ] as const) {
      const fixture = join(workDir, "kvm.mjs");
      await writeFile(
        fixture,
        `
        import fs from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        const open = fs.open;
        fs.open = async (path, ...args) => {
          if (path === "/dev/kvm") throw Object.assign(new Error(), { code: "${code}" });
          return open(path, ...args);
        };
        syncBuiltinESMExports();
      `,
      );
      expectRun(
        `KVM ${code}`,
        runNode(
          [
            "run",
            "smoke.axe",
            "--serve",
            "--new-session",
            "--api-url",
            "https://example.org/v1",
            "--model",
            "fixture",
          ],
          workDir,
          {
            NODE_OPTIONS: `--import="${fixture}"`,
          },
        ),
        { exitCode: 1, includes: hint },
      );
    }
  }
  await expectSameBytesAsBun(
    join(workDir, "smoke-agent"),
    join(workDir, "smoke.axe"),
    workDir,
  );
  assert.partialDeepStrictEqual(jsonReport(workDir, ["check", "smoke.axe"]), {
    ok: true,
    bundleName: "smoke-agent",
  });
  assert.partialDeepStrictEqual(
    jsonReport(workDir, ["check", "./smoke-agent"]),
    { ok: true, bundleName: "smoke-agent", folder: true },
  );
  assert.partialDeepStrictEqual(
    jsonReport(workDir, ["check", "absent.axe"], 1),
    { ok: false, error: "No such bundle or directory: absent.axe" },
  );
  assert.partialDeepStrictEqual(jsonReport(workDir, ["inspect", "smoke.axe"]), {
    bundle: { name: "smoke-agent" },
  });
  expectRun("check", runNode(["check", "smoke.axe"], workDir), {
    exitCode: 0,
    includes: "integrity check passed",
  });
  const folderCheck = runNode(["check", "./smoke-agent"], workDir);
  expectRun("check on a folder", folderCheck, {
    exitCode: 0,
    includes:
      "  note: on a folder this checks structure, the manifest and the size caps",
  });
  if (folderCheck.output.includes("tamper-proof"))
    fail("check on a folder", "printed the checksum note");
  expectRun(
    "check on a packed file keeps the checksum note",
    runNode(["check", "smoke.axe"], workDir),
    {
      exitCode: 0,
      includes: "not tamper-proof (bundles are unsigned)",
    },
  );
  expectRun("inspect", runNode(["inspect", "smoke.axe"], workDir), {
    exitCode: 0,
    includes: "smoke-agent@0.1.0",
  });
  expectRun(
    "chat refuses a stdin that is not a terminal",
    runNode(["chat", `http://localhost:${server.port}`], workDir),
    { exitCode: 1, includes: "needs an interactive terminal" },
  );
  await expectDeadDnsNotToHold(workDir);
  for (const ctrlC of ["\x03", "\x1b[99;5u"]) {
    await expectChatConversation(
      ["chat", `http://localhost:${server.port}`],
      workDir,
      ctrlC,
    );
  }
  // Require the named token for the card, session, event stream and commands.
  const protectedAgent = Bun.serve({
    port: 0,
    fetch(request) {
      if (request.headers.get("authorization") !== "Bearer fixture-token")
        return new Response(null, { status: 401 });
      return fixture.fetch(request);
    },
  });
  try {
    await expectChatConversation(
      [
        "run",
        `http://localhost:${protectedAgent.port}/portal.v1/`,
        "--token-env",
        "SMOKE_PORTAL_TOKEN",
      ],
      workDir,
      "\x1b[99;5u",
    );
    await expectRefusedToken(
      `http://localhost:${protectedAgent.port}/portal.v1/`,
      workDir,
    );
  } finally {
    protectedAgent.stop(true);
  }
  console.log("node smoke test passed");
} finally {
  server.stop(true);
  await rm(workDir, { recursive: true, force: true });
}
