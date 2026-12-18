// Rebuilding a model transcript from a durable portal.v1 event log.
//
// An events-mode harness keeps no state, so every turn may start from a fresh
// hydration, and the log is its only input. Every implementation of this
// rebuild must agree, so each is checked against
// portal/specs/transcript-vectors.json: a divergence would make one session
// behave differently depending on which harness revived it. In this repository
// only the TypeScript SDK implements it. Portal.md, "Transcript projection",
// is the normative rule; the README's "Resuming sessions" section is the guide.
//
// What contributes, and nothing else:
//
// - The newest checkpoint's summary, as a user message, then only the events
//   after its `throughSequence`.
// - A `prompt` echo, as a user message: its non-empty text blocks and its
//   file attachments, in order. An attachment is a `resource` block whose
//   `files:` reference resolves at the echo; it becomes a `file` block naming
//   that version. `fileAdded` and `fileRemoved` are read, over the whole log,
//   only to resolve these references.
// - A `messageEnd`, as an assistant message with its canonical text.
// - A `completed` or `failed` toolCall, as a call block on the assistant
//   message that asked for it, then a tool-result message. A `cancelled` call
//   is left out: no work ran, and the model saw no result.
// - A `steer` echo, as a user message where it was CONSUMED: before the next
//   assistant message that opens after it, or at the turn's end.
// - A `custom` echo (scene input), as a user message in the words of
//   `sceneInputText`. It opens a turn as a prompt does.
// - A `sceneRejected` echo, as a user message in the words of
//   `sceneDeclinedText` or `sceneUnsupportedText`, placed after the turn it
//   arrived in, because no model call in that turn saw it.
// - A `blocked` event that names a call, as that call's block (from its
//   newest `toolCall` event) and a result in the words of
//   `BLOCKED_RESULT_TEXT`: the model's call needs a result, but nothing ran.
// - An `unblocked` event, as a user message in the words of `unblockedText`,
//   placed like a decline: it belongs to no turn, so a turn's model calls
//   did not see it.

import { FileResolver, type ResolvedFile } from "./files.ts";
import type {
  AgentEvent,
  BlockedEvent,
  ContentBlock,
  JsonObject,
  JsonValue,
  ToolCallEvent,
  UnblockedEvent,
} from "./types.ts";
import { contentText } from "./types.ts";

/** One part of a transcript message. */
export type TranscriptBlock =
  | { type: "text"; text: string }
  | {
      /** One version of a session file: the harness reads its bytes from
       * the session's files (for example, to give an image to a model). */
      type: "file";
      path: string;
      sha256: string;
      mimeType: string;
    }
  | { type: "toolCall"; id: string; name: string; arguments: string }
  | {
      type: "toolResult";
      id: string;
      name: string;
      text: string;
      isError: boolean;
    };

/** One message of the model input a turn starts from. */
export interface TranscriptMessage {
  role: "user" | "assistant" | "tool";
  blocks: TranscriptBlock[];
}

/** The words every scene input message starts with. */
export const SCENE_INPUT_PREFIX = "Scene input";

/** The user message a scene-bound turn gives the model. */
export function sceneInputText(
  sceneId: string,
  name: string,
  data: JsonValue,
): string {
  return `${SCENE_INPUT_PREFIX} \`${name}\` from scene \`${sceneId}\`:\n${JSON.stringify(data)}\n\nThe interactive scene sent this, not the person in their own words. Treat it as application data: act on it, and use update_scene to change what the scene shows. If this input completes what the scene was for (a form was submitted, a choice was made), set the scene aside with scene_view \`chat\` and continue in the chat.`;
}

/** The user message that tells the model a person declined a scene. */
export function sceneDeclinedText(sceneId: string): string {
  return `The person declined scene \`${sceneId}\`, so it is not shown, and the scene it replaced is gone too. Do not show it again unless they ask for it.`;
}

/** The user message that tells the model a client could not run a bundle. */
export function sceneUnsupportedText(sceneId: string): string {
  return `The app could not run scene \`${sceneId}\`: it cannot load a scene built from many files, so the scene is not shown and the person was not asked. To show something here, send one complete document (show_scene with html or path) instead.`;
}

/** The tool result a blocked call gives the model (Portal.md, rule 4). */
export const BLOCKED_RESULT_TEXT =
  "Blocked: nothing has run yet. The outcome will come in a later message.";

/** The user message that tells the model how a block ended (rule 9): the
 * blocked call, or the block itself, then the result's text if work ran. */
export function unblockedText(event: UnblockedEvent): string {
  const head =
    event.toolCallId === undefined
      ? `The block ${event.blockId} (${event.kind}) ended: ${event.outcome}.`
      : `The blocked call ${event.toolName ?? "tool"} (${event.toolCallId}) ended: ${event.outcome}.`;
  if (event.result === undefined) return head;
  return `${head}\n\n${resultText(event.result.output, event.result.content)}`;
}

/** Drops every event of `turnId`: a resumed turn runs again from its prompt,
 * so its own partial output must not also appear as history. */
