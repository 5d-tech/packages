// `aex init`: scaffolds the smallest working agent with its own entrypoint.
//
// The scaffold is the first thing a new author reads, so it doubles as the
// worked example of the current bundle layout: `agent.json` in the
// environment-declaration shape (axe/specs/file-format.md §5) with an
// `entrypoint` that starts one prebuilt file, a `files` allowlist that ships
// only that build output, and `src/agent.ts`, a chat agent on
// `@portal-protocol/core` and `@5d-tech/agent-core` (the shape of
// `examples/one-file/chat.ts`): each turn sends the conversation so far to the
// model and writes the answer.
//
// The scaffold names the SDK packages from npm, at the versions this aex pins
// (sdk.ts). How it builds depends on its location (`scaffoldMode`):
//   - inside a clone of the agents repository (5d-tech/agents), it is one
//     more Bun workspace, and the root `bun install` installs it;
//   - anywhere else, it builds with npm and esbuild.

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { invalidAgentNameReason } from "@axe-protocol/core/refs";
import { parseJsonObjectText } from "@portal-protocol/core/v1";
import { getConfigValue } from "./config";
import { resolveRunMode } from "./runMode";
import { sdkDependencies } from "./sdk";

export interface InitCommandOptions {
  /** Directory name to create (also used as agent name). */
  name: string;
  /** Parent directory. Defaults to cwd. */
  parentDir?: string;
}

/**
 * How the scaffold builds: as a workspace of the agents repository, with
 * Bun, or on its own, with npm and esbuild.
 */
export type ScaffoldMode = { kind: "workspace" } | { kind: "npm" };

export interface InitResult {
  path: string;
  name: string;
  mode: ScaffoldMode;
  /** The files written, relative to `path`, in the order they were written. */
  files: string[];
}

/** The scaffold's `files` allowlist: only the build output ships. */
export const SCAFFOLD_FILES = ["dist/**"] as const;

/** The command agrt runs to start the scaffolded agent. */
export const SCAFFOLD_ENTRYPOINT = "bun dist/agent.js";

/** The agent's source file, relative to the scaffold root. */
export const SCAFFOLD_SOURCE = "src/agent.ts";

/**
 * Builds the agent's source: a Portal server whose turn calls the model
 * once. It is the shape of `examples/one-file/chat.ts`; keep the two in step.
 */
function buildAgentSource(name: string): string {
  return `// ${name}: a chat agent. Each turn sends the conversation so far to the
// model and writes the answer. In a sandbox it reaches the host's model broker
// (PIC_TOKENS_URL, PIC_AUTH_TOKEN); on a laptop, OpenRouter (OPENROUTER_API_KEY).
// Build it before \`aex run\` (see README.md): agent.json starts dist/agent.js,
// which the guest runs with Bun.

import {
  contentText,
  createAgentServer,
  eventsBeforeTurn,
  parseJsonText,
  transcriptFromEvents,
} from "@portal-protocol/core/v1";
import {
  type ChatMessage,
  firstChoice,
  isRecord,
  modelAccessFrom,
  postChatCompletion,
  readNumber,
  readString,
  withModelAlias,
} from "@5d-tech/agent-core";

const SYSTEM = "You are a helpful assistant. Answer briefly.";

/** The Portal server. Each turn rebuilds the conversation from the event log. */
export const agent = createAgentServer({
  name: ${JSON.stringify(name)},
  description: "A short-spoken assistant.",
  // Rebuild the conversation from the log, not from memory.
  hydration: "events",
  runTurn: async (ctx) => {
    // Through the broker the alias "default" is the model the launch pinned;
    // OpenRouter needs a real model id for it.
    const access = modelAccessFrom(process.env, "default", {
      default: "deepseek/deepseek-v4-flash",
    });
    if (!access)
      throw new Error("no model: set PIC_TOKENS_URL and PIC_AUTH_TOKEN, or OPENROUTER_API_KEY");
    // TOKENS_MODEL, when set, wins.
    const model =
      access.model === "default" ? withModelAlias(access, "default") : access;

    const messages: ChatMessage[] = [{ role: "system", content: SYSTEM }];
    const earlier = eventsBeforeTurn(ctx.history, ctx.turnId);
    for (const turn of transcriptFromEvents(earlier, ctx.fileBase)) {
      if (turn.role === "tool") continue;
      const text = turn.blocks
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("");
      if (text) messages.push({ role: turn.role, content: text });
    }
    messages.push({ role: "user", content: contentText(ctx.prompt) });

    const body = parseJsonText(
      await postChatCompletion(
        model,
        { messages },
        { signal: ctx.signal, timeoutMs: 120_000 },
      ),
    );
    const message = ctx.message();
    message.text(readString(firstChoice(body)?.message.content) ?? "");
    message.end();

    const usage = isRecord(body) && isRecord(body.usage) ? body.usage : {};
    return {
      usage: {
        inputTokens: readNumber(usage.prompt_tokens) ?? 0,
        outputTokens: readNumber(usage.completion_tokens) ?? 0,
      },
    };
  },
});

if (import.meta.main)
  Bun.serve({
    hostname: process.env.HOST,
    port: Number(process.env.PORT ?? 8080),
    fetch: agent.fetch,
    // Above the SDK's 5-second heartbeat, so event streams stay open.
    idleTimeout: 255,
  });
`;
}

