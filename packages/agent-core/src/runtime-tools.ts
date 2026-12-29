// An agent's reach into the Agency runtime: the tools a session may use
// beyond the agent's own (web search, memory, and any service the user
// connected). The runtime serves them as a stateless MCP server at
// `$PIC_URL/mcp` (axe/specs/RuntimeMCP.md); this file is the small client the
// harness needs, not a general MCP library.
//
// The set of tools is dynamic. It is assembled per request from the session's
// grants, so it differs between sessions and can change within one: the user
// may attach a service the manifest never asked for. Each listing refreshes
// the header mappings and harness-only names. The brain offers a `show_tools`
// catalog and a `use_tool` call, and asks the runtime when the model asks.

import {
  type HeaderParameter,
  headerParameters,
  headerValue,
  parameterValues,
} from "@axe-protocol/core/runtime-headers";
import { runtimeResponse } from "@axe-protocol/core/runtime-response";
import {
  canonicalJson,
  type JsonObject,
  type JsonValue,
} from "@portal-protocol/core/v1";
import { isRecord, readNumber, readString } from "./json.ts";
import { picAccessFrom } from "./pic-env.ts";

/** The per-request envelope the profile requires (revision 2026-07-28). */
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": {
    name: "@5d-tech/agent-core",
    version: "0.1.0",
  },
};

/** A search or a connector call answers well within this. */
const RUNTIME_TIMEOUT_MS = 60_000;

/** The tool metadata keys the runtime's aggregation sets, without their
 * prefix (see `runtimeMeta`). */
const META_CONNECTOR = "connector";
const META_ORIGIN = "origin";
const META_APPROVAL = "approval";
/** The `input_required` result's card for the approval (RuntimeMCP.md,
 * "Approvals (MRTR)"). */
const META_CARD = "card";
/** Marks a tool the runtime serves to the HARNESS, not to a model:
 * `compact_context` is the one today. It registers for every authenticated
 * session, spends the chat's compaction budget, and carries a large
 * checkpoint schema. An agent built on this kit has no use for it. */
const META_INVOCATION = "invocation";

/** A refused MCP operation, retaining the wire code for resource discovery. */
export class RuntimeRpcError extends Error {
  constructor(
    readonly code: number | undefined,
    message: string,
  ) {
    super(`the runtime refused the request: ${message}`);
  }
}

/**
 * One `_meta` value of the runtime profile, by its name without the prefix
 * (`card`, `grant`, ...). Treat the value as untrusted JSON.
 */
export function runtimeMeta(
  meta: JsonValue | undefined,
  name: string,
): JsonValue | undefined {
  if (!isRecord(meta)) return undefined;
  return (
    meta[`pic/${name}`] ?? meta[`agrt/${name}`] ?? meta[`agency.rt/${name}`]
  );
}

/** What a `tools/call` result that waits for an approval gives: the state
 * a retry echoes and the approval's card. */
export interface ApprovalWait {
  requestState?: string;
  card?: JsonObject;
}

/**
 * The approval wait of a `tools/call` result, or undefined when the result
 * is not `input_required` (RuntimeMCP.md, "Approvals (MRTR)"). A card that is
 * not an object is dropped.
 */
export function approvalWaitOf(result: JsonValue): ApprovalWait | undefined {
  if (!isRecord(result) || result.resultType !== "input_required")
    return undefined;
  const wait: ApprovalWait = {};
  const requestState = readString(result.requestState);
  if (requestState !== undefined) wait.requestState = requestState;
  const card = runtimeMeta(result._meta, META_CARD);
  if (isRecord(card)) wait.card = card;
  return wait;
}

/** Where and how to reach the runtime's MCP endpoint. */
export interface RuntimeAccess {
  mcpUrl: string;
  bearer: string;
}

/** One tool as the runtime lists it. */
export interface RuntimeTool {
  name: string;
  description: string;
  inputSchema: JsonValue;
  /** "host" for the runtime's own tools, "external" for a connected service. */
  origin: "host" | "external";
  /** The connected service the tool belongs to, when it is external. */
  connector: string | undefined;
  /** True when each call waits for the owner's approval. */
  gated: boolean;
}

/** One image a tool returned. */
export interface RuntimeImage {
  mimeType: string;
  /** Base64. */
  data: string;
}

