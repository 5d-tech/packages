// The modules that connect an assembly (agent.ts) to the agrt runtime. Each
// does nothing outside a sandbox, where there is no runtime.

import {
  createCodemodeExtension,
  type ExtensionAPI,
  type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import {
  type CheckpointWrite,
  fileReferences,
  interactionTools,
  interruptedQuestionNote,
  type SenderNoteOptions,
  senderNote,
  triggerTools,
  turnSender,
} from "@portal-protocol/core/pi";
import { parseJsonText } from "@portal-protocol/core/v1";
import { agrtCheckpoint, agrtPull, agrtSync } from "../agrt-files.ts";
import { filesRootFrom } from "../files.ts";
import { type ImageRequestOptions, imageAccessFrom } from "../images.ts";
import { isRecord, readNumber } from "../json.ts";
import { approvalBlockBody, createRuntimeTools } from "../runtime-tools.ts";
import { systemOneAccessFrom } from "../systemone.ts";
import type { AxeModule } from "./agent.ts";
import { ApprovalStore, type Checkpoint } from "./approval-store.ts";
import {
  ApprovalWatcher,
  parkedCallListener,
  RUNTIME_TOOL_PREFIX,
  withDecided,
} from "./approvals.ts";
import { type DecisionAlias, decideTool } from "./decide.ts";
import { generateImageTools, imageAliasesFrom } from "./generate-image.ts";
import { type PiRuntime, refreshPiModel, type Sampling } from "./runtime.ts";
import {
  approvalOf,
  RuntimeToolLists,
  runtimeMcpExtensions,
} from "./runtime-mcp.ts";
import { brokerStreamRetry } from "./stream-retry.ts";
import { webFetchTool } from "./web-fetch.ts";

/** How the runtime's tools are set up. */
export type RuntimeToolsOptions = {
  /** How often calls that wait for the owner's approval are retried.
   * Default: `DEFAULT_APPROVAL_POLL_MS`. */
  approvalPollMs?: number;
  /** The host's STATE_ROOT. Outside a sandbox Pi uses its private agentDir. */
  env?: Record<string, string | undefined>;
  /** Commit the private marker against the host's restored revision. Return
   * a new revision only on success. Agency uses agrt files sync. */
  checkpoint?: Checkpoint;
};

/**
 * The runtime's tools as a Pi MCP server, connector tools behind tool
 * search, and the served model's id as a system prompt section
 * (`runtimeMcpExtensions`). A call that waits for the owner's approval is
 * blocked on it (Portal.md, "Blocks"), and its turn ends `blocked`; once
 * the owner decided, the block closes and the outcome comes in a new turn,
 * or in the next turn that starts first (approvals.ts). A `recheck` retries
 * the session's calls at once. Before every turn Pi reads the tool list
 * again, so a tool the host added or dropped since the last turn (a
 * capability granted, a connector attached, a feature turned on) is seen in
 * this turn. The host restores private approval state with STATE_ROOT.
 * Outside a sandbox, reuse the same private agentDir across restarts.
 */
export function runtimeTools(options: RuntimeToolsOptions = {}): AxeModule {
  const watcher = new ApprovalWatcher(options.approvalPollMs);
  const root = (options.env ?? process.env).STATE_ROOT?.trim();
  /** Hosts with no revision guarantee may poll live calls but must not
   * automatically resume approvals from a potentially stale snapshot. */
  function store(id: string, runtime: PiRuntime) {
    if (!root) return undefined;
    const checkpoint =
      options.checkpoint ??
      (runtime.info?.storage && root === process.env.STATE_ROOT?.trim()
        ? agrtCheckpoint
        : "unverified");
    return new ApprovalStore(root, id, checkpoint);
  }
  const lists = new Map<string, { lists: RuntimeToolLists; fresh: boolean }>();
  return {
    name: "runtime-tools",
    session: ({ runtime, ctx }) => {
      if (!runtime.runtimeAccess) return {};
      const tools = watcher.sessionStarted(
        ctx.sessionId,
        createRuntimeTools(runtime.runtimeAccess),
        ctx.history,
        store(ctx.sessionId, runtime),
      );
      const sessionLists = new RuntimeToolLists();
      lists.set(ctx.sessionId, { lists: sessionLists, fresh: true });
      return {
        extensions: [
          ...runtimeMcpExtensions(runtime, tools, sessionLists),
          {
            name: "approvals",
            factory: parkedCallListener(watcher, ctx.sessionId),
          },
        ],
      };
    },
    // A host that loads a session from its log: its parked calls are
    // polled again at once, before the session's next turn.
    sessionLoaded: (sessionId, history, runtime) => {
      if (!runtime.runtimeAccess) return;
      watcher.sessionStarted(
        sessionId,
        createRuntimeTools(runtime.runtimeAccess),
        history,
        store(sessionId, runtime),
      );
    },
    // A new Pi session read the list when it connected: its first turn
    // needs no second read.
    beforeTurn: async (ctx) => {
      const session = lists.get(ctx.sessionId);
      if (!session) return;
      if (session.fresh) {
        session.fresh = false;
        return;
      }
      await session.lists.refresh();
    },
    // A turn that starts before the agent's own continuation (the person's
    // next message, a reminder) gets the outcomes the retries already have.
    // A cancelled turn takes none: they stay for the next turn.
    turnPrompt: (ctx, prompt) =>
      ctx.signal.aborted
        ? prompt
        : withDecided(ctx, watcher.takeDecided(ctx.sessionId), prompt),
    sessionClosed: (sessionId) => {
      lists.delete(sessionId);
      watcher.sessionClosed(sessionId);
    },
    attach: (agent, agentDir) => watcher.attach(agent, agentDir),
    features: ["blocks"],
    blockOf: (toolName, result) => {
      // Only the runtime's own tools park on an approval that the watcher
      // retries; any other tool's output is not trusted to open a block.
      if (!toolName.startsWith(RUNTIME_TOOL_PREFIX)) return undefined;
      // The same reading as `parkedCallListener`: the tool's structured
      // result is what the log keeps as the call's output.
      const approval = approvalOf(
        parseJsonText(JSON.stringify(result.structuredContent ?? null)),
      );
      return approval
        ? {
            blockId: approval.requestState,
            kind: "approval",
            payload: approvalBlockBody(approval.requestState, approval.card),
          }
        : undefined;
    },
    onRecheck: (ctx) => watcher.recheck(ctx.sessionId),
  };
}

/** Pi retries a model stream that the broker cut off (`brokerStreamRetry`). */
export function streamRetry(): AxeModule {
  return {
    name: "stream-retry",
    session: () => ({
      extensions: [
        { name: "broker-stream-retry", factory: brokerStreamRetry() },
      ],
    }),
  };
}

/** Reads the model's facts from `rt://info` before every turn
 * (`refreshPiModel`): a host can switch the model between turns. Each model
 * request then carries the sampling the host suggests for the model
 * (`temperature`, `reasoning`), unless the request sets it already. */
export function modelFacts(): AxeModule {
  return {
    name: "model-facts",
    beforeTurn: (ctx, runtime) => refreshPiModel(runtime, ctx.signal),
    session: ({ runtime }) => ({
      extensions: [{ name: "model-sampling", factory: sampling(runtime) }],
    }),
  };
}

/** A Pi extension that puts the runtime's suggested sampling on each model
 * request, without replacing a field the request has. */
function sampling(runtime: PiRuntime): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("before_provider_request", (event) => {
      const suggested = runtime.sampling;
      const payload = event.payload;
      if (!suggested || !(payload instanceof Object) || Array.isArray(payload))
        return undefined;
      const added: Sampling = {};
      if (suggested.temperature !== undefined && !("temperature" in payload))
        added.temperature = suggested.temperature;
      if (
        suggested.reasoning !== undefined &&
        !("reasoning" in payload) &&
        !("reasoning_effort" in payload)
      )
        added.reasoning = suggested.reasoning;
      return Object.keys(added).length > 0
        ? { ...payload, ...added }
        : undefined;
    });
  };
}

