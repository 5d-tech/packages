// Gives a Pi session the runtime's tools through Pi's MCP extension.
//
// The runtime serves stateless MCP (axe/specs/RuntimeMCP.md), and @5d-tech/agent-core's
// `RuntimeTools` is the client for it: the per-request envelope, approvals
// and the tools reserved for the harness. Pi's MCP client speaks the
// session-era protocol, so this transport answers it in place of a server:
//
// - `initialize` is answered here; the profile has no handshake.
// - `tools/list` and `tools/call` go to @5d-tech/agent-core.
// - A call that waits for the owner's approval becomes a tool result that
//   says nothing ran yet, with the approval in its `structuredContent`
//   (`approvalOf`), so the session's log keeps the call and its
//   `requestState`. The `approvals` module redeems it and continues in a
//   new turn. @5d-tech/agent-core also keeps the state, so the same call made again
//   echoes it.
// - Anything else (resources, prompts) is reported as not supported.
// - `RuntimeToolLists.refresh` tells Pi the list changed
//   (`notifications/tools/list_changed`) and waits for Pi to read it again.
//   Pi reads `tools/list` only when it connects and on that notification, and
//   the stateless runtime sends no notifications, so without it a session
//   would keep the list it had at boot: a tool the host turns on, a
//   connector attached, or a capability granted mid-chat would never appear.
//
// It also tells the model which model serves it, in a system prompt section.

