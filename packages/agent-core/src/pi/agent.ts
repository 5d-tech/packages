// An axe agent on Pi as an assembly: the agent gives its name, prompt and
// runtime, and picks modules. Each module gives some of: tools and Pi
// extensions for each session, a hook before each turn, and the server hooks
// of `@portal-protocol/core/pi` (opening, scene input, own input, checkpoints).
//
// The assembly serves the agent over Portal with `createPiAgentServer` and
// builds every Pi session the same way: only what the agent ships (no
// discovery in the user's home or the working directory), Pi's settings in
// memory, the runtime's model.
//
// Order is the assembly's order. Extensions load in module order, and tools
// are the server's tools (scenes, `publish_file`) followed by each module's
// tools in module order. Hooks before a turn run in module order; one that
// fails is logged and the others still run.

import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type InlineExtension,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createPiAgentServer,
  type PiAgentServer,
  type PiAgentServerOptions,
  type PiSessionRequest,
} from "@portal-protocol/core/pi";
import type {
  AgentEvent,
  ContentBlock,
  TurnOutputContext,
} from "@portal-protocol/core/v1";
import { type ManifestCard, readManifestCard } from "../card.ts";
import type { PiRuntime } from "./runtime.ts";

/** What a module is given to set up one session. */
export type ModuleSessionRequest = PiSessionRequest & {
  /** The agent's runtime: its model, and its runtime access in a sandbox. */
  runtime: PiRuntime;
  /** The session files folder, when the agent has one. */
  filesRoot?: string;
  /** The working directory of the agent's Pi sessions. */
  cwd: string;
};

/** What a module adds to one session. */
export type ModuleSession = {
  /** Tools for the model, after the server's and the earlier modules'. */
  tools?: ToolDefinition[];
  /** Pi extensions, loaded after the earlier modules'. */
  extensions?: InlineExtension[];
};

/** The server hooks that only one module of an assembly may give. */
type SoleHooks = Pick<
  PiAgentServerOptions,
  | "opening"
  | "customInput"
  | "ownInput"
  | "sceneCalls"
  | "checkpoint"
  | "blockOf"
  | "onRecheck"
>;

/**
 * One part of an agent. Every field but `name` is optional. The hooks in
 * `SoleHooks` (`opening`, `customInput`, `ownInput`, `sceneCalls`,
 * `checkpoint`, `blockOf`, `onRecheck`) are the
 * server's own; an assembly in which two modules give the same one is
 * refused.
 */
export type AxeModule = SoleHooks & {
  /** Unique within an assembly. Names the module in logs and errors. */
  name: string;
  /** Tools and extensions for one session, when the session is created. */
  session?(
    request: ModuleSessionRequest,
  ): ModuleSession | Promise<ModuleSession>;
  /** Runs before every turn that reaches Pi, once the session exists. */
  beforeTurn?(ctx: TurnOutputContext, runtime: PiRuntime): Promise<void>;
  /** Runs after every turn that reached Pi, however it ended, in reverse
   * module order. */
  afterTurn?(ctx: TurnOutputContext, runtime: PiRuntime): Promise<void>;
  /** What the model reads as a turn's prompt, from what earlier modules
   * made of it (`turnPrompt` in `@portal-protocol/core/pi`). */
  turnPrompt?(
    ctx: TurnOutputContext,
    prompt: readonly ContentBlock[],
    runtime: PiRuntime,
  ): readonly ContentBlock[] | Promise<readonly ContentBlock[]>;
  /** Card features the module implies (`blocks`, say; Portal.md, "Card
   * features"). */
  features?: readonly string[];
  /** @deprecated Use `features`. Merged into it; the retired hint values
   * are left out of the card. */
  capabilities?: readonly string[];
  /** Tools whose `html` input the log keeps as its size only
   * (`htmlInputTools` in `@portal-protocol/core/pi`). */
  htmlInputTools?: readonly string[];
  /** Called once a host loaded a session from its log, before a turn
   * creates its Pi session: for work kept outside turns. A failure is
   * logged. */
  sessionLoaded?(
    sessionId: string,
    history: readonly AgentEvent[],
    runtime: PiRuntime,
  ): void;
  /** Called once a client closed a session: work kept outside turns
   * should stop. A failure is logged. */
  sessionClosed?(sessionId: string): void;
  /** Text the model reads just before a turn's input, from the log
   * (`inputNotes` in `@portal-protocol/core/pi`): it must depend only on the
   * events before the turn's `turnStart`. The modules' notes are joined in
   * module order. */
  inputNotes?(
    history: readonly AgentEvent[],
    turnId: string,
  ): string | undefined;
  /** Called once with the agent's server when the assembly is built: for
   * work outside a turn, such as starting a turn of its own
   * (`promptAsAgent`). `agentDir` is the private Pi folder. */
  attach?(agent: PiAgentServer, agentDir?: string): void;
};

