// Runs one Portal turn on a Pi session.
//
// - In: the prompt and steers become Pi prompt/steer calls, and a cancel
//   aborts Pi. The session files that a prompt or a steer names become
//   notes, and images among them become model image input (files.ts). A
//   steer's text goes to Pi at once; its images follow when they are read,
//   as a second steer, or with the next prompt when Pi has stopped.
// - Out: Pi session events become Portal message, tool and notice events,
//   and the turn reports the tokens it spent.

import type { ImageContent } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import {
  type ContentBlock,
  htmlBlock,
  type JsonObject,
  MAX_HTML_BLOCK_BYTES,
  parseJsonText,
  type ToolCallHandle,
  TurnFailedError,
  type TurnOutputContext,
  type TurnResult,
  type Usage,
} from "@portal-protocol/core/v1";
import {
  attachmentNotes,
  type LocalFileLookup,
  type PromptImages,
  promptFileNotes,
  promptImages,
} from "./files.ts";
import { isJsonObject, jsonObjectFrom } from "./json.ts";
import { htmlFenceCards, MAX_FENCE_CARDS } from "./references.ts";
import { HTML_INPUT_TOOLS, type SceneSlot } from "./scenes.ts";

/** The block a tool's result asks for, if any (Portal.md, "Blocks"). */
export type ToolBlock = { blockId: string; kind: string; payload?: JsonObject };

/**
 * Says whether a tool's successful result means the call waits for
 * something outside the conversation (for example an owner's approval).
 * When it returns a block, the call is blocked on it in place of being
 * completed: the log gets `blocked` and the call's `blocked` status, and
 * the turn ends `blocked`. The model still reads the tool's result.
 */
export type BlockOf = (
  toolName: string,
  result: { structuredContent?: unknown; details?: unknown },
) => ToolBlock | undefined;

/**
 * Runs one Portal turn on a Pi session. `input` is what the turn asks of
 * Pi: the prompt, or the text of a scene's input. While the turn runs, the
 * session's scene tools write to it through `slot`. The log keeps only the
 * size of the `html` input of `htmlInputTools`. With `localFile`, the notes
 * for the files a prompt names give their local paths, once present.
 */