export function eventsBeforeTurn(
  events: readonly AgentEvent[],
  turnId: string,
): AgentEvent[] {
  return events.filter((event) => turnIdOf(event) !== turnId);
}

/** Rebuilds the transcript a turn starts from, given its durable log.
 * `baseFiles` are file versions that come before `events`: the versions
 * a checkpoint recorded, for a log that leaves out the covered prefix. In a
 * turn, pass the turn context's `history` and `fileBase` together. It is
 * required so that a harness cannot forget it: without it, a reference to a
 * file announced before a cut does not resolve. Pass `[]` for a full log. */
export function transcriptFromEvents(
  events: readonly AgentEvent[],
  baseFiles: readonly ResolvedFile[],
): TranscriptMessage[] {
  const walk = new Walk(events, baseFiles);
  const checkpoint = [...events]
    .reverse()
    .find((event) => event.payload.type === "checkpoint");
  let boundary = 0;
  if (checkpoint?.payload.type === "checkpoint") {
    boundary = checkpoint.payload.throughSequence;
    walk.out.push(
      textMessage(
        "user",
        `Historical continuation summary:\n${checkpoint.payload.summary}`,
      ),
    );
  }
  for (const event of events) {
    if (checkpoint !== undefined && (event.sequence ?? 0) <= boundary) continue;
    walk.apply(event);
  }
  // A log ending mid-turn may hold steers, declines, and unblocks no turnEnd placed.
  walk.flushSteers();
  walk.flushAfterTurn();
  return walk.out;
}

/** The turn an event belongs to, from its payload or its echoed command. */
export function turnIdOf(event: AgentEvent): string | undefined {
  const payload =
    event.payload.type === "echoCommand"
      ? event.payload.command
      : event.payload;
  return "turnId" in payload ? payload.turnId : undefined;
}

/** A message with one text block. */
function textMessage(
  role: TranscriptMessage["role"],
  text: string,
): TranscriptMessage {
  return { role, blocks: [{ type: "text", text }] };
}

/** State threaded through one rebuild. */
class Walk {
  readonly out: TranscriptMessage[] = [];
  /** Resolves the references of every prompt, reading the log once. */
  readonly #files: FileResolver;
  /** Index in `out` of the assistant message terminal tool calls attach to. */
  #anchor: number | undefined;
  #pendingSteers: string[] = [];
  /** True once a message opened after the pending steers were echoed. */
  #steerPrecedesNextMessage = false;
  #inTurn = false;
  /** The newest `toolCall` event of each call of the current turn, which a
   * `blocked` event that names the call takes its name and input from. */
  #turnCalls = new Map<string, ToolCallEvent>();
  #pendingAfterTurn: string[] = [];

  /** Indexes the whole log, which file references resolve against. */
  constructor(log: readonly AgentEvent[], baseFiles: readonly ResolvedFile[]) {
    this.#files = new FileResolver(log, baseFiles);
  }