/** One audio clip a tool returned (an MCP `audio` block). */
export interface RuntimeAudio {
  mimeType: string;
  /** Base64. */
  data: string;
}

/** One file a tool returned as an embedded resource with a `blob` (a PDF
 * from `web_fetch`). */
export interface RuntimeBlobResource {
  /** The resource's URI: for `web_fetch`, the final URL. Untrusted. */
  uri: string;
  mimeType: string;
  /** Base64. */
  blob: string;
}

/** What one call produced. Every field is an outcome the model can read. */
export interface RuntimeToolOutcome {
  /** The text parts of the result, joined. */
  text: string;
  /** The tool ran and reported a failure. */
  isError: boolean;
  /** The call waits for the owner's approval; nothing ran. */
  awaitingApproval: boolean;
  /** The image parts of the result, base64, as the runtime sent them. */
  images?: RuntimeImage[];
  /** The audio parts of the result, base64, as the runtime sent them. */
  audio?: RuntimeAudio[];
  /** The embedded resources of the result that carry a `blob`. */
  blobs?: RuntimeBlobResource[];
  /** The result's `structuredContent`, when it has one. Untrusted JSON. */
  structured?: JsonObject;
  /** While it waits: the state a retry echoes (RuntimeMCP.md, "Approvals
   * (MRTR)"). Correlation only; it grants nothing. */
  requestState?: string;
  /** While it waits: the approval's card, as the runtime sent it
   * (`_meta["pic/card"]`). A client that opens a block for the wait
   * copies it unchanged into the block's `payload.card` (Portal.md,
   * "Blocks"). Untrusted JSON. */
  card?: JsonObject;
}

/** Stop an automatic approval loop if the next call would start a new operation. */
export function resumableOutcome(
  outcome: RuntimeToolOutcome,
): RuntimeToolOutcome {
  if (!outcome.awaitingApproval || outcome.requestState !== undefined)
    return outcome;
  return {
    text: "You cannot resume this call because the runtime omitted requestState. Do not repeat it.",
    isError: true,
    awaitingApproval: false,
  };
}

/**
 * The payload of the block that a call parked on an approval opens
 * (RuntimeMCP.md, "Approvals (MRTR)"; Portal.md, "Blocks"): the approval
 * id, which is the `requestState`, and the runtime's card copied unchanged
 * when it sent one.
 */
export function approvalBlockBody(
  requestState: string,
  card: JsonObject | undefined,
): JsonObject {
  const payload: JsonObject = { approvalId: requestState };
  if (card !== undefined) payload.card = structuredClone(card);
  return payload;
}

/** The Portal block keeps the first state even when the next retry needs a new one. */
interface PendingApproval {
  readonly approvalId: string;
  readonly requestState: string;
}

/** A retry can be joined by a model turn while a poll is in flight. */
type Recipient = "watcher" | "model";

/** The shared redemption path reports transitions before releasing the request. */
export type ApprovalRetry =
  | {
      phase: "sending";
      approvalId: string;
      signal: AbortSignal;
      attempt: string;
    }
  | {
      phase: "waiting";
      approvalId: string;
      requestState: string;
      signal: AbortSignal;
      attempt: string;
    }
  | {
      phase: "finished";
      approvalId: string;
      outcome: RuntimeToolOutcome;
      recipient: Recipient;
    };

/** An unconfirmed checkpoint makes even a restored waiting token unsafe. */
type RetryObserver = (
  event: ApprovalRetry,
) => undefined | Promise<undefined | "uncertain">;

/** A dispatched request with no conclusive reply may already have run. */
export const UNKNOWN_OUTCOME: RuntimeToolOutcome = Object.freeze({
  isError: true,
  awaitingApproval: false,
  text: "The outcome is unknown. Check whether the tool ran before trying again.",
});