import {
  createMcpExtension,
  createToolSearchExtension,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import type {
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcRequest,
  McpTransport,
  McpTransportCloseListener,
  McpTransportErrorListener,
  McpTransportMessageListener,
} from "@earendil-works/pi-mcp";
import {
  type JsonObject,
  type JsonValue,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { isRecord, readString } from "../json.ts";
import {
  createRuntimeTools,
  type RuntimeAudio,
  type RuntimeBlobResource,
  type RuntimeImage,
  type RuntimeTools,
} from "../runtime-tools.ts";
import type { PiRuntime } from "./runtime.ts";

/**
 * Pi's MCP extension, with the runtime's tools as the server `rt`, for
 * a resource loader's `extensionFactories`. Call it once per Pi session:
 * pending approvals stay in that session. Runtime tools (memory, web search)
 * are declared to the model directly. Connector tools (`mcp_3p_*`) wait
 * behind Pi's tool search, so a large connector does not fill the context.
 * The model is told which model serves it (`servedModelExtension`).
 * Without a runtime (not in a sandbox) there are no extensions.
 */
export function runtimeMcpExtensions(
  runtime: PiRuntime,
  tools?: RuntimeTools,
  lists?: RuntimeToolLists,
): InlineExtension[] {
  if (!runtime.runtimeAccess) return [];
  const url = runtime.runtimeAccess.mcpUrl;
  tools ??= createRuntimeTools(runtime.runtimeAccess);
  return [
    createToolSearchExtension(),
    createMcpExtension({
      loadConfig: () => ({
        servers: [
          {
            name: "rt",
            source: "@5d-tech/agent-core",
            scope: "extension",
            config: {
              url,
              exposure: "direct",
              toolExposure: { "mcp_3p_*": "deferred" },
              description:
                "Agency runtime: memory, web search and the user's connected services.",
            },
          },
        ],
        autoEnableCodemode: false,
        errors: [],
      }),
      createTransport: () => {
        const transport = new RuntimeToolsTransport(tools, () =>
          runtime.model.input.includes("image"),
        );
        lists?.add(transport);
        return transport;
      },
    }),
    servedModelExtension(runtime),
  ];
}

/**
 * Tells the model the id of the model that serves it (ModelBroker.md,
 * "Model aliases"). At each turn start it sets the system prompt's `model`
 * section from `runtime.modelId`, which `refreshPiModel` read for the turn.
 * Pi rebuilds the sections every turn and patches the transcript only when
 * one changed, so the text depends on the id alone: the prompt cache holds
 * until a switch. Until `rt://info` names a model there is no section.
 */
function servedModelExtension(runtime: PiRuntime): InlineExtension {
  return {
    name: "served-model",
    factory: (pi) => {
      pi.on("before_agent_start", (event) => {
        if (runtime.modelId === undefined) return;
        event.systemPromptOptions.sections.model = `You run on the model \`${runtime.modelId}\`. It can change between turns; this always names the current one.`;
      });
    },
  };
}

/** The session-era revision reported to Pi's client, which it accepts. */
const PI_PROTOCOL_VERSION = "2025-11-25";

/** What the model reads while the owner decides on a gated call. */
const APPROVAL_PENDING_TEXT =
  "This call needs the owner's approval, and nothing has run yet. Tell the user it is waiting for their approval. When the owner decides, you get the outcome in a new turn: do not call it again.";

/** The image types a model may get, and the largest image it gets. */
const MODEL_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const MODEL_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** The most images, and image bytes, one tool result passes to the model. */
const MODEL_IMAGES_PER_RESULT = 4;
const MODEL_IMAGE_BYTES_PER_RESULT = 10 * 1024 * 1024;

/** The MCP content for a tool's images: the images themselves for a model
 * with vision (of a type it reads, up to 5 MiB, at most four and 10 MiB a
 * result), then one note for all the others. */
function imageContent(
  images: readonly RuntimeImage[],
  vision: boolean,
): JsonObject[] {
  const content: JsonObject[] = [];
  let shownBytes = 0;
  let omitted = 0;
  for (const image of images) {
    const bytes = base64Bytes(image.data);
    if (
      vision &&
      MODEL_IMAGE_TYPES.has(image.mimeType) &&
      bytes <= MODEL_IMAGE_MAX_BYTES &&
      content.length < MODEL_IMAGES_PER_RESULT &&
      shownBytes + bytes <= MODEL_IMAGE_BYTES_PER_RESULT
    ) {
      shownBytes += bytes;
      content.push({
        type: "image",
        mimeType: image.mimeType,
        data: image.data,
      });
    } else omitted += 1;
  }
  if (omitted > 0) {
    const what = omitted === 1 ? "1 image" : `${omitted} images`;
    content.push({
      type: "text",
      text: vision
        ? `[the tool returned ${what} not shown here: only PNG, JPEG, GIF or WebP up to 5 MiB each are shown, at most ${MODEL_IMAGES_PER_RESULT} and 10 MiB a result]`
        : `[the tool returned ${what}; this model does not take images]`,
    });
  }
  return content;
}

/** The decoded size of a base64 string, in bytes. */
const base64Bytes = (data: string): number => Math.floor((data.length * 3) / 4);

/** One note for each audio clip or blob file a tool returned. A Pi model
 * takes text and images only, so these never reach it as they are. The
 * type and size are the runtime's; a blob's URI stays in the runtime's own
 * framed text, never here. */
function fileNotes(
  audio: readonly RuntimeAudio[],
  blobs: readonly RuntimeBlobResource[],
): JsonObject[] {
  return [
    ...audio.map((clip) => ({
      type: "text",
      text: `[the tool returned audio (${clip.mimeType}, ${base64Bytes(clip.data)} bytes); this agent does not pass audio to the model]`,
    })),
    ...blobs.map((file) => ({
      type: "text",
      text: `[the tool returned a file (${file.mimeType}, ${base64Bytes(file.blob)} bytes); this agent does not pass files to the model]`,
    })),
  ];
}

/** A call that waits for the owner, as its tool result records it. */
export type PendingApproval = {
  status: "pending";
  /** The runtime's tool name. */
  tool: string;
  /** The call's arguments. */
  arguments: JsonObject;
  /** The first state names the approval in the Portal log. */
  requestState: string;
  /** The approval's card from the runtime, copied unchanged into the
   * block's payload (Portal.md, "Blocks"). */
  card?: JsonObject;
};

/** The tool result of a call that waits for the owner. Without a
 * `requestState` it cannot be resumed, so it is an error. */
function approvalPending(
  tool: string,
  args: JsonObject,
  requestState: string | undefined,
  card: JsonObject | undefined,
): JsonObject {
  if (requestState === undefined)
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "This call needs the owner's approval, but the runtime named no request state, so it cannot be resumed. Nothing ran.",
        },
      ],
    };
  const approval: JsonObject = {
    status: "pending",
    tool,
    arguments: args,
    requestState,
  };
  if (card !== undefined) approval.card = card;
  return {
    content: [{ type: "text", text: APPROVAL_PENDING_TEXT }],
    structuredContent: { approval },
  };
}

