// Rebuilds a Pi session from the Portal log. A server with
// `hydration: "events"` treats the log as the source of truth: a Pi session in
// memory is a cache, and a session the process does not hold is rebuilt from
// the turns before the current one.

import type {
  AssistantMessage,
  ImageContent,
  Message,
  Model,
  TextContent,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  type AgentEvent,
  type ContentBlock,
  type CustomCommand,
  eventsBeforeTurn,
  OPENING_TURN_ID,
  parseJsonText,
  type ResolvedFile,
  type TranscriptMessage,
  transcriptFromEvents,
  turnIdOf,
} from "@portal-protocol/core/v1";
import { transcriptFileNote } from "./files.ts";
import { jsonObjectFrom } from "./json.ts";

/** How the log maps onto the conversation Pi sees. */
export type HistoryOptions = {
  /** What a scene's input reads as, the same as at its own turn. Default:
   * the SDK's `sceneInputText`. */
  customInput?: (input: CustomCommand) => ContentBlock[];
  /** Leaves out the opening turn: a server-run opening is not part of the
   * conversation. */
  skipOpening?: boolean;
  /** Scene input the agent handled itself; its turns are left out. */
  ownInput?: (input: CustomCommand) => boolean;
  /** Text the model read before a turn's input (`inputNotes`), by turn. */
  notes?: (turnId: string) => string | undefined;
  /** File versions that come before `history`: the turn context's
   * `fileBase`, which a cut seed fills from its checkpoint. Without it, a
   * prompt that attaches a file announced before the checkpoint loses the
   * file, so it is required; pass `[]` for a full log. */
  fileBase: readonly ResolvedFile[];
  /** Model images for the transcript's `file` blocks, by SHA-256
   * (`transcriptImages` in files.ts). A user message gets the image after
   * the file's note. */
  images?: ReadonlyMap<string, ImageContent>;
};

/** A Pi session manager holding the conversation before `turnId`. */
export function sessionFromHistory(
  sessionId: string,
  cwd: string,
  history: readonly AgentEvent[],
  turnId: string,
  model: Model<string>,
  options: HistoryOptions,
): SessionManager {
  const manager = SessionManager.inMemory(cwd, { id: sessionId });
  let events = eventsBeforeTurn(history, turnId);
  if (options.skipOpening) events = eventsBeforeTurn(events, OPENING_TURN_ID);
  if (options.ownInput) events = withoutOwnTurns(events, options.ownInput);
  const customInput = options.customInput;
  if (customInput) events = events.map((event) => asPrompt(event, customInput));
  const notes = options.notes;
  if (notes) events = events.map((event) => withNotes(event, notes));
  const transcript = transcriptFromEvents(events, options.fileBase);
  const images = options.images ?? new Map<string, ImageContent>();
  for (const message of transcript) {
    for (const piMessage of toPiMessages(message, model, images)) {
      manager.appendMessage(piMessage);
    }
  }
  return manager;
}

/** The events without the turns of scene input the agent handled itself. */
function withoutOwnTurns(
  events: readonly AgentEvent[],
  handles: (input: CustomCommand) => boolean,
): AgentEvent[] {
  const own = new Set(
    events.flatMap((event) =>
      event.payload.type === "echoCommand" &&
      event.payload.command.type === "custom" &&
      handles(event.payload.command)
        ? [event.payload.command.turnId]
        : [],
    ),
  );
  if (own.size === 0) return [...events];
  return events.filter((event) => {
    const turnId = turnIdOf(event);
    return turnId === undefined || !own.has(turnId);
  });
}

/** A scene input's echo, rewritten as the prompt it was given to Pi as. */
function asPrompt(
  event: AgentEvent,
  customInput: (input: CustomCommand) => ContentBlock[],
): AgentEvent {
  const payload = event.payload;
  if (payload.type !== "echoCommand" || payload.command.type !== "custom")
    return event;
  const command = payload.command;
  return {
    ...event,
    payload: {
      type: "echoCommand",
      command: {
        type: "prompt",
        turnId: command.turnId,
        content: customInput(command),
      },
    },
  };
}

/** A prompt's echo with the text the model read before it, as it did at
 * its own turn. */
function withNotes(
  event: AgentEvent,
  notes: (turnId: string) => string | undefined,
): AgentEvent {
  const payload = event.payload;
  if (payload.type !== "echoCommand" || payload.command.type !== "prompt")
    return event;
  const command = payload.command;
  const note = notes(command.turnId);
  if (!note) return event;
  return {
    ...event,
    payload: {
      type: "echoCommand",
      command: {
        ...command,
        content: [{ type: "text", text: note }, ...command.content],
      },
    },
  };
}

/** Converts one transcript message into the Pi messages it stands for. */
function toPiMessages(
  message: TranscriptMessage,
  model: Model<string>,
  images: ReadonlyMap<string, ImageContent>,
): Message[] {
  const timestamp = Date.now();
  switch (message.role) {
    case "user":
      return [
        {
          role: "user",
          content: message.blocks.flatMap(
            (block): (TextContent | ImageContent)[] => {
              if (block.type === "text")
                return [{ type: "text" as const, text: block.text }];
              if (block.type !== "file") return [];
              const note = {
                type: "text" as const,
                text: transcriptFileNote(
                  block.path,
                  block.sha256,
                  block.mimeType,
                ),
              };
              const image = images.get(block.sha256);
              return image === undefined ? [note] : [note, image];
            },
          ),
          timestamp,
        },
      ];
    case "assistant": {
      const content = message.blocks.flatMap(
        (block): AssistantMessage["content"] =>
          block.type === "text"
            ? [{ type: "text" as const, text: block.text }]
            : block.type === "toolCall"
              ? [
                  {
                    type: "toolCall" as const,
                    id: block.id,
                    name: block.name,
                    arguments: parseArguments(block.arguments),
                  },
                ]
              : [],
      );
      return [
        {
          role: "assistant",
          content,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
          stopReason: content.some((block) => block.type === "toolCall")
            ? "toolUse"
            : "stop",
          timestamp,
        },
      ];
    }
    case "tool":
      return message.blocks.flatMap((block): ToolResultMessage[] =>
        block.type === "toolResult"
          ? [
              {
                role: "toolResult" as const,
                toolCallId: block.id,
                toolName: block.name,
                content: [{ type: "text" as const, text: block.text }],
                isError: block.isError,
                timestamp,
              },
            ]
          : [],
      );
  }
}

/** Parses logged tool arguments; anything but a JSON object reads as `{}`. */
function parseArguments(json: string): ToolCall["arguments"] {
  return jsonObjectFrom(parseJsonText(json));
}
