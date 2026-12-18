// `aex init` scaffold: the tree it writes, `agent.json` parsed through the
// shared schema, and the main acceptance case: the scaffolded agent builds,
// answers a turn over Portal against a fake model broker, and packs.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseManifest,
  summaryLengthError,
  unpackBundle,
} from "@axe-protocol/core";
import { AgentClient } from "@portal-protocol/core/v1";
import { runtimeConfigStore, setConfigValue } from "../src/cli/config";
import { saveCredentials } from "../src/cli/credentials";
import {
  formatInitOutput,
  initNeedsLogin,
  initNextSteps,
  KIT_BUILD_SCRIPT,
  runInit,
  SCAFFOLD_ENTRYPOINT,
  SCAFFOLD_ESBUILD_VERSION,
  SCAFFOLD_FILES,
  SCAFFOLD_SOURCE,
} from "../src/cli/init";
import { runPack } from "../src/cli/pack";
import type { RunMode } from "../src/cli/runMode";
import { sdkVersion } from "../src/cli/sdk";

let workDir: string;
let originalXdg: string | undefined;
beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "aex-init-"));
  // initNeedsLogin reads the aex config; never the real one.
  originalXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(workDir, "xdg");
});

afterEach(async () => {
  if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdg;
  await rm(workDir, { recursive: true, force: true });
});

test("init outside the agents repository names npm versions and builds with npm", async () => {
  const result = await runInit({ name: "my-agent", parentDir: workDir });
  expect(result.mode).toEqual({ kind: "npm" });
  expect(result.files).toEqual([
    "README.md",
    "agent.json",
    "package.json",
    "tsconfig.json",
    ".gitignore",
    SCAFFOLD_SOURCE,
  ]);
  for (const f of result.files) {
    expect((await stat(join(result.path, f))).isFile()).toBe(true);
  }
  const pkg = JSON.parse(
    await readFile(join(result.path, "package.json"), "utf8"),
  );
  expect(pkg.dependencies).toEqual({
    "@portal-protocol/core": sdkVersion("@portal-protocol/core"),
    "@5d-tech/agent-core": sdkVersion("@5d-tech/agent-core"),
  });
  expect(pkg.scripts.build).toBe(KIT_BUILD_SCRIPT);
  expect(pkg.devDependencies.esbuild).toBeTruthy();
  const readme = await readFile(join(result.path, "README.md"), "utf8");
  expect(readme).toContain("npm install");
  expect(readme).toContain("npm run build");
  expect(readme).toContain("aex sdk update");
});

test("init inside the agents repository writes agent.json, package.json, tsconfig.json and src/agent.ts", async () => {
  const agentsRepo = join(workDir, "agents");
  await mkdir(agentsRepo);
  await writeFile(
    join(agentsRepo, "package.json"),
    JSON.stringify({ name: "5d-agents", private: true }),
  );
  await checkWorkspaceScaffold(agentsRepo);
});

async function checkWorkspaceScaffold(parentDir: string): Promise<void> {
  const result = await runInit({ name: "my-agent", parentDir });
  expect(result.mode).toEqual({ kind: "workspace" });
  expect(result.path).toBe(join(parentDir, "my-agent"));
  expect(result.files).toEqual([
    "README.md",
    "agent.json",
    "package.json",
    "tsconfig.json",
    ".gitignore",
    SCAFFOLD_SOURCE,
  ]);
  for (const f of result.files) {
    expect((await stat(join(result.path, f))).isFile()).toBe(true);
  }

  // The scaffold writes the current shape directly, with an entrypoint.
  const manifestText = await readFile(join(result.path, "agent.json"), "utf8");
  const raw = JSON.parse(manifestText);
  expect(raw.entrypoint).toBe(SCAFFOLD_ENTRYPOINT);
  expect(raw.files).toEqual([...SCAFFOLD_FILES]);
  expect(raw.env).toEqual({ requires: ["bun"] });
  expect(raw).not.toHaveProperty("meta");

  const parsed = parseManifest(manifestText);
  expect(parsed.name).toBe("my-agent");
  expect(parsed.version).toBe("0.1.0");
  expect(parsed.manifestVersion).toBe(1);
  expect(parsed.about?.summary).toBeTruthy();
  // The scaffold's own placeholder must pass the publish-time 140 cap.
  expect(summaryLengthError(parsed.about?.summary)).toBeUndefined();
  expect(parsed.entrypoint).toBe("bun dist/agent.js");
  expect(parsed.runtime?.model?.default).toMatchObject({ type: "llm" });
  expect(parsed.runtime?.web).toEqual([]);

  const pkg = JSON.parse(
    await readFile(join(result.path, "package.json"), "utf8"),
  );
  expect(pkg.name).toBe("my-agent");
  expect(pkg.scripts.build).toBe(
    "bun build src/agent.ts --target bun --outfile dist/agent.js",
  );
  expect(pkg.dependencies).toEqual({
    "@portal-protocol/core": sdkVersion("@portal-protocol/core"),
    "@5d-tech/agent-core": sdkVersion("@5d-tech/agent-core"),
  });

  const readme = await readFile(join(result.path, "README.md"), "utf8");
  expect(readme).toContain("# my-agent");
  expect(readme).toContain("agent.json");
  expect(readme).toContain(SCAFFOLD_SOURCE);
  expect(readme).toContain("bun run build");
}