/** The approval a logged tool output records, when it is one that waits:
 * the output of a call `RuntimeToolsTransport` answered while the owner had
 * not decided. Read as untrusted JSON. */
export function approvalOf(
  output: JsonValue | undefined,
): PendingApproval | undefined {
  const structured = isRecord(output) ? output.structuredContent : undefined;
  const approval = isRecord(structured) ? structured.approval : undefined;
  if (!isRecord(approval) || approval.status !== "pending") return undefined;
  const tool = readString(approval.tool);
  const requestState = readString(approval.requestState);
  if (tool === undefined || requestState === undefined) return undefined;
  if (!isRecord(approval.arguments)) return undefined;
  const pending: PendingApproval = {
    status: "pending",
    tool,
    arguments: approval.arguments,
    requestState,
  };
  if (isRecord(approval.card)) pending.card = approval.card;
  return pending;
}

/** How long a refresh waits for Pi to read the list again. A turn never
 * waits longer: it starts with the list Pi has. */
export const TOOL_LIST_REFRESH_TIMEOUT_MS = 5_000;

/**
 * The open runtime transports of one Pi session. `refresh` makes Pi read the
 * runtime's tool list again on each of them (the `runtimeTools` module calls
 * it before every turn).
 */
export class RuntimeToolLists {
  readonly #transports = new Set<RuntimeToolsTransport>();

  /** Keeps a transport until it closes. */
  add(transport: RuntimeToolsTransport): void {
    this.#transports.add(transport);
    transport.onClose(() => this.#transports.delete(transport));
  }

  /** Has Pi read the tool list again on every open transport; resolves when
   * Pi has it, or after `timeoutMs`. */
  async refresh(timeoutMs = TOOL_LIST_REFRESH_TIMEOUT_MS): Promise<void> {
    await Promise.all(
      [...this.#transports].map((transport) =>
        transport.refreshTools(timeoutMs),
      ),
    );
  }
}

/** Pi MCP transport backed by @5d-tech/agent-core's runtime tools client. */
export class RuntimeToolsTransport implements McpTransport {
  readonly #tools: RuntimeTools;
  readonly #messageListeners = new Set<McpTransportMessageListener>();
  readonly #closeListeners = new Set<McpTransportCloseListener>();
  readonly #inflight = new Map<JsonRpcId, AbortController>();
  /** Refreshes waiting for the next `tools/list` answer. */
  readonly #listWaiters = new Set<() => void>();
  #closed = false;

  readonly #vision: () => boolean;

  /** `vision` says whether the model takes images now: a tool's images
   * reach it only then. */
  constructor(tools: RuntimeTools, vision: () => boolean = () => false) {
    this.#tools = tools;
    this.#vision = vision;
  }

  async start(): Promise<void> {}