/**
 * The model's ways back to the person: `ask_user` (a Portal question),
 * `decline` (ends the turn as declined), and with a files folder
 * `attach_file` (a file on the turn's result). After a turn whose question
 * was interrupted, the model is told that the next message may answer it.
 */
export function interaction(): AxeModule {
  return {
    name: "interaction",
    session: ({ slot, filesRoot }) => ({
      tools: interactionTools(slot, filesRoot),
    }),
    turnPrompt: (ctx, prompt) => {
      const note = interruptedQuestionNote(ctx.history, ctx.turnId);
      return note ? [{ type: "text", text: note }, ...prompt] : prompt;
    },
  };
}

/**
 * Turns the person did not start: the model is told who sent the prompt (a
 * trigger, or the agent itself), a scheduled turn gets instructions for
 * working unattended, and `skip_turn` ends one with nothing new as
 * `skipped`. `options.scheduled` replaces the default instructions of a
 * scheduled turn (`SCHEDULED_TURN_INSTRUCTIONS`).
 */
export function triggers(options: SenderNoteOptions = {}): AxeModule {
  return {
    name: "triggers",
    session: ({ slot }) => ({ tools: triggerTools(slot) }),
    turnPrompt: (ctx, prompt) => {
      const note = senderNote(turnSender(ctx.history, ctx.turnId), options);
      return note ? [{ type: "text", text: note }, ...prompt] : prompt;
    },
  };
}