export async function runTurn(
  session: AgentSession,
  ctx: TurnOutputContext,
  prompt: readonly ContentBlock[],
  slot?: SceneSlot,
  htmlInputTools: ReadonlySet<string> = HTML_INPUT_TOOLS,
  localFile?: LocalFileLookup,
  blockOf?: BlockOf,
): Promise<TurnResult> {
  const usage = { inputTokens: 0, outputTokens: 0 };
  const steerImages = new SteerImages(session, ctx);
  const disconnect = bridgeEvents(
    session,
    ctx,
    usage,
    htmlInputTools,
    (content) => steerImages.add(content),
    slot,
    blockOf,
  );
  const abort = () => void session.abort();
  // A tool that ends the turn (decline, skip_turn) stops it after its call,
  // even when the model called other tools in the same batch: Pi would only
  // stop on its own when every call of the batch ends the turn.
  const stopOnEnd = slot
    ? session.subscribe((event: AgentSessionEvent) => {
        if (
          event.type === "tool_execution_end" &&
          !slot.outcome.stopped &&
          (slot.outcome.stopReason === "declined" ||
            slot.outcome.stopReason === "skipped")
        ) {
          slot.stopTurn();
          void session.abort();
        }
      })
    : undefined;
  ctx.signal.addEventListener("abort", abort, { once: true });
  if (slot) {
    slot.turn = ctx;
    slot.outcome = { artifacts: [] };
    slot.messageBlocks = [];
    slot.cards = new Set();
  }

  try {
    let input = await promptInput(session, ctx, prompt, localFile);
    while (input && !ctx.signal.aborted) {
      await session.prompt(input.text, {
        images: input.images,
        expandPromptTemplates: false,
      });
      // Steers that arrived after Pi's last chance to take them, and the
      // images of earlier steers that were read after Pi stopped.
      const late = await steerImages.late();
      input = await promptInput(
        session,
        ctx,
        ctx.takeSteering().flat(),
        localFile,
      );
      if (late.images.length > 0 || late.notes.length > 0)
        input = {
          text: [input?.text ?? "", ...late.notes].filter(Boolean).join("\n"),
          images: [...(input?.images ?? []), ...late.images],
        };
    }
    const last = [...session.messages]
      .reverse()
      .find((message) => message.role === "assistant");
    if (
      !ctx.signal.aborted &&
      !slot?.outcome.stopped &&
      last?.role === "assistant" &&
      last.stopReason === "error"
    ) {
      // Logged once, by the catch below.
      throw new Error(last.errorMessage ?? "the model request failed");
    }
    return { usage, ...outcomeOf(slot) };
  } catch (error) {
    // A turn stopped on purpose ends normally, with what it spent.
    if (slot?.outcome.stopped) return { usage, ...outcomeOf(slot) };
    // The reason only: never prompts, tool input or credentials.
    console.error(
      `portal-pi: turn ${ctx.turnId} failed${
        ctx.signal.aborted
          ? ` after a cancel (${String(ctx.signal.reason)})`
          : ""
      }: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    throw new TurnFailedError(
      error instanceof Error ? error.message : String(error),
      { usage, cause: error },
    );
  } finally {
    if (slot) slot.turn = undefined;
    disconnect();
    stopOnEnd?.();
    ctx.signal.removeEventListener("abort", abort);
  }
}

/** Mirrors Pi session events to Portal for the duration of one turn. */
function bridgeEvents(
  session: AgentSession,
  ctx: TurnOutputContext,
  usage: Required<Usage>,
  htmlInputTools: ReadonlySet<string>,
  onSteer: (content: readonly ContentBlock[]) => void,
  slot?: SceneSlot,
  blockOf?: BlockOf,
): () => void {
  let message: ReturnType<TurnOutputContext["message"]> | undefined;
  /** The text the open message streamed, for its `messageEnd`. */
  let text = "";
  const tools = new Map<string, ToolCallHandle>();

  return session.subscribe((event: AgentSessionEvent) => {
    // Calls a tool makes on its own (codemode) stay inside that tool.
    if ("parentToolCallId" in event && event.parentToolCallId) return;
    switch (event.type) {
      case "message_start":
        if (event.message.role === "assistant") {
          message = ctx.message();
          text = "";
        }
        return;
      case "message_update":
        if (event.assistantMessageEvent.type === "text_delta") {
          text += event.assistantMessageEvent.delta;
          message?.text(event.assistantMessageEvent.delta);
        } else if (event.assistantMessageEvent.type === "thinking_delta") {
          message?.thinking(event.assistantMessageEvent.delta);
        }
        return;
      case "message_end": {
        if (event.message.role !== "assistant") return;
        if (event.message.stopReason === "length")
          ctx.notice(
            "max_tokens",
            "the model hit its output cap: its reply was cut, and any tool call in it fails",
            "warning",
          );
        const extra = slot ? messageExtras(ctx, slot, text) : [];
        // The text exactly as it streamed, then the added blocks.
        if (extra.length === 0) message?.end();
        else
          message?.end([
            ...(text ? [{ type: "text" as const, text }] : []),
            ...extra,
          ]);
        message = undefined;
        addUsage(usage, event.message.usage);
        return;
      }
      case "turn_end": {
        // Pi takes steering after a turn's tool calls, before the next
        // request, so a steer's text and notes are given at once, with no
        // file reads; its images follow (SteerImages).
        const content = ctx.takeSteering().flat();
        const steer = steerInput(content);
        if (steer) void session.steer(steer);
        onSteer(content);
        return;
      }
      case "tool_execution_start": {
        const label = session.getToolDefinition(event.toolName)?.label;
        const tool = ctx.toolCall(
          event.toolName,
          htmlInputTools.has(event.toolName)
            ? withoutHtml(jsonObject(JSON.stringify(event.args ?? {})))
            : jsonObject(JSON.stringify(event.args ?? {})),
          label,
        );
        tool.inProgress();
        tools.set(event.toolCallId, tool);
        return;
      }
      case "tool_execution_end": {
        const tool = tools.get(event.toolCallId);
        tools.delete(event.toolCallId);
        if (!tool) return;
        const text = resultText(event.result);
        if (event.isError) {
          // A tool's own error result (an MCP result with `isError`) keeps
          // its structured result beside the text, so the log tells it
          // from a call that never got an answer.
          const structured = jsonObject(
            JSON.stringify(event.result?.structuredContent ?? {}),
          );
          tool.fail({ ...structured, text });
        } else {
          const block = blockOf?.(event.toolName, event.result ?? {});
          if (block === undefined) {
            tool.complete(
              jsonObject(
                JSON.stringify(
                  event.result?.structuredContent ??
                    event.result?.details ??
                    {},
                ),
              ),
              [{ type: "text", text }],
            );
          } else if (!blockCall(tool, block)) {
            // The block was refused: the model made a call again that waits
            // on an approval another call is blocked on already. Nothing
            // ran, so the call fails with the tool's words, and its output
            // has no `isError`, so it does not settle the first call.
            tool.fail({ text });
          }
        }
        return;
      }
      case "compaction_start":
        ctx.notice(
          "compaction",
          "Summarizing earlier conversation to free up context.",
        );
        return;
      case "compaction_end":
        addUsage(usage, event.result?.usage);
        if (event.errorMessage) {
          ctx.notice(
            "compaction",
            `Compaction failed: ${event.errorMessage}`,
            "warning",
          );
        }
        return;
    }
  });
}

/** The text blocks of Portal content. */
function textsOf(content: readonly ContentBlock[]): string[] {
  return content.flatMap((block) =>
    block.type === "text" ? [block.text] : [],
  );
}

/**
 * Splits Portal content into Pi's prompt text and images. Each file it
 * names adds a note to the text, and each image among them is model input
 * when the session's model takes images (files.ts).
 */
async function promptInput(
  session: AgentSession,
  ctx: TurnOutputContext,
  content: readonly ContentBlock[],
  localFile: LocalFileLookup | undefined,
): Promise<{ text: string; images: ImageContent[] } | undefined> {
  if (content.length === 0) return undefined;
  const fileInfo = (path: string, sha256?: string) =>
    ctx.fileInfo(path, sha256);
  const { images, notes } = await imagesFor(session, ctx, content);
  const text = [
    ...textsOf(content),
    ...(await promptFileNotes(content, localFile, fileInfo)),
    ...notes,
  ].join("\n");
  return text || images.length > 0 ? { text, images } : undefined;
}

/** The model images that content names, with a note for each one the model
 * does not get; none for a model without image input. */
async function imagesFor(
  session: AgentSession,
  ctx: TurnOutputContext,
  content: readonly ContentBlock[],
): Promise<PromptImages> {
  if (!session.model?.input.includes("image") || content.length === 0)
    return { images: [], notes: [] };
  return promptImages(
    content,
    (path, sha256) => ctx.readFile(path, sha256),
    (path, sha256) => ctx.fileInfo(path, sha256),
  );
}

/**
 * The images of the steers of one turn. A steer's text goes to Pi at once;
 * its images are read in the background and then given to Pi as a second
 * steer while Pi still runs, or, when Pi has stopped, held for the turn's
 * next prompt (`late`). A steer with no image costs no read.
 */
class SteerImages {
  readonly #session: AgentSession;
  readonly #ctx: TurnOutputContext;
  readonly #reads: Promise<void>[] = [];
  #held: PromptImages = { images: [], notes: [] };

  /** The images of the steers of one turn on `session`. */
  constructor(session: AgentSession, ctx: TurnOutputContext) {
    this.#session = session;
    this.#ctx = ctx;
  }

  /** Starts reading the images of one steer's content. */
  add(content: readonly ContentBlock[]): void {
    this.#reads.push(
      imagesFor(this.#session, this.#ctx, content)
        .then((found) => this.#deliver(found))
        .catch(() => undefined),
    );
  }

  /** Gives found images to Pi while it runs, else holds them. */
  async #deliver(found: PromptImages): Promise<void> {
    if (found.images.length === 0 && found.notes.length === 0) return;
    if (this.#session.isStreaming && !this.#ctx.signal.aborted) {
      const text =
        found.notes.join("\n") || "[The images of the message above]";
      await this.#session.steer(text, found.images);
      return;
    }
    this.#held.images.push(...found.images);
    this.#held.notes.push(...found.notes);
  }

  /** Waits for every read, then returns the held images and clears them. */
  async late(): Promise<PromptImages> {
    await Promise.all(this.#reads.splice(0));
    const held = this.#held;
    this.#held = { images: [], notes: [] };
    return held;
  }
}

/** A steer's text: its text blocks and a note for each attached file. */
function steerInput(content: readonly ContentBlock[]): string | undefined {
  const text = [...textsOf(content), ...attachmentNotes(content)].join("\n");
  return text || undefined;
}

/** A tool call's input as the log keeps it: markup given as `html`, at the
 * top level or in the objects of an array (a list of patches, say), is
 * replaced by its size, since the card or scene carries it. */
function withoutHtml(input: JsonObject): JsonObject {
  const shortened: JsonObject = {};
  for (const [key, value] of Object.entries(input))
    shortened[key] =
      key === "html" && value !== undefined
        ? `[${Buffer.byteLength(String(value) === value ? value : JSON.stringify(value), "utf8")} bytes]`
        : Array.isArray(value)
          ? value.map((item) => (isJsonObject(item) ? withoutHtml(item) : item))
          : value;
  return shortened;
}

/** The text a tool result showed the model. */
function resultText(
  result: { content?: { type: string; text?: string }[] } | undefined,
) {
  return (result?.content ?? [])
    .flatMap((block) =>
      block.type === "text" && block.text ? [block.text] : [],
    )
    .join("\n");
}

/**
 * Parses a Pi tool value (arguments, details), serialized by the caller, for
 * the event log. Anything but a JSON object reads as `{}`.
 */
function jsonObject(json: string): JsonObject {
  return jsonObjectFrom(parseJsonText(json));
}

/** Adds one Pi usage record. Cached prompt tokens count as input. */
function addUsage(
  total: Required<Usage>,
  usage:
    | { input: number; output: number; cacheRead: number; cacheWrite: number }
    | undefined,
): void {
  if (!usage) return;
  total.inputTokens += usage.input + usage.cacheRead + usage.cacheWrite;
  total.outputTokens += usage.output;
}

/** What the turn's tools set for its `turnEnd`. */
function outcomeOf(slot: SceneSlot | undefined): Omit<TurnResult, "usage"> {
  const result: Omit<TurnResult, "usage"> = {};
  if (slot?.outcome.stopReason) result.stopReason = slot.outcome.stopReason;
  if (slot && slot.outcome.artifacts.length > 0)
    result.artifacts = [...slot.outcome.artifacts];
  return result;
}

/** The blocks a message gets after its text: the files it names (queued
 * by `fileReferences`) and a card for each ```html fence (`htmlFenceCards`),
 * up to `MAX_FENCE_CARDS`. A fence card that breaks a card rule is left
 * out, with a notice, and does not count. */
function messageExtras(
  ctx: TurnOutputContext,
  slot: SceneSlot,
  text: string,
): ContentBlock[] {
  const blocks = slot.messageBlocks.splice(0);
  let cards = 0;
  for (const markup of htmlFenceCards(text)) {
    if (cards >= MAX_FENCE_CARDS) break;
    const bytes = Buffer.byteLength(markup, "utf8");
    if (bytes > MAX_HTML_BLOCK_BYTES) {
      ctx.notice(
        "html_snippet_too_large",
        `a fenced card is ${bytes} bytes; the limit is ${MAX_HTML_BLOCK_BYTES}`,
        "warning",
      );
      continue;
    }
    try {
      slot.addCard(markup);
      blocks.push(htmlBlock(markup));
      cards += 1;
    } catch (error) {
      // Shown already in this turn, or past the turn's card limit.
      ctx.notice(
        "html_card_refused",
        error instanceof Error ? error.message : String(error),
        "warning",
      );
    }
  }
  return blocks;
}

/** Blocks `tool` on `block`. False when the server refuses the block (a
 * used ID, say). */
function blockCall(tool: ToolCallHandle, block: ToolBlock): boolean {
  try {
    tool.block(block.blockId, block.kind, block.payload);
    return true;
  } catch (error) {
    console.error(
      `portal-pi: the call ${tool.toolCallId} could not be blocked: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}
