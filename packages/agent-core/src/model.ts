// The model call that the custom-harness agents share. They speak the OpenAI
// chat-completions shape, which is what the platform Tokens broker serves to a
// sandboxed agent, and what OpenRouter serves to a process on a developer's
// machine. Only the base URL and the bearer differ (see `modelAccessFrom`).
//
// Each agent keeps its own tools, request body, and reply type; this module
// has the parts that are the same: where access comes from, one POST with a
// deadline of its own, what an HTTP fault means, and how tool calls are read.

import {
  type JsonObject,
  type JsonValue,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { clip, isRecord, readString } from "./json.ts";
import { picAccessFrom } from "./pic-env.ts";

/** Where and how to reach a model. */
export interface ModelAccess {
  completionsUrl: string;
  bearer: string;
  model: string;
  /** `broker` in a sandbox (the platform Tokens broker resolves model
   * aliases), `direct` on a developer's machine (OpenRouter, no aliases). */
  via: "broker" | "direct";
  /** Direct mode only: the model each alias name stands for, since
   * OpenRouter has never heard of the agent's aliases. Empty via the broker. */
  aliases: ModelAliasTable;
}

/** Model alias name → the model id it stands for, for direct mode. */
export interface ModelAliasTable {
  [alias: string]: string;
}

/** One chat message. The last two shapes carry a tool round: the model's own
 * message with its calls, given back as it was, and one result per call. */
export type ChatMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "assistant"; content: string | null; tool_calls: JsonValue[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** One tool call the agent must answer before it asks the model again. */
export interface PendingToolCall {
  callId: string;
  name: string;
  /** The call's arguments, when they are a JSON object. */
  args: JsonObject | undefined;
}

/**
 * Resolves model access from the environment.
 *
 * In a sandbox the platform sets PIC_TOKENS_URL and PIC_AUTH_TOKEN. The token is
 * passed through as it is and never inspected: on some substrates it is a
 * placeholder that the network layer replaces on the way out. On a developer's
 * machine neither is set, and OPENROUTER_API_KEY reaches OpenRouter directly.
 * `TOKENS_MODEL` overrides the agent's `defaultModel`.
 *
 * `directAliases` maps the agent's model alias names to real model ids for
 * direct mode only (see {@link aliasModelsFromManifest}); via the broker the
 * alias name itself is sent and the platform serves the model it pinned.
 */
export function modelAccessFrom(
  env: Record<string, string | undefined>,
  defaultModel: string,
  directAliases: ModelAliasTable = {},
): ModelAccess | undefined {
  const model = env.TOKENS_MODEL?.trim() || defaultModel;
  const { tokensUrl, bearer: brokerToken } = picAccessFrom(env);
  if (tokensUrl && brokerToken)
    return {
      completionsUrl: `${tokensUrl.replace(/\/$/u, "")}/chat/completions`,
      bearer: brokerToken,
      model,
      via: "broker",
      aliases: {},
    };
  const openRouterKey = env.OPENROUTER_API_KEY?.trim();
  if (!openRouterKey) return undefined;
  return {
    completionsUrl: "https://openrouter.ai/api/v1/chat/completions",
    bearer: openRouterKey,
    model,
    via: "direct",
    aliases: { ...directAliases },
  };
}

/**
 * The same access, aimed at one of the agent's model aliases (`fast`, say).
 * Via the broker the alias name is the request's `model`, and the platform
 * serves the model it pinned for that alias at launch. In direct mode the
 * alias is looked up in the access's alias table; an alias with no entry
 * throws, because OpenRouter would answer "no such model" anyway.
 */
export function withModelAlias(
  access: ModelAccess,
  alias: string,
): ModelAccess {
  if (access.via === "broker") return { ...access, model: alias };
  const model = access.aliases[alias];
  if (model === undefined)
    throw new Error(
      `the model alias "${alias}" has no model outside the platform broker`,
    );
  return { ...access, model };
}

/**
 * The first recommended model of each llm alias in an `agent.json`, for a
 * direct-mode alias table. Reads both forms of `runtime.model` (the single
 * form is the `default` alias). SystemOne aliases are left out: they are
 * served only through the broker. The manifest is read as untrusted JSON.
 */
export function aliasModelsFromManifest(
  manifest: JsonValue | undefined,
): ModelAliasTable {
  if (!isRecord(manifest) || !isRecord(manifest.runtime)) return {};
  const block = manifest.runtime.model;
  if (!isRecord(block)) return {};
  const single = "recommended" in block || "capabilities" in block;
  const slots: [string, JsonValue][] = single
    ? [["default", block]]
    : Object.entries(block);
  const table: ModelAliasTable = {};
  for (const [alias, slot] of slots) {
    if (!isRecord(slot)) continue;
    const type = readString(slot.type) ?? "llm";
    const first = Array.isArray(slot.recommended)
      ? readString(slot.recommended[0])
      : undefined;
    if (type === "llm" && first) table[alias] = first;
  }
  return table;
}

/** Says what an HTTP fault from the model service means for the user. */
export function modelFaultMessage(status: number): string {
  if (status === 402)
    return "the model account does not have enough credit for this request";
  if (status === 401 || status === 403)
    return "the model service refused my credentials";
  if (status === 429) return "the model service is rate limited right now";
  return `the model service answered HTTP ${status}`;
}

/** What a non-OK answer says, and the type and field the broker named. */
export interface BrokerFault {
  message: string;
  type?: string;
  param?: string;
}

/**
 * What a non-OK answer says, for the person: the broker's own message, with
 * the field it names, when the body is an OpenAI-shaped
 * `{ error: { message, type, param } }`; else `modelFaultMessage`. `name` is
 * the kind of model ("chat", "image", "speech", "SystemOne"). `type` and
 * `param` are for the callers whose error classes carry them.
 */
export function brokerFault(
  name: string,
  status: number,
  body: JsonValue | undefined,
): BrokerFault {
  const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
  const message = error ? readString(error.message) : undefined;
  const type = error ? readString(error.type) : undefined;
  const param = error ? readString(error.param) : undefined;
  const about = param ? ` (field ${param})` : "";
  return {
    message: message
      ? `the ${name} model answered HTTP ${status}${about}: ${clip(message, 300)}`
      : modelFaultMessage(status),
    type,
    param,
  };
}

/** The part of `fetch` the model client uses; tests pass a function. */
export type ModelFetcher = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

/** The body as text; `undefined` when it cannot be read. */
async function readBody(response: Response): Promise<string | undefined> {
  try {
    return await response.text();
  } catch {
    return undefined;
  }
}

/** How one completion request is sent. */
export interface CompletionOptions {
  signal: AbortSignal;
  /** Our own deadline. Without it the call inherits Bun's 300 s fetch
   * default, and a stalled broker stalls the turn for that long. */
  timeoutMs: number;
  fetcher?: ModelFetcher;
}

/**
 * Posts one chat-completions request and returns the response body as text.
 * The request body is the agent's: `model` is filled in from `access`. A
 * fault throws an Error whose message the user can be told; the bearer is
 * never part of it.
 */
export async function postChatCompletion(
  access: ModelAccess,
  body: JsonObject,
  options: CompletionOptions,
): Promise<string> {
  const deadline = AbortSignal.timeout(options.timeoutMs);
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(access.completionsUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${access.bearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: access.model, ...body }),
      signal: AbortSignal.any([options.signal, deadline]),
    });
  } catch (error) {
    // Name our own deadline: a bare "The operation timed out." in the
    // transcript says nothing about which call failed.
    if (deadline.aborted && !options.signal.aborted)
      throw new Error(
        `the model did not answer within ${options.timeoutMs / 1000} seconds`,
      );
    throw error;
  }
  if (!response.ok) {
    const body = parseJsonText((await readBody(response)) ?? "");
    throw new Error(brokerFault("chat", response.status, body).message);
  }
  return await response.text();
}