/** What the `models()` module may use. */
export type ModelsOptions = {
  /** The process environment (`PIC_TOKENS_URL`, `PIC_AUTH_TOKEN`), for the
   * broker's SystemOne and image routes. Default: `process.env`. */
  env?: Record<string, string | undefined>;
  /** How image requests are sent; tests pass a fetcher and a pause.
   * Default: `fetch`, and a timer. */
  images?: Pick<ImageRequestOptions, "fetcher" | "pause">;
};

/**
 * The model roles beyond the loop, for the aliases that `rt://info` names as
 * available: `decide`, typed questions to the run's `systemone` aliases, and
 * `generate_image`, images from the run's `image` aliases (one tool for each
 * alias when there are several).
 */
export function models(options: ModelsOptions = {}): AxeModule {
  const access = systemOneAccessFrom(options.env ?? process.env);
  const imageAccess = imageAccessFrom(options.env ?? process.env);
  return {
    name: "models",
    session: ({ runtime, slot }) => {
      const aliases: DecisionAlias[] = Object.entries(
        runtime.info?.models ?? {},
      ).flatMap(([name, model]) =>
        model.type === "systemone" && model.available
          ? [
              {
                name,
                description: model.description,
                capabilities: model.capabilities,
              },
            ]
          : [],
      );
      aliases.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const tools = [
        ...(aliases.length > 0 ? [decideTool(access, aliases)] : []),
        ...generateImageTools(
          imageAccess,
          imageAliasesFrom(runtime.info?.models ?? {}),
          slot,
          options.images,
        ),
      ];
      return tools.length > 0 ? { tools } : {};
    },
  };
}

/** What the `files()` module uses. */
export type FilesOptions = {
  /** The process environment (`STATE_ROOT`, `FILES_ROOT`). Default:
   * `process.env`. */
  env?: Record<string, string | undefined>;
  /** The commands; tests pass fakes. Default: the `agrt files` commands. */
  pull?: () => Promise<void>;
  sync?: () => Promise<void>;
};

/**
 * The agent folders kept by the host: what other sessions saved is pulled
 * before each turn, and both folders are synced after it, before the turn
 * ends, so what it wrote is visible once it has (agency.md, "Agent
 * folders"). Nothing happens unless the folders are set and `rt://info`
 * says the host keeps them (`config.files`). A failed command is logged,
 * and the turn goes on. With a files folder, the files a message names are
 * published before it ends, and those named by path are attached to it
 * (`fileReferences`).
 */