export type AxeAgentOptions = {
  /** The card's `agent.name`. Default: the manifest's `name`. */
  name?: string;
  /** The card's `agent.description`. Default: the manifest's
   * `about.summary`. */
  description?: string;
  /**
   * The folder whose `agent.json` gives the card's defaults: `name`,
   * `displayName`, `about.summary`, `version`, `runtime` (as `requires`),
   * `repo`, `documentation` and `visuals.icon` (served at the icon route).
   * Default: `BUNDLE_ROOT`, then `WORKSPACE_ROOT`, then `cwd`. Pass `false`
   * to read no manifest.
   */
  bundleRoot?: string | false;
  /** Card facts that win over the manifest's (`card` in
   * `@portal-protocol/core/pi`). */
  card?: PiAgentServerOptions["card"];
  /** The model and the runtime access (`connectPiRuntime`). */
  runtime: PiRuntime;
  /** The token every route but the card requires: pass the host's
   * `PORTAL_BEARER_TOKEN` (agent-process.md, "Environment"). */
  bearerToken?: string;
  /** The agent's instructions, appended to Pi's own system prompt. */
  systemPrompt?: string;
  /** The prompt the model answers to open every new session, for an agent
   * that speaks first (`openingPrompt` in `@portal-protocol/core/pi`). A module
   * that gives `opening` takes precedence. */
  openingPrompt?: string;
  /** Working directory for Pi's tools, resource discovery and scene folders. */
  cwd: string;
  /** Pi's private config directory; keeps the host's ~/.pi out of the agent. */
  agentDir: string;
  /** Skill folders shipped with the agent. */
  skillPaths?: readonly string[];
  /** HTML cards and scenes. Default: true. */
  scenes?: boolean;
  /** Which of the server's tools (`show_html`, `show_scene`,
   * `update_scene`, `scene_view`, `publish_file`) the model gets. Default:
   * all of them. */
  serverTools?: readonly string[];
  /** Session files (`files` in `@portal-protocol/core/pi`). */
  files?: PiAgentServerOptions["files"];
  /** The session's files folder, for `publish_file`. */
  filesRoot?: string;
  /** Where a session file is on local disk, once present. */
  localFile?: PiAgentServerOptions["localFile"];
  /** The agent's modules, in order. */
  modules?: readonly AxeModule[];
};

const SOLE_HOOKS = [
  "opening",
  "customInput",
  "ownInput",
  "sceneCalls",
  "checkpoint",
  "blockOf",
  "onRecheck",
] as const satisfies readonly (keyof SoleHooks)[];

/** Serves the agent over Portal. Throws when two modules share a name or
 * give the same server hook. */