test("the npm scaffold approves its pinned esbuild's install script, so npm install is quiet", async () => {
  const result = await runInit({ name: "my-agent", parentDir: workDir });
  const pkg = JSON.parse(
    await readFile(join(result.path, "package.json"), "utf8"),
  );
  expect(pkg.devDependencies.esbuild).toBe(SCAFFOLD_ESBUILD_VERSION);
  expect(pkg.allowScripts).toEqual({
    [`esbuild@${SCAFFOLD_ESBUILD_VERSION}`]: true,
  });
});

test("initNextSteps lists cd, install, build and run with npm outside the agents repository", () => {
  expect(initNextSteps("my-agent", { kind: "npm" })).toEqual([
    "next:",
    "  cd my-agent",
    "  npm install",
    "  npm run build",
    "  aex run .",
  ]);
});

test("initNextSteps uses bun inside the agents repository", () => {
  expect(initNextSteps("my-agent", { kind: "workspace" })).toEqual([
    "next:",
    "  cd my-agent",
    "  bun install",
    "  bun run build",
    "  aex run .",
  ]);
});

test("initNextSteps puts aex login before aex run when a login is needed", () => {
  expect(initNextSteps("my-agent", { kind: "npm" }, true)).toEqual([
    "next:",
    "  cd my-agent",
    "  npm install",
    "  npm run build",
    "  aex login",
    "  aex run .",
  ]);
  expect(initNextSteps("my-agent", { kind: "workspace" }, true)).toContain(
    "  aex login",
  );
});

test("initNeedsLogin is true only when aex run would refuse for lack of a login", async () => {
  const mode = (m: RunMode) => async () => m;
  expect(
    await initNeedsLogin(mode({ kind: "unauthenticated", platformUrl: "u" })),
  ).toBe(true);
  expect(
    await initNeedsLogin(mode({ kind: "platform", platformUrl: "u" })),
  ).toBe(false);
  expect(await initNeedsLogin(mode({ kind: "byo", apiUrl: "u" }))).toBe(false);
  expect(await initNeedsLogin(mode({ kind: "local", profile: "p" }))).toBe(
    false,
  );
});

test("initNeedsLogin says no, rather than failing init, when the config cannot be read", async () => {
  const broken = async (): Promise<RunMode> => {
    throw new Error("bad runtime.json");
  };
  expect(await initNeedsLogin(broken)).toBe(false);
});

/** Runs `aex init my-agent` from source with a scratch config home. */
async function initCommandLines(
  env: Record<string, string>,
): Promise<string[]> {
  // A fresh folder per run: `init` refuses to overwrite.
  const cwd = await mkdtemp(join(workDir, "run-"));
  const proc = Bun.spawn(
    ["bun", join(import.meta.dir, "..", "index.ts"), "init", "my-agent"],
    {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        TOKENS_URL: "",
        XDG_CONFIG_HOME: join(workDir, "xdg"),
        AEX_PLATFORM_URL: "http://127.0.0.1:9",
        ...env,
      },
    },
  );
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out.trimEnd().split("\n");
}

test("the init command prints the next steps after the file list", async () => {
  const lines = await initCommandLines({});
  expect(lines.slice(-6)).toEqual([
    "next:",
    "  cd my-agent",
    "  npm install",
    "  npm run build",
    "  aex login",
    "  aex run .",
  ]);
  expect(lines.at(-7)).toBe("  my-agent/src/agent.ts");
});