export function files(options: FilesOptions = {}): AxeModule {
  const env = options.env ?? process.env;
  const folders = Boolean(env.STATE_ROOT?.trim() && filesRootFrom(env));
  const pull = options.pull ?? agrtPull;
  const sync = options.sync ?? agrtSync;
  const kept = (runtime: PiRuntime) =>
    folders && runtime.info?.storage !== undefined;
  return {
    name: "files",
    session: ({ slot, filesRoot, cwd }) => ({
      extensions:
        filesRoot === undefined
          ? []
          : [
              {
                name: "file-references",
                factory: fileReferences(slot, filesRoot, cwd),
              },
            ],
    }),
    beforeTurn: async (_ctx, runtime) => {
      if (kept(runtime)) await pull();
    },
    afterTurn: async (_ctx, runtime) => {
      if (!kept(runtime)) return;
      try {
        await sync();
      } catch (error) {
        console.error(
          `@5d-tech/agent-core: the agent folders were not synced: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

/** The variables whose values never reach the model or the log. */
const SECRET_VARIABLES = [
  "PIC_AUTH_TOKEN",
  "AGRT_AUTH_TOKEN",
  "PORTAL_BEARER_TOKEN",
  "AGENTRPC_BEARER_TOKEN",
];
/** A value shorter than this is too common to redact safely. */
const MIN_SECRET_CHARS = 8;
/** What a secret reads as once redacted. */
const REDACTED = "«redacted»";

/**
 * Keeps the run's tokens (`PIC_AUTH_TOKEN`, `PORTAL_BEARER_TOKEN`) out of
 * every tool result: a command that prints the environment, say. The text
 * and the structured result are both scrubbed, before the model or the log
 * sees them. Files a tool writes (such as Pi's full `bash` output) are not.
 */
export function redaction(
  options: { env?: Record<string, string | undefined> } = {},
): AxeModule {
  const env = options.env ?? process.env;
  const secrets = SECRET_VARIABLES.flatMap((name) => {
    const value = env[name]?.trim();
    return value && value.length >= MIN_SECRET_CHARS ? [value] : [];
  });
  // Inside JSON text a secret with a quote, a backslash or a control
  // character is escaped, so each is also matched in that form.
  const needles = [
    ...new Set(
      secrets.flatMap((secret) => [
        secret,
        JSON.stringify(secret).slice(1, -1),
      ]),
    ),
  ];
  const scrub = (text: string) =>
    needles.reduce(
      (current, needle) => current.split(needle).join(REDACTED),
      text,
    );
  return {
    name: "redaction",
    session: () => ({
      extensions:
        secrets.length === 0
          ? []
          : [
              {
                name: "redaction",
                factory: (pi: ExtensionAPI) => {
                  pi.on("tool_result", (event) => {
                    const details =
                      "details" in event ? event.details : undefined;
                    // The text parts as they are too: a secret that a tool
                    // already wrote as JSON is escaped twice in `JSON.stringify`.
                    const seen = [
                      ...event.content.flatMap((part) =>
                        part.type === "text" ? [part.text] : [],
                      ),
                      JSON.stringify([
                        event.content,
                        event.structuredContent ?? null,
                        details ?? null,
                      ]),
                    ].join("\n");
                    if (!needles.some((needle) => seen.includes(needle)))
                      return undefined;
                    // Each part is scrubbed on its own: the log takes the
                    // structured result, or else the details.
                    const scrubbed = (text: string | undefined) =>
                      text === undefined
                        ? undefined
                        : parseJsonText(scrub(text));
                    const result: ToolResultEventResult = {
                      content: event.content.map((part) =>
                        part.type === "text"
                          ? { ...part, text: scrub(part.text) }
                          : part,
                      ),
                    };
                    const structured = scrubbed(
                      event.structuredContent === undefined
                        ? undefined
                        : JSON.stringify(event.structuredContent),
                    );
                    if (structured !== undefined)
                      result.structuredContent = structured;
                    const cleanDetails = scrubbed(
                      details === undefined
                        ? undefined
                        : JSON.stringify(details),
                    );
                    if (cleanDetails !== undefined)
                      result.details = cleanDetails;
                    return result;
                  });
                },
              },
            ],
    }),
  };
}

/** `web_fetch`: a web page or text file over HTTP(S), as Markdown. Local
 * names and literal private, loopback, link-local and multicast addresses
 * are refused at every redirect. Host names are not resolved, so a public
 * name that points at a private address is not caught: the sandbox's
 * network rules are the boundary for that. */
export function webFetch(options: { fetcher?: typeof fetch } = {}): AxeModule {
  return {
    name: "web-fetch",
    session: () => ({ tools: [webFetchTool(options.fetcher)] }),
  };
}

/**
 * Pi's own compaction, kept in the log: when Pi compacts a session, its
 * summary is written as a Portal checkpoint at the next turn start,
 * covering the turns that ended before the first message Pi kept. A session
 * rebuilt from the log then starts from the same summary and does not
 * compact again. Only for messages this process saw end: after a rebuild,
 * the first compaction writes no checkpoint. Nor does one that summarizes
 * the start of a turn and keeps its end. It gives the server's
 * `checkpoint` hook, so an agent with its own checkpoints does not use it.
 */
export function compaction(): AxeModule {
  const pending = new Map<string, CheckpointWrite>();
  return {
    name: "compaction",
    session: ({ slot, ctx }) => {
      const sessionId = ctx.sessionId;
      // The turn each message ended in, by the message object Pi keeps, and
      // the first message of each turn.
      const turnOf = new WeakMap<object, string>();
      const firstOf = new Map<string, object>();
      return {
        extensions: [
          {
            name: "compaction-checkpoint",
            factory: (pi: ExtensionAPI) => {
              pi.on("message_end", (event) => {
                const turnId = slot.turn?.turnId;
                if (!turnId) return;
                turnOf.set(event.message, turnId);
                if (!firstOf.has(turnId)) firstOf.set(turnId, event.message);
              });
              pi.on("session_compact", (event, context) => {
                const entry = event.compactionEntry;
                const kept = context.sessionManager.getEntry(
                  entry.firstKeptEntryId,
                );
                const turnId =
                  kept?.type === "message"
                    ? turnOf.get(kept.message)
                    : undefined;
                // Pi may keep only the end of a long turn and summarize its
                // start. A checkpoint covers whole turns, so the log would
                // replay that start beside the summary: write none.
                if (
                  turnId &&
                  kept?.type === "message" &&
                  firstOf.get(turnId) === kept.message
                )
                  pending.set(sessionId, {
                    summary: entry.summary,
                    beforeTurn: turnId,
                  });
              });
            },
          },
        ],
      };
    },
    checkpoint: ({ ctx }) => {
      const write = pending.get(ctx.sessionId);
      pending.delete(ctx.sessionId);
      return write;
    },
  };
}

/** Model rounds a turn may take when the host sets no `maxSteps`. */
export const DEFAULT_MAX_STEPS = 64;

/** A turn's limits, from `rt://info` `config.budgets`. */
export type TurnBudgets = { maxSteps: number; turnTokens?: number };

/** `value` when it is a positive integer; undefined otherwise. */
function positiveInteger(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

/** The budgets `rt://info` sets, with the default round cap. */
export function budgetsOf(runtime: PiRuntime): TurnBudgets {
  const config = runtime.info?.document.config;
  const budgets =
    isRecord(config) && isRecord(config.budgets) ? config.budgets : {};
  const result: TurnBudgets = {
    maxSteps:
      positiveInteger(readNumber(budgets.maxSteps)) ?? DEFAULT_MAX_STEPS,
  };
  const tokens = positiveInteger(readNumber(budgets.turnTokens));
  if (tokens !== undefined) result.turnTokens = tokens;
  return result;
}

/**
 * The host's limits on one turn (`rt://info` `config.budgets`): `maxSteps`
 * model rounds (64 when unset) and `turnTokens` tokens over all of them.
 * They are checked after each round that called tools: a turn past one
 * gets no further round and ends with a `budget` notice. The round that
 * crossed `turnTokens` has run, so a turn can overshoot it by one round; a
 * round with no tool calls ends the turn anyway, with no notice.
 */
/** How the `codemode()` module sets up Pi's `codemode` tool. */
export type CodemodeOptions = {
  /** How `codemode` presents tools while active: `"on"` (default) or `"only"`. */
  mode?: "on" | "only";
  /** Expose Pi's `models` namespace inside scripts. Default: false. */
  models?: boolean;
  /** Token budget for inline tool declarations in `codemode`'s description. */
  inlineBudget?: number;
};

/**
 * Pi's `codemode` tool: runs JavaScript in a QuickJS sandbox that can call
 * the session's other tools (`await tools.<name>(args)`). Activated on
 * `session_start` alongside the session's other active tools.
 */
export function codemode(options: CodemodeOptions = {}): AxeModule {
  return {
    name: "codemode",
    session: () => ({
      extensions: [
        {
          name: "codemode",
          factory: (pi: ExtensionAPI) => {
            createCodemodeExtension({
              mode: options.mode ?? "on",
              models: options.models ?? false,
              inlineBudget: options.inlineBudget,
            })(pi);
            pi.on("session_start", () => {
              const active = pi.getActiveTools();
              if (!active.includes("codemode"))
                pi.setActiveTools([...active, "codemode"]);
            });
          },
        },
      ],
    }),
  };
}

export function budgets(): AxeModule {
  return {
    name: "budgets",
    session: ({ slot, runtime }) => {
      let turnId: string | undefined;
      let steps = 0;
      let tokens = 0;
      return {
        extensions: [
          {
            name: "budgets",
            factory: (pi: ExtensionAPI) => {
              pi.on("turn_end", (event, context) => {
                const turn = slot.turn;
                if (!turn) return;
                if (turn.turnId !== turnId) {
                  turnId = turn.turnId;
                  steps = 0;
                  tokens = 0;
                }
                steps += 1;
                if (event.message.role === "assistant")
                  // Counted as the turn's usage counts them (turn.ts).
                  tokens +=
                    event.message.usage.input +
                    event.message.usage.cacheRead +
                    event.message.usage.cacheWrite +
                    event.message.usage.output;
                // A round with no tool calls ends the turn anyway.
                if (event.toolResults.length === 0) return;
                const limits = budgetsOf(runtime);
                const reason =
                  limits.turnTokens !== undefined && tokens >= limits.turnTokens
                    ? `this turn has spent ${tokens} tokens over ${steps} model round(s); the per-turn budget is ${limits.turnTokens} tokens`
                    : steps >= limits.maxSteps
                      ? `the turn reached its ${limits.maxSteps}-round cap`
                      : undefined;
                if (!reason) return;
                turn.notice("budget", reason, "warning");
                slot.stopTurn();
                context.abort();
              });
            },
          },
        ],
      };
    },
  };
}