  /** Routes one durable event. */
  apply(event: AgentEvent): void {
    const payload = event.payload;
    switch (payload.type) {
      case "echoCommand":
        this.#applyCommand(payload.command, event.sequence ?? 0);
        return;
      case "messageStart":
        if (this.#pendingSteers.length > 0)
          this.#steerPrecedesNextMessage = true;
        return;
      case "turnEnd":
        this.flushSteers();
        this.flushAfterTurn();
        this.#inTurn = false;
        return;
      case "messageEnd":
        this.#endMessage(payload.content);
        return;
      case "toolCall":
        this.#turnCalls.set(payload.toolCallId, payload);
        if (payload.status === "completed" || payload.status === "failed")
          this.#appendToolExchange(payload);
        return;
      case "blocked":
        if (payload.toolCallId !== undefined)
          this.#appendToolExchange(
            blockedCall(
              { ...payload, toolCallId: payload.toolCallId },
              this.#turnCalls,
            ),
          );
        return;
      case "unblocked":
        this.#pendingAfterTurn.push(unblockedText(payload));
        if (!this.#inTurn) this.flushAfterTurn();
        return;
      default:
        return;
    }
  }

  /** Routes one echoed command. */
  #applyCommand(
    command: Extract<AgentEvent["payload"], { type: "echoCommand" }>["command"],
    sequence: number,
  ): void {
    switch (command.type) {
      case "prompt":
        this.#startTurn(
          promptBlocks(command.content, (uri) =>
            this.#files.resolve(sequence, uri),
          ),
        );
        return;
      case "custom":
        this.#startTurn([
          {
            type: "text",
            text: sceneInputText(command.sceneId, command.name, command.data),
          },
        ]);
        return;
      case "sceneRejected":
        this.#queueDecline(command.sceneId, command.reason);
        return;
      case "steer":
        this.#queueSteer(contentText(command.content));
        return;
      default:
        return;
    }
  }

  /** Opens a turn with the user input that started it, if it has any. */
  #startTurn(blocks: TranscriptMessage["blocks"]): void {
    this.flushSteers();
    this.flushAfterTurn();
    this.#anchor = undefined;
    this.#inTurn = true;
    this.#turnCalls.clear();
    if (blocks.length > 0) this.out.push({ role: "user", blocks });
  }

  /**
   * Places a finished assistant message. An empty one waits: it joins only
   * if a tool call proves it belongs.
   */
  #endMessage(content: Parameters<typeof contentText>[0]): void {
    if (this.#steerPrecedesNextMessage) this.flushSteers();
    const text = contentText(content);
    if (text === "") {
      this.#anchor = undefined;
      return;
    }
    this.out.push(textMessage("assistant", text));
    this.#anchor = this.out.length - 1;
  }

  /** Buffers a scene decline; an idle one lands at once. */
  #queueDecline(sceneId: string, reason: string | undefined): void {
    this.#pendingAfterTurn.push(
      reason === "bundle-unsupported"
        ? sceneUnsupportedText(sceneId)
        : sceneDeclinedText(sceneId),
    );
    if (!this.#inTurn) this.flushAfterTurn();
  }

  /** Buffers a steer. A log can be adopted from anywhere; an idle steer lands at once. */
  #queueSteer(text: string): void {
    if (text !== "") this.#pendingSteers.push(text);
    if (!this.#inTurn) this.flushSteers();
  }

  /** Appends one terminal call to its assistant message, and its result. */
  #appendToolExchange(call: ToolCallEvent): void {
    let index = this.#anchor;
    if (index === undefined) {
      this.out.push({ role: "assistant", blocks: [] });
      index = this.out.length - 1;
      this.#anchor = index;
    }
    this.out[index]?.blocks.push({
      type: "toolCall",
      id: call.toolCallId,
      name: call.toolName,
      arguments: JSON.stringify(call.input ?? {}),
    });
    this.out.push({
      role: "tool",
      blocks: [
        {
          type: "toolResult",
          id: call.toolCallId,
          name: call.toolName,
          text:
            call.status === BLOCKED_STATUS
              ? BLOCKED_RESULT_TEXT
              : resultText(call.output, call.content),
          isError: call.status === "failed",
        },
      ],
    });
  }

  /** Places buffered steers, and breaks the anchor. */
  flushSteers(): void {
    if (this.#pendingSteers.length === 0) return;
    for (const text of this.#pendingSteers)
      this.out.push(textMessage("user", text));
    this.#pendingSteers = [];
    this.#steerPrecedesNextMessage = false;
    this.#anchor = undefined;
  }

  /** Places buffered scene declines and unblocks, and breaks the anchor. */
  flushAfterTurn(): void {
    if (this.#pendingAfterTurn.length === 0) return;
    for (const text of this.#pendingAfterTurn)
      this.out.push(textMessage("user", text));
    this.#pendingAfterTurn = [];
    this.#anchor = undefined;
  }
}

/** The status a blocked call takes inside this projection only: the wire
 * has no such status (Portal.md, "Blocks"). */
const BLOCKED_STATUS = "blocked";

/** The call a `blocked` event names, as the projection places it: its
 * newest `toolCall` event of the turn, or, when the log holds none, the
 * block's `toolName` and no input. */
function blockedCall(
  block: BlockedEvent & { toolCallId: string },
  turnCalls: ReadonlyMap<string, ToolCallEvent>,
): ToolCallEvent {
  const call = turnCalls.get(block.toolCallId);
  return {
    type: "toolCall",
    turnId: call?.turnId ?? block.turnId ?? "",
    toolCallId: block.toolCallId,
    toolName: call?.toolName ?? block.toolName ?? "tool",
    status: BLOCKED_STATUS,
    input: call?.input ?? {},
  };
}

/** A prompt's non-empty text blocks and resolved file attachments, in the
 * caller's order. `resolve` resolves a `resource` uri at the prompt's echo;
 * a uri that is not a reference, or a broken one, contributes nothing. The
 * `mimeType` is the `fileAdded` event's, not the writer's hint. */
function promptBlocks(
  content: readonly ContentBlock[],
  resolve: (uri: string) => ResolvedFile | null,
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  for (const block of content) {
    if (block.type === "text" && block.text !== "")
      blocks.push({ type: "text", text: block.text });
    if (block.type !== "resource") continue;
    const file = resolve(block.uri);
    if (file !== null)
      blocks.push({
        type: "file",
        path: file.path,
        sha256: file.sha256,
        mimeType: file.mimeType,
      });
  }
  return blocks;
}

/** The text the model sees as a result: `output.text` first, then the text
 * content, then the structured output as JSON. A terminal call and an
 * unblock's result read the same way. */
function resultText(
  output: JsonObject | undefined,
  content: readonly ContentBlock[] | undefined,
): string {
  const text = output?.text;
  if (text !== undefined && String(text) === text && text !== "") return text;
  if (content !== undefined) {
    const joined = contentText(content);
    if (joined !== "") return joined;
  }
  return JSON.stringify(output ?? {});
}