  async send(message: JsonRpcMessage): Promise<void> {
    if (!("method" in message)) return;
    if ("id" in message) {
      void this.#answer(message);
      return;
    }
    if (message.method === "notifications/cancelled") {
      const params = parseJsonText(JSON.stringify(message.params ?? {}));
      const id = isRecord(params) ? params.requestId : undefined;
      const requestId =
        readString(id) ?? (Number.isInteger(id) ? Number(id) : undefined);
      if (requestId !== undefined) this.#inflight.get(requestId)?.abort();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const controller of this.#inflight.values()) controller.abort();
    for (const resolve of this.#listWaiters) resolve();
    this.#listWaiters.clear();
    for (const listener of this.#closeListeners) listener();
  }

  /**
   * Tells Pi the tool list changed, and resolves once Pi asked for it again
   * and has the answer, or after `timeoutMs`. Pi registers the new list
   * before the next model request, so a tool the runtime added is there and
   * a tool it dropped is hidden.
   */
  async refreshTools(timeoutMs = TOOL_LIST_REFRESH_TIMEOUT_MS): Promise<void> {
    if (this.#closed) return;
    let resolveListed = () => {};
    const listed = new Promise<void>((resolve) => {
      resolveListed = resolve;
    });
    this.#listWaiters.add(resolveListed);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    this.#emit({
      jsonrpc: "2.0",
      method: "notifications/tools/list_changed",
    });
    try {
      await Promise.race([listed, timedOut]);
    } finally {
      clearTimeout(timer);
      this.#listWaiters.delete(resolveListed);
    }
    // Pi registers the tools in the continuation of its own request, which
    // runs after the answer was emitted.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  onMessage(listener: McpTransportMessageListener): () => void {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  onError(_listener: McpTransportErrorListener): () => void {
    // Faults come back as JSON-RPC errors on the request they belong to.
    return () => {};
  }

  onClose(listener: McpTransportCloseListener): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  async #answer(request: JsonRpcRequest): Promise<void> {
    const controller = new AbortController();
    this.#inflight.set(request.id, controller);
    // A list asked for after a refresh started answers that refresh.
    const waiters =
      request.method === "tools/list" ? [...this.#listWaiters] : [];
    for (const resolve of waiters) this.#listWaiters.delete(resolve);
    try {
      const result = await this.#result(request, controller.signal);
      this.#emit(
        result
          ? { jsonrpc: "2.0", id: request.id, result }
          : {
              jsonrpc: "2.0",
              id: request.id,
              error: {
                code: -32601,
                message: `${request.method} is not supported`,
              },
            },
      );
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      this.#emit({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32603, message },
      });
    } finally {
      this.#inflight.delete(request.id);
      for (const resolve of waiters) resolve();
    }
  }

  /** The result for one request, or undefined when it is not supported. */
  async #result(
    request: JsonRpcRequest,
    signal: AbortSignal,
  ): Promise<JsonObject | undefined> {
    switch (request.method) {
      case "initialize":
        return {
          protocolVersion: PI_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "agency-runtime", version: "mcp:1" },
        };
      case "tools/list": {
        const tools = await this.#tools.listTools(signal);
        return {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        };
      }
      case "tools/call": {
        const params = parseJsonText(JSON.stringify(request.params ?? {}));
        const name = isRecord(params) ? readString(params.name) : undefined;
        if (!isRecord(params) || name === undefined) {
          throw new Error("tools/call needs a tool name");
        }
        const args = isRecord(params.arguments) ? params.arguments : {};
        const outcome = await this.#tools.callTool(name, args, signal);
        if (outcome.awaitingApproval)
          return approvalPending(
            name,
            args,
            this.#tools.pendingApproval?.(name, args)?.approvalId ??
              outcome.requestState,
            outcome.card,
          );
        return {
          isError: outcome.isError,
          content: [
            { type: "text", text: outcome.text },
            ...imageContent(outcome.images ?? [], this.#vision()),
            ...fileNotes(outcome.audio ?? [], outcome.blobs ?? []),
          ],
        };
      }
      default:
        return undefined;
    }
  }

  #emit(message: JsonRpcMessage): void {
    if (this.#closed) return;
    for (const listener of this.#messageListeners) listener(message);
  }
}