test("the init command omits aex login with a local PIC profile as the default", async () => {
  const store = await runtimeConfigStore();
  const config = await store.read();
  config.providers.push(
    { name: "router", adapter: "openrouter", settings: {} },
    {
      name: "files",
      adapter: "file-memory",
      settings: { directory: join(workDir, "memory") },
    },
  );
  config.profiles.push({
    name: "personal",
    models: "router",
    memory: "files",
    model: "test/model",
    aliases: {},
  });
  await store.write(config);
  await setConfigValue("pic", "personal");
  const lines = await initCommandLines({});
  expect(lines.at(-1)).toBe("  aex run .");
  expect(lines).not.toContain("  aex login");
});

test("a TOKENS_URL in the shell is not a model choice: init still lists aex login", async () => {
  // aex run reads a direct endpoint only from --api-url.
  const lines = await initCommandLines({
    TOKENS_URL: "http://127.0.0.1:9/v1",
  });
  expect(lines.slice(-2)).toEqual(["  aex login", "  aex run ."]);
});

test("the init command omits aex login with a stored login", async () => {
  const platformUrl = "http://127.0.0.1:9";
  await saveCredentials(platformUrl, {
    kind: "oauth2",
    refreshToken: "fake-refresh",
  });
  const lines = await initCommandLines({});
  expect(lines).not.toContain("  aex login");
  expect(lines.at(-1)).toBe("  aex run .");
});

test("init output lists the files, then the next steps", async () => {
  const result = await runInit({ name: "my-agent", parentDir: workDir });
  const lines = formatInitOutput(result);
  expect(lines[0]).toBe(`created ${result.path}`);
  expect(lines.slice(1, 1 + result.files.length)).toEqual(
    result.files.map((f) => `  my-agent/${f}`),
  );
  expect(lines.slice(1 + result.files.length)).toEqual(
    initNextSteps("my-agent", { kind: "npm" }),
  );
});

test("init refuses to overwrite existing directory", async () => {
  await runInit({ name: "dup", parentDir: workDir });
  await expect(runInit({ name: "dup", parentDir: workDir })).rejects.toThrow(
    /already exists/,
  );
});

test("init rejects a name the platform would refuse", async () => {
  // The scaffold is the first place a name is chosen, so it applies the same
  // rule the manifest schema and the publish path apply later. A separator is
  // still refused (it would also break the directory name); so is anything
  // else that could not be packed as <name>.axe.
  for (const name of ["bad/name", "bad name", ".hidden", "über"]) {
    await expect(runInit({ name, parentDir: workDir })).rejects.toThrow(
      /invalid agent name/,
    );
  }
});

test("the scaffolded agent builds, answers a turn, and packs", async () => {
  // Scaffold inside this folder, so the build resolves the SDK packages that
  // the CLI's own install has, without an npm install of its own.
  const insideRepo = await mkdtemp(join(import.meta.dir, ".scaffold-"));
  const broker = Bun.serve({
    port: 0,
    fetch: () =>
      Response.json({
        choices: [
          { index: 0, message: { role: "assistant", content: "Hi there." } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 3 },
      }),
  });
  let agent: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const result = await runInit({ name: "Built", parentDir: insideRepo });
    const build = await Bun.build({
      entrypoints: [join(result.path, SCAFFOLD_SOURCE)],
      target: "bun",
      outdir: join(result.path, "dist"),
      naming: "agent.js",
    });
    expect(build.success).toBe(true);

    // Start it the way agent.json says, with a port of its own.
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    agent = Bun.spawn(["bun", "dist/agent.js"], {
      cwd: result.path,
      env: {
        ...process.env,
        PORT: String(port),
        TOKENS_URL: `http://localhost:${broker.port}/v1`,
        AGRT_AUTH_TOKEN: "test-token",
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    const client = new AgentClient({ baseUrl: `http://localhost:${port}` });
    let session: Awaited<ReturnType<AgentClient["createSession"]>> | undefined;
    for (let attempt = 0; attempt < 50 && !session; attempt++) {
      session = await client.createSession().catch(async () => {
        await Bun.sleep(100);
        return undefined;
      });
    }
    if (!session) throw new Error("the scaffolded agent did not start");
    expect((await session.promptAndWait("hello")).text).toBe("Hi there.");
    await session.close();

    const out = join(insideRepo, "built.axe");
    const packResult = await runPack({
      sourceDir: result.path,
      outputPath: out,
    });
    expect(packResult.bundleName).toBe("Built");
    expect(packResult.warnings).toEqual([]);
    const { files } = await unpackBundle(new Uint8Array(await readFile(out)));
    expect([...files.keys()].sort()).toEqual([
      "agent.json",
      "ai.lock.json",
      "dist/agent.js",
    ]);
  } finally {
    agent?.kill();
    broker.stop(true);
    await rm(insideRepo, { recursive: true, force: true });
  }
}, 30_000);