/** The runtime's tools, as the brain uses them; tests inject a fake. */
export interface RuntimeTools {
  /** The tools this session may use, as the runtime reports them now.
   * Tools the runtime marks for the harness are left out: they are this
   * program's own maintenance verbs, not the model's. */
  listTools(signal: AbortSignal): Promise<RuntimeTool[]>;
  /** Calls one tool. A fault (no runtime, a refused token, a malformed
   * answer, a tool reserved for the harness) rejects; an outcome, including
   * an error the tool reported, resolves. */
  callTool(
    name: string,
    args: JsonObject,
    signal: AbortSignal,
  ): Promise<RuntimeToolOutcome>;
  /** Retries a call that waits for approval, echoing `requestState`. It
   * resolves to the result once the owner approved (the runtime runs the
   * call at most once), to an in-band error once the approval is denied,
   * expired or consumed, and to `awaitingApproval` while the owner has not
   * decided. Faults reject, as for `callTool`. */
  redeem(
    name: string,
    args: JsonObject,
    requestState: string,
    signal: AbortSignal,
  ): Promise<RuntimeToolOutcome>;
  /** Records a call that waits for approval, as read back from a session's
   * log, so that the same call made again echoes its state. */
  park(
    name: string,
    args: JsonObject,
    requestState: string,
    approvalId?: string,
  ): void;
  /** The block owner can answer a repeat from a turn that started before
   * the watcher learned that a redemption's outcome was unknown. */
  observeRetries?(
    observe: RetryObserver,
    takeUnknown?: (key: string) => boolean,
  ): void;
  /** Read the current retry state and its original block together. */
  pendingApproval?(name: string, args: JsonObject): PendingApproval | undefined;
  /** Whether a call still waits here: false once a retry resolved it. */
  isParked(name: string, args: JsonObject): boolean;
}

/** The part of `fetch` the client uses; tests pass a function. */
export type RuntimeFetcher = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

/**
 * Resolves runtime access from the environment. In a sandbox the platform
 * sets `PIC_URL` and `PIC_AUTH_TOKEN`, the same token that authorizes the
 * model broker. On a developer's machine neither is set, and the agent has no
 * runtime tools. The deprecated alias `AGENCY_RUNTIME_URL` is not read
 * (axe/specs/agent-process.md).
 */
export function runtimeAccessFrom(
  env: Record<string, string | undefined>,
): RuntimeAccess | undefined {
  const { root, bearer } = picAccessFrom(env);
  if (!root || !bearer) return undefined;
  return { mcpUrl: `${root.replace(/\/$/u, "")}/mcp`, bearer };
}

/** Says what an HTTP fault from the runtime means for the user. */
function runtimeFaultMessage(status: number): string {
  if (status === 401 || status === 403)
    return "the runtime refused my credentials";
  if (status === 429) return "the runtime is rate limited right now";
  return `the runtime answered HTTP ${status}`;
}

/** One listed entry: the tool, and whether the runtime marked it for the
 * harness rather than for a model. */
interface ListedTool {
  tool: RuntimeTool;
  harnessOnly: boolean;
}

/** Reads one listed tool, or nothing when the entry has no usable name. */
function runtimeToolFrom(value: JsonValue): ListedTool[] {
  if (!isRecord(value)) return [];
  const name = readString(value.name);
  if (!name) return [];
  const meta = value._meta;
  return [
    {
      harnessOnly: runtimeMeta(meta, META_INVOCATION) === "harness",
      tool: {
        name,
        description: readString(value.description) ?? "",
        inputSchema: value.inputSchema ?? { type: "object" },
        origin:
          runtimeMeta(meta, META_ORIGIN) === "external" ? "external" : "host",
        connector: readString(runtimeMeta(meta, META_CONNECTOR)),
        gated: runtimeMeta(meta, META_APPROVAL) === "gated",
      },
    },
  ];
}

/** The image parts of a call result that have a type and data. */
function resultImages(result: JsonObject): RuntimeImage[] {
  if (!Array.isArray(result.content)) return [];
  return result.content.flatMap((part) => {
    if (!isRecord(part) || part.type !== "image") return [];
    const mimeType = readString(part.mimeType);
    const data = readString(part.data);
    return mimeType && data ? [{ mimeType, data }] : [];
  });
}

/** The audio parts of a call result that have a type and data. */
function resultAudio(result: JsonObject): RuntimeAudio[] {
  if (!Array.isArray(result.content)) return [];
  return result.content.flatMap((part) => {
    if (!isRecord(part) || part.type !== "audio") return [];
    const mimeType = readString(part.mimeType);
    const data = readString(part.data);
    return mimeType && data ? [{ mimeType, data }] : [];
  });
}