/**
 * Builds the starter `agent.json`: the required identity fields, an `about`
 * summary, the `files` allowlist, a `runtime` block that asks for one model
 * and spells out the other grant lists (all empty) so the author sees what
 * can be asked for, the `entrypoint`, and the `bun` requirement it needs.
 */
function buildManifestJson(name: string): string {
  const manifest = {
    name,
    version: "0.1.0",
    manifestVersion: 1,
    about: {
      summary: "One line about the agent, at most 140 characters.",
      description: "Instructions for the user. No max.",
    },
    files: [...SCAFFOLD_FILES],
    runtime: {
      model: { capabilities: [] },
      memory: [],
      mcp: {},
      web: [],
      userSummary: [],
    },
    entrypoint: SCAFFOLD_ENTRYPOINT,
    env: { requires: ["bun"] },
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** The esbuild an npm-mode scaffold builds with. */
export const SCAFFOLD_ESBUILD_VERSION = "0.28.2";

/**
 * The kit scaffold's build: esbuild bundles the agent into one ES module for
 * the guest's Bun. The banner gives bundled CommonJS code a `require`, which
 * an ES module does not have.
 */
export const KIT_BUILD_SCRIPT =
  `esbuild ${SCAFFOLD_SOURCE} --bundle --platform=node --format=esm --target=esnext ` +
  `--outfile=dist/agent.js ` +
  `--banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"`;

/**
 * Builds the starter `package.json`. The npm name is the agent name in lower
 * case, since npm refuses capitals. `sdk` holds the SDK dependencies.
 */
function buildPackageJson(
  name: string,
  mode: ScaffoldMode,
  sdk: Record<string, string>,
): string {
  const scripts =
    mode.kind === "workspace"
      ? {
          build: `bun build ${SCAFFOLD_SOURCE} --target bun --outfile dist/agent.js`,
          start: `bun ${SCAFFOLD_SOURCE}`,
          typecheck: "tsc --noEmit",
        }
      : { build: KIT_BUILD_SCRIPT, typecheck: "tsc --noEmit" };
  const toolchain = { "@types/bun": "^1.3.12", typescript: "^6.0.3" };
  const devDependencies =
    mode.kind === "npm"
      ? { ...toolchain, esbuild: SCAFFOLD_ESBUILD_VERSION }
      : toolchain;
  // npm 11 lists install scripts no one has reviewed on every install. esbuild's
  // postinstall only checks the binary, but approving the pinned version
  // (`npm approve-scripts`' own entry) keeps a fresh `npm install` quiet.
  const allowScripts =
    mode.kind === "npm"
      ? { allowScripts: { [`esbuild@${SCAFFOLD_ESBUILD_VERSION}`]: true } }
      : {};
  const pkg = {
    name: name.toLowerCase(),
    version: "0.1.0",
    private: true,
    type: "module",
    scripts,
    dependencies: sdk,
    devDependencies,
    ...allowScripts,
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

/** Builds a standalone `tsconfig.json`: it does not depend on where the scaffold lives. */
function buildTsconfigJson(): string {
  const tsconfig = {
    compilerOptions: {
      lib: ["ESNext"],
      target: "ESNext",
      module: "Preserve",
      moduleResolution: "bundler",
      allowImportingTsExtensions: true,
      verbatimModuleSyntax: true,
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      noUncheckedIndexedAccess: true,
      types: ["bun"],
    },
    include: ["src/**/*.ts"],
  };
  return `${JSON.stringify(tsconfig, null, 2)}\n`;
}

/** The scaffold's `.gitignore`: build output, installs and packed agent files. */
const GITIGNORE = "node_modules/\ndist/\n*.axe\n";

/**
 * Builds the scaffolded README. It names every file the scaffold writes and
 * gives the steps from a fresh scaffold to a packed agent file.
 */
function buildReadme(name: string, mode: ScaffoldMode): string {
  const files = JSON.stringify([...SCAFFOLD_FILES]);
  const run = mode.kind === "workspace" ? "bun run" : "npm run";
  const setUp =
    mode.kind === "workspace"
      ? `Run \`bun install\` at the root of the agents repository.`
      : `Needs Node 22 or later and npm.

\`\`\`bash
npm install
\`\`\`

After you upgrade \`aex\`, run \`aex sdk update\` here to move to the SDK
versions it was built with, then \`npm install\` again.`;
  return `# ${name}

A chat agent with its own entrypoint: a Portal server that sends each
conversation to the model and writes the answer.

## Files

- \`agent.json\` — the manifest. Name, version, \`manifestVersion\`,
  \`about\`, \`files\` (what \`aex pack\` ships), \`runtime\` (what the host
  provides at run time: a model, memory, MCP, web, user summary),
  \`entrypoint\` (the command that starts the agent) and \`env\` (what the
  guest image must have). \`aex pack\` reads this file first.
- \`${SCAFFOLD_SOURCE}\` — the agent: one model call per turn, with the
  conversation rebuilt from the session's event log.
- \`package.json\`, \`tsconfig.json\` — the build. \`${run} build\` writes
  \`dist/agent.js\`, the one file the agent file ships.

## Set up

${setUp}

## Build and run

\`\`\`bash
${run} build
aex run .
\`\`\`

\`entrypoint\` in \`agent.json\` is \`${SCAFFOLD_ENTRYPOINT}\`, so build before
every \`aex run\` or \`aex pack\`.

## What ships

\`files\` in \`agent.json\` is an ordered allowlist of what \`aex pack\` puts in
the agent file. The scaffold writes:

\`\`\`json
${files}
\`\`\`

Patterns apply in order, the last match wins, and a file no pattern matches
stays out. \`node_modules/\` and \`.git/\` are never read, and \`agent.json\`
always ships. Add a line for each file the agent reads at run time.

## Pack

\`\`\`bash
aex pack . -o ${name}.axe
aex check ${name}.axe            # integrity check (checksums vs lockfile)
\`\`\`

\`pack\` adds one generated file to the agent file: \`ai.lock.json\` (sha256 +
size of every file). Do not edit it by hand.
`;
}

/**
 * The commands that take a fresh scaffold to a running agent, as printed
 * after the file list. Uses the same mode split as the scaffolded README:
 * Bun inside the agents repository, npm anywhere else. `name` is the
 * directory `aex init` created, always a child of where it ran (a valid agent
 * name has no path separator, space or shell metacharacter, and is never `.`),
 * so `cd` is always needed and `name` needs no quoting. `needsLogin` adds
 * `aex login` before the run: set it only when `aex run` would refuse for
 * lack of a login (`resolveRunMode` says `unauthenticated`).
 */
export function initNextSteps(
  name: string,
  mode: ScaffoldMode,
  needsLogin = false,
): string[] {
  const run = mode.kind === "workspace" ? "bun" : "npm";
  return [
    "next:",
    `  cd ${name}`,
    `  ${run} install`,
    `  ${run} run build`,
    ...(needsLogin ? ["  aex login"] : []),
    "  aex run .",
  ];
}

/**
 * Whether `aex run` would refuse for lack of a login: the same resolution
 * `aex run` starts with. A local PIC profile as the default or a stored login
 * means no. (`--api-url` cannot apply to init, and `$TOKENS_URL` in the shell
 * is not read.) A config that cannot be read also means no: the agent is
 * already written, so `aex init` must not fail over a hint, and `aex run`
 * reports the config error itself.
 */
export async function initNeedsLogin(
  resolver: typeof resolveRunMode = resolveRunMode,
): Promise<boolean> {
  try {
    const mode = await resolver({
      defaultRuntimeProfile: (await getConfigValue("pic")) ?? undefined,
    });
    return mode.kind === "unauthenticated";
  } catch {
    return false;
  }
}

/** The lines `aex init` prints: what it created, then what to run next. */
export function formatInitOutput(
  result: InitResult,
  needsLogin = false,
): string[] {
  return [
    `created ${result.path}`,
    ...result.files.map((f) => `  ${result.name}/${f}`),
    ...initNextSteps(result.name, result.mode, needsLogin),
  ];
}

/**
 * Creates `<parentDir>/<name>` with the scaffold files. Refuses a name the
 * platform would refuse and refuses to overwrite an existing directory.
 */
export async function runInit(opts: InitCommandOptions): Promise<InitResult> {
  // Scaffolding is where a name is chosen, so it is the cheapest place to
  // reject a bad one: the same rule the manifest schema will apply at `pack`
  // and the platform will apply at publish. The name is also the directory
  // name, which is why path separators were already refused here.
  const reason = invalidAgentNameReason(opts.name);
  if (reason !== null) {
    throw new Error(`init: invalid agent name — ${reason}`);
  }

  const parent = resolve(opts.parentDir ?? process.cwd());
  const target = join(parent, opts.name);

  const existing = await stat(target).catch(() => null);
  if (existing) {
    throw new Error(`init: ${target} already exists`);
  }

  const mode = await scaffoldMode(parent);
  await mkdir(target, { recursive: false });
  const sdk = sdkDependencies(["@portal-protocol/core", "@5d-tech/agent-core"]);

  const files: [string, string][] = [
    ["README.md", buildReadme(opts.name, mode)],
    ["agent.json", buildManifestJson(opts.name)],
    ["package.json", buildPackageJson(opts.name, mode, sdk)],
    ["tsconfig.json", buildTsconfigJson()],
    [".gitignore", GITIGNORE],
    [SCAFFOLD_SOURCE, buildAgentSource(opts.name)],
  ];
  await mkdir(join(target, "src"));
  for (const [path, content] of files) {
    await writeFile(join(target, path), content);
  }

  return {
    path: target,
    name: opts.name,
    mode,
    files: files.map(([path]) => path),
  };
}

/**
 * Picks how the scaffold at `parent` builds: as a workspace inside a clone of
 * the agents repository, with npm anywhere else.
 */
async function scaffoldMode(parent: string): Promise<ScaffoldMode> {
  return (await insideAgentsRepo(parent))
    ? { kind: "workspace" }
    : { kind: "npm" };
}

/** Whether `dir` is inside a clone of the agents repository (5d-tech/agents). */
async function insideAgentsRepo(dir: string): Promise<boolean> {
  let current = resolve(dir);
  for (;;) {
    const text = await readFile(join(current, "package.json"), "utf8").catch(
      () => null,
    );
    if (text !== null && parseJsonObjectText(text)?.name === "5d-agents") {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