export function createAxeAgent(options: AxeAgentOptions): PiAgentServer {
  const modules = options.modules ?? [];
  const names = new Set<string>();
  for (const module of modules) {
    if (names.has(module.name))
      throw new Error(`two modules are named "${module.name}"`);
    names.add(module.name);
  }

  const cwd = process.env.AEX_PROJECT_DIR || options.cwd;
  const manifest = manifestCardOf(options);
  const name = options.name ?? manifest.name;
  if (name === undefined)
    throw new Error("the agent has no name: pass `name` or ship an agent.json");
  const {
    name: _name,
    description: manifestDescription,
    ...cardFacts
  } = manifest;
  const serverOptions: PiAgentServerOptions = {
    name,
    description: options.description ?? manifestDescription,
    card: mergeCard(cardFacts, options.card),
    cwd,
    model: options.runtime.model,
    scenes: options.scenes,
    files: options.files,
    filesRoot: options.filesRoot,
    localFile: options.localFile,
    bearerToken: options.bearerToken,
    openingPrompt: options.openingPrompt,
    features: modules.flatMap((module) => [
      ...(module.features ?? []),
      ...(module.capabilities ?? []),
    ]),
    htmlInputTools: modules.flatMap((module) => module.htmlInputTools ?? []),
    beforeTurn: (ctx) => beforeTurn(modules, ctx, options.runtime),
    afterTurn: (ctx) => afterTurn(modules, ctx, options.runtime),
    turnPrompt: async (ctx, prompt) => {
      let current = prompt;
      for (const module of modules)
        if (module.turnPrompt)
          current = await module.turnPrompt(ctx, current, options.runtime);
      return current;
    },
    onSessionLoaded: (sessionId, history) => {
      for (const module of modules) {
        try {
          module.sessionLoaded?.(sessionId, history, options.runtime);
        } catch (error) {
          console.error(
            `@5d-tech/agent-core: session ${sessionId}: ${module.name}: sessionLoaded failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    },
    onSessionClosed: (sessionId) => {
      for (const module of modules) {
        try {
          module.sessionClosed?.(sessionId);
        } catch (error) {
          console.error(
            `@5d-tech/agent-core: session ${sessionId}: ${module.name}: sessionClosed failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    },
    createSession: (request) =>
      createSession({ ...options, cwd }, modules, request),
  };
  if (modules.some((module) => module.inputNotes))
    serverOptions.inputNotes = (history, turnId) => {
      const notes = modules.flatMap((module) => {
        const note = module.inputNotes?.(history, turnId);
        return note ? [note] : [];
      });
      return notes.length > 0 ? notes.join("\n\n") : undefined;
    };
  for (const hook of SOLE_HOOKS) {
    const givers = modules.filter((module) => module[hook] !== undefined);
    if (givers.length > 1)
      throw new Error(
        `only one module may give ${hook}; ${givers.map((m) => m.name).join(" and ")} both do`,
      );
    const giver = givers[0];
    if (giver) Object.assign(serverOptions, { [hook]: giver[hook] });
  }
  const agent = createPiAgentServer(serverOptions);
  for (const module of modules) module.attach?.(agent, options.agentDir);
  return agent;
}

/** The manifest's card facts with the author's on top; `links` merge key
 * by key, so an author can change one link and keep the others. Icon bytes
 * from the author replace the manifest's icon: the manifest's `links.icon`
 * is dropped, because the server points the card at a `links.icon` before
 * its own icon route. An author's own `links.icon` still wins. */
function mergeCard(
  manifest: Omit<ManifestCard, "name" | "description">,
  author: PiAgentServerOptions["card"],
): PiAgentServerOptions["card"] {
  const { links: manifestLinks, ...manifestFacts } = manifest;
  const { links: authorLinks, ...authorFacts } = author ?? {};
  const card: NonNullable<PiAgentServerOptions["card"]> = {
    ...manifestFacts,
    ...authorFacts,
  };
  const { icon: inheritedIcon, ...otherLinks } = manifestLinks ?? {};
  const inherited =
    authorFacts.icon !== undefined || inheritedIcon === undefined
      ? otherLinks
      : { ...otherLinks, icon: inheritedIcon };
  const links = { ...inherited, ...authorLinks };
  if (Object.keys(links).length > 0) card.links = links;
  return card;
}

/** The card facts of the agent's `agent.json` (`AxeAgentOptions.bundleRoot`). */
function manifestCardOf(options: AxeAgentOptions): ManifestCard {
  if (options.bundleRoot === false) return {};
  const root =
    options.bundleRoot ??
    (process.env.BUNDLE_ROOT || process.env.WORKSPACE_ROOT || options.cwd);
  return readManifestCard(root);
}

/** Runs each module's hook in order. A failure is logged and the next runs. */
async function beforeTurn(
  modules: readonly AxeModule[],
  ctx: TurnOutputContext,
  runtime: PiRuntime,
): Promise<void> {
  for (const module of modules) {
    if (!module.beforeTurn) continue;
    try {
      await module.beforeTurn(ctx, runtime);
    } catch (error) {
      console.error(
        `@5d-tech/agent-core: turn ${ctx.turnId}: ${module.name}: beforeTurn failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** Runs each module's `afterTurn` in reverse order. A failure is logged and
 * the next runs. */
async function afterTurn(
  modules: readonly AxeModule[],
  ctx: TurnOutputContext,
  runtime: PiRuntime,
): Promise<void> {
  for (const module of [...modules].reverse()) {
    if (!module.afterTurn) continue;
    try {
      await module.afterTurn(ctx, runtime);
    } catch (error) {
      console.error(
        `@5d-tech/agent-core: turn ${ctx.turnId}: ${module.name}: afterTurn failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** Creates the Pi session for one Portal session, with every module's
 * tools and extensions. */
async function createSession(
  options: AxeAgentOptions,
  modules: readonly AxeModule[],
  request: PiSessionRequest,
): Promise<AgentSession> {
  const { runtime, cwd, agentDir } = options;
  const kept = options.serverTools && new Set(options.serverTools);
  const tools = request.tools.filter((tool) => !kept || kept.has(tool.name));
  const extensions: InlineExtension[] = [];
  const moduleRequest: ModuleSessionRequest = { ...request, runtime, cwd };
  if (options.filesRoot !== undefined)
    moduleRequest.filesRoot = options.filesRoot;
  for (const module of modules) {
    const parts = await module.session?.(moduleRequest);
    tools.push(...(parts?.tools ?? []));
    extensions.push(...(parts?.extensions ?? []));
  }
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name))
      throw new Error(`the tool ${tool.name} is given twice`);
    seen.add(tool.name);
  }

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    appendSystemPrompt:
      options.systemPrompt === undefined ? [] : [options.systemPrompt],
    // Only what the agent ships: no discovery in the user's home or the cwd.
    additionalSkillPaths: [...(options.skillPaths ?? [])],
    noSkills: true,
    noExtensions: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: extensions,
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model: runtime.model,
    // The runtime's model is not marked as a reasoning model, so Pi's
    // thinking level would not reach the request; a module that wants
    // reasoning sets it on the request itself.
    thinkingLevel: "off",
    modelRuntime: runtime.modelRuntime,
    resourceLoader,
    sessionManager: request.sessionManager,
    customTools: tools,
    // Pi's defaults, compaction included, without reading or writing files.
    settingsManager: SettingsManager.inMemory(),
  });
  // Starts the extensions; an MCP extension connects on session_start.
  await session.bindExtensions({});
  return session;
}