/** The embedded resources of a call result that have a URI, a type and a
 * `blob`. A resource with `text` instead is not a blob. */
function resultBlobs(result: JsonObject): RuntimeBlobResource[] {
  if (!Array.isArray(result.content)) return [];
  return result.content.flatMap((part) => {
    if (!isRecord(part) || part.type !== "resource") return [];
    if (!isRecord(part.resource)) return [];
    const uri = readString(part.resource.uri);
    const mimeType = readString(part.resource.mimeType);
    const blob = readString(part.resource.blob);
    return uri && mimeType && blob ? [{ uri, mimeType, blob }] : [];
  });
}

/** The text of a call result: its text parts, in order. */
function resultText(result: JsonObject): string {
  if (!Array.isArray(result.content)) return "";
  return result.content
    .flatMap((part) =>
      isRecord(part) && part.type === "text"
        ? [readString(part.text) ?? ""]
        : [],
    )
    .join("\n");
}

/** The key under which a call's pending approval is remembered. The
 * arguments are canonicalized, because the runtime binds an approval to the
 * canonical argument hash: the same call with its keys in another order is
 * the same call, and must redeem the approval rather than raise a new one. */
export const approvalKey = (name: string, args: JsonObject): string =>
  `${name} ${canonicalJson(args)}`;

/**
 * Sends one JSON-RPC request to the runtime's MCP endpoint, with the
 * per-request envelope and a deadline of its own. A fault (a refused token,
 * an HTTP error, a JSON-RPC error, a malformed answer) throws; the result
 * object comes back. `name` is the `Mcp-Name` header: the tool name of a
 * `tools/call`, the URI of a `resources/read`.
 */