/** Reads the first choice of a response body, when it has a message. */
export function firstChoice(
  body: JsonValue | undefined,
): { choice: JsonObject; message: JsonObject } | undefined {
  if (!isRecord(body) || !Array.isArray(body.choices)) return undefined;
  const choice = body.choices[0];
  return isRecord(choice) && isRecord(choice.message)
    ? { choice, message: choice.message }
    : undefined;
}

/**
 * Reads the arguments of the first call of one tool. `undefined` says the
 * model did not call it; `null` says it called it with arguments that are
 * not JSON (a cut-off answer, most often).
 */
export function toolArguments(
  message: JsonObject,
  toolName: string,
): JsonValue | undefined {
  if (!Array.isArray(message.tool_calls)) return undefined;
  for (const call of message.tool_calls) {
    if (!isRecord(call) || !isRecord(call.function)) continue;
    if (call.function.name !== toolName) continue;
    const raw = readString(call.function.arguments);
    return raw === undefined ? undefined : (parseJsonText(raw) ?? null);
  }
  return undefined;
}

/** Reads every tool call of a message in the form an agent answers. A call
 * with no id or no name cannot be answered and is left out. */
export function pendingToolCalls(message: JsonObject): PendingToolCall[] {
  if (!Array.isArray(message.tool_calls)) return [];
  return message.tool_calls.flatMap((call) => {
    if (!isRecord(call) || !isRecord(call.function)) return [];
    const callId = readString(call.id);
    const name = readString(call.function.name);
    if (!callId || !name) return [];
    const raw = readString(call.function.arguments);
    const parsed = raw === undefined ? undefined : parseJsonText(raw);
    return [{ callId, name, args: isRecord(parsed) ? parsed : undefined }];
  });
}

/** The model's message in the form the service wants it back, when it
 * called tools. */
export function echoOf(message: JsonObject): ChatMessage | undefined {
  if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0)
    return undefined;
  return {
    role: "assistant",
    content: readString(message.content) ?? null,
    tool_calls: message.tool_calls,
  };
}