export async function runtimeRpc(
  access: RuntimeAccess,
  fetcher: RuntimeFetcher,
  method: string,
  params: JsonObject,
  signal: AbortSignal,
  name?: string,
  fields: HeaderParameter[] = [],
): Promise<JsonObject> {
  const headers = new Headers({
    authorization: `Bearer ${access.bearer}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": ENVELOPE["io.modelcontextprotocol/protocolVersion"],
    "mcp-method": method,
  });
  if (name !== undefined) headers.set("mcp-name", headerValue(name));
  if (method === "tools/call" && fields.length) {
    const values = parameterValues(
      fields,
      isRecord(params.arguments) ? params.arguments : {},
    );
    if (!values) throw new Error("Invalid MCP header argument");
    for (const [key, value] of values)
      headers.set(key, headerValue(String(value)));
  }
  const deadline = AbortSignal.timeout(RUNTIME_TIMEOUT_MS);
  const id = crypto.randomUUID();
  const combined = AbortSignal.any([signal, deadline]);
  let response: Response;
  let body: JsonObject | undefined;
  try {
    response = await fetcher(access.mcpUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: { ...params, _meta: ENVELOPE },
      }),
      signal: combined,
    });
    // web_fetch can return 30 MiB as base64 (40 MiB), plus the envelope.
    body = await runtimeResponse(response, combined, 64 * 1024 * 1024);
  } catch (error) {
    if (deadline.aborted && !signal.aborted)
      throw new Error(
        `the runtime did not answer within ${RUNTIME_TIMEOUT_MS / 1000} seconds`,
      );
    if (signal.aborted) signal.throwIfAborted();
    throw error;
  }
  if (body && (response.ok || body.id !== undefined) && body.id !== id)
    throw new Error("runtime reply id mismatch, outcome unknown");
  if (!response.ok) {
    if (
      body?.id === id &&
      body.jsonrpc === "2.0" &&
      isRecord(body.error) &&
      !("result" in body)
    )
      throw new RuntimeRpcError(
        readNumber(body.error.code),
        readString(body.error.message) ?? runtimeFaultMessage(response.status),
      );
    throw new Error(runtimeFaultMessage(response.status));
  }
  if (!isRecord(body))
    throw new Error("the runtime answered in no shape I know");
  if (
    body.jsonrpc !== "2.0" ||
    "method" in body ||
    ("error" in body && "result" in body)
  )
    throw new Error("invalid runtime reply, outcome unknown");
  if (isRecord(body.error)) {
    const message = readString(body.error.message) ?? "unknown error";
    throw new RuntimeRpcError(readNumber(body.error.code), message);
  }
  if (!isRecord(body.result))
    throw new Error("the runtime answered with no result");
  return body.result;
}

/** Builds the production client for one runtime access. */
export function createRuntimeTools(
  access: RuntimeAccess,
  fetcher: RuntimeFetcher = fetch,
): RuntimeTools {
  // Approvals are multi-round-trip: a gated call parks on the owner, and the
  // retry must echo the request state it was given. Keyed by the call, so a
  // repeated identical call redeems the approval instead of asking again.
  const pending = new Map<string, PendingApproval>();
  let observe: RetryObserver | undefined;
  let takeUnknown: ((key: string) => boolean) | undefined;
  const redeeming = new Map<
    string,
    { reply: Promise<RuntimeToolOutcome>; models: Set<AbortSignal> }
  >();
  // Names the runtime marked for the harness. The catalog never shows them,
  // so a model could only name one from its own training; the set closes
  // that path too. Refreshed by every listing.
  const harnessOnly = new Set<string>();
  const parameters = new Map<string, HeaderParameter[]>();
  const invalid = new Set<string>();
  let listedOnce = false;

  /** Lists, recording which names are the harness's. */
  async function listVisible(signal: AbortSignal): Promise<RuntimeTool[]> {
    const result = await runtimeRpc(access, fetcher, "tools/list", {}, signal);
    const listed = Array.isArray(result.tools)
      ? result.tools.flatMap(runtimeToolFrom)
      : [];
    harnessOnly.clear();
    parameters.clear();
    invalid.clear();
    const visible: RuntimeTool[] = [];
    for (const { tool, harnessOnly: reserved } of listed) {
      if (reserved) {
        harnessOnly.add(tool.name);
        continue;
      }
      try {
        parameters.set(tool.name, headerParameters(tool.inputSchema));
        visible.push(tool);
      } catch (error) {
        invalid.add(tool.name);
        console.warn(
          "Ignoring runtime tool",
          tool.name,
          error instanceof Error ? error.message : "Invalid x-mcp-header",
        );
      }
    }
    listedOnce = true;
    return visible;
  }

  /** Makes sure one listing has happened, so the harness's own tools are
   * known before the first call. A listing that fails does not block the
   * call: the runtime is unreachable, and the call will say so itself. */
  async function ensureListed(signal: AbortSignal): Promise<void> {
    if (listedOnce) return;
    try {
      await listVisible(signal);
    } catch {
      // Left for the call to report.
    }
  }

  return {
    listTools: listVisible,
    async callTool(name, args, signal) {
      signal.throwIfAborted();
      const key = approvalKey(name, args);
      const state = pending.get(key)?.requestState;
      if (state === undefined && takeUnknown?.(key)) return UNKNOWN_OUTCOME;
      return call(name, args, state, signal, "model");
    },
    async redeem(name, args, requestState, signal) {
      signal.throwIfAborted();
      return call(name, args, requestState, signal, "watcher");
    },
    observeRetries(observer, take) {
      observe = observer;
      takeUnknown = take;
    },
    park(name, args, requestState, approvalId = requestState) {
      pending.set(approvalKey(name, args), {
        approvalId,
        requestState,
      });
    },
    pendingApproval(name, args) {
      return pending.get(approvalKey(name, args));
    },
    isParked(name, args) {
      return pending.has(approvalKey(name, args));
    },
  };

  /** A poll and a model repeat must never race to consume the same approval. */
  function call(
    name: string,
    args: JsonObject,
    state: string | undefined,
    signal: AbortSignal,
    recipient: Recipient,
  ) {
    if (state === undefined) return round(name, args, state, signal, fetcher);
    const key = canonicalJson([name, args, state]);
    const existing = redeeming.get(key);
    if (existing) {
      if (recipient === "model") existing.models.add(signal);
      return existing.reply;
    }
    // A cancelled join does not take delivery from another live caller.
    const models = new Set<AbortSignal>();
    if (recipient === "model") models.add(signal);
    const reply = retry(name, args, state, signal, () =>
      [...models].some((model) => !model.aborted) ? "model" : "watcher",
    ).finally(() => redeeming.delete(key));
    redeeming.set(key, { reply, models });
    return reply;
  }

  /** A local rejection before fetch leaves the approval safe to resume. Once
   * sent, only an explicit pending reply authorizes another automatic retry. */
  async function retry(
    name: string,
    args: JsonObject,
    state: string,
    signal: AbortSignal,
    recipient: () => Recipient,
  ): Promise<RuntimeToolOutcome> {
    const key = approvalKey(name, args);
    const prior = pending.get(key);
    if (!observe || prior?.requestState !== state)
      return round(name, args, state, signal, fetcher);
    const { approvalId } = prior;
    const notify = observe;
    const attempt = crypto.randomUUID();
    let deadline = signal;
    let stage: "local" | "uncertain" | "sent" = "local";
    const send: RuntimeFetcher = async (url, init) => {
      deadline = init.signal ?? signal;
      deadline.throwIfAborted();
      if (
        (await notify({
          phase: "sending",
          approvalId,
          signal: deadline,
          attempt,
        })) === "uncertain"
      ) {
        stage = "uncertain";
        throw new Error("Approval checkpoint not confirmed");
      }
      deadline.throwIfAborted();
      stage = "sent";
      return fetcher(url, init);
    };
    let outcome: RuntimeToolOutcome;
    try {
      outcome = resumableOutcome(
        await round(name, args, state, signal, send, async (requestState) => {
          const saved = await notify({
            phase: "waiting",
            approvalId,
            attempt,
            signal: deadline,
            requestState,
          });
          if (saved === "uncertain")
            throw new Error("Waiting checkpoint not confirmed");
        }),
      );
      if (outcome.awaitingApproval) return outcome;
    } catch (error) {
      if (stage === "local") throw error;
      pending.delete(key);
      outcome =
        error instanceof RuntimeRpcError
          ? { text: error.message, isError: true, awaitingApproval: false }
          : UNKNOWN_OUTCOME;
    }
    notify({ phase: "finished", approvalId, outcome, recipient: recipient() });
    return outcome;
  }

  /** One `tools/call`, echoing `state` when given. A call that waits keeps
   * its state under the call; any other answer drops it. */
  async function round(
    name: string,
    args: JsonObject,
    state: string | undefined,
    signal: AbortSignal,
    send: RuntimeFetcher,
    saveWait?: (requestState: string) => Promise<void>,
  ): Promise<RuntimeToolOutcome> {
    // Join concurrent retries before yielding to a catalog request.
    await ensureListed(signal);
    if (invalid.has(name)) throw new Error("Invalid x-mcp-header definition");
    if (harnessOnly.has(name))
      throw new Error(
        `${name} is the harness's own maintenance tool, not one this agent may call`,
      );
    const key = approvalKey(name, args);
    const prior = pending.get(key);
    const params: JsonObject = { name, arguments: args };
    if (state !== undefined) params.requestState = state;
    const result = await runtimeRpc(
      access,
      send,
      "tools/call",
      params,
      signal,
      name,
      parameters.get(name),
    );
    const wait = approvalWaitOf(result);
    if (wait !== undefined) {
      const requestState = wait.requestState;
      if (requestState !== undefined) {
        const approvalId =
          prior && prior.requestState === state
            ? prior.approvalId
            : (state ?? requestState);
        // While the host saves B, another caller must still join the retry
        // on A. Publish B to the session only after the acknowledgement.
        if (saveWait) await saveWait(requestState);
        pending.set(key, { approvalId, requestState });
      } else pending.delete(key);
      const outcome: RuntimeToolOutcome = {
        text: "",
        isError: false,
        awaitingApproval: true,
      };
      if (requestState !== undefined) outcome.requestState = requestState;
      if (wait.card !== undefined) outcome.card = wait.card;
      return outcome;
    }
    pending.delete(key);
    const outcome: RuntimeToolOutcome = {
      text: resultText(result),
      isError: result.isError === true,
      awaitingApproval: false,
    };
    if (isRecord(result.structuredContent))
      outcome.structured = result.structuredContent;
    const images = resultImages(result);
    if (images.length > 0) outcome.images = images;
    const audio = resultAudio(result);
    if (audio.length > 0) outcome.audio = audio;
    const blobs = resultBlobs(result);
    if (blobs.length > 0) outcome.blobs = blobs;
    return outcome;
  }
}
