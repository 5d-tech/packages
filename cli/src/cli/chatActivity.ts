// Projects Portal tool lifecycle events into one inspectable transcript entry per call.
import { stripVTControlCharacters } from "node:util";
import {
  type AgentEvent,
  contentText,
  type JsonObject,
} from "@portal-protocol/core/v1";
import { jsonNumber, jsonString } from "./json";

export interface ChatTool {
  number: number;
  callId: string;
  name: string;
  turnId?: string;
  blockId?: string;
  label: string;
  status: string;
  start: number;
  end?: number;
  input?: string;
  output?: string;
  exitCode?: number;
  needsAccess?: boolean;
}

/** Keeps terminal formatting under the host's control. */
export function plainLabel(value: string): string {
  return stripVTControlCharacters(value).replace(
    /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu,
    " ",
  );
}

/** Preserve transcript line breaks and tabs while discarding other terminal controls. */
export function transcriptText(value: string): string {
  return stripVTControlCharacters(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, (c) =>
      c === "\n" || c === "\t" ? c : " ",
    );
}

/** Render structured results even for tools without a text block. */
function resultText(
  output: JsonObject | undefined,
  content: string,
): string | undefined {
  const parts = [
    content,
    jsonString(output?.text),
    jsonString(output?.stdout),
    jsonString(output?.stderr),
    jsonString(output?.aggregated_output),
  ].filter(Boolean);
  return (
    [...new Set(parts)].join("\n") ||
    (output && Object.keys(output).length
      ? JSON.stringify(output, null, 2)
      : undefined)
  );
}

export type ToolEvent = Extract<
  AgentEvent["payload"],
  { type: "toolCall" | "blocked" | "unblocked" }
>;

/** Reduces updates, including calls completed outside their original turn by an unblock. */
export function applyTool(
  previous: ChatTool | undefined,
  payload: ToolEvent,
  number: number,
  time: number,
): ChatTool | undefined {
  let tool: ChatTool;
  if (previous) tool = { ...previous };
  else {
    if (!payload.toolCallId || !payload.toolName) return;
    tool = {
      number,
      callId: payload.toolCallId,
      name: plainLabel(payload.toolName),
      label: plainLabel(payload.toolName),
      status: "pending",
      start: time,
    };
  }
  if ("turnId" in payload && payload.turnId) tool.turnId = payload.turnId;
  if (payload.type === "blocked")
    return {
      ...tool,
      status: "blocked",
      blockId: payload.blockId,
      end: undefined,
    };
  const result = payload.type === "toolCall" ? payload : payload.result;
  if (payload.type === "toolCall") {
    const command = jsonString(payload.input?.command);
    if (
      command ||
      (tool.label === plainLabel(payload.toolName) && payload.title)
    )
      tool.label = plainLabel(command || payload.title || payload.toolName);
    if (payload.input) tool.input = JSON.stringify(payload.input, null, 2);
  }
  tool.status = result?.isError
    ? "failed"
    : payload.type === "toolCall"
      ? payload.status
      : payload.outcome;
  // A refused call stays inspectable even when the agent asks for permission and retries.
  tool.needsAccess =
    tool.status === "failed" && result?.output?.error === "not_authorized";
  tool.output =
    resultText(result?.output, contentText(result?.content ?? [])) ??
    tool.output;
  tool.exitCode =
    jsonNumber(result?.output?.exitCode) ??
    jsonNumber(result?.output?.exit_code) ??
    tool.exitCode;
  tool.end = ["pending", "inProgress", "blocked"].includes(tool.status)
    ? undefined
    : time;
  return tool;
}

const labels = new Map([
  ["pending", "Starting"],
  ["inProgress", "Running"],
  ["blocked", "Waiting"],
  ["completed", "Completed"],
  ["failed", "Failed"],
  ["cancelled", "Cancelled"],
  ["denied", "Denied"],
  ["expired", "Expired"],
  ["approved", "Approved"],
  ["ended", "Ended"],
]);

/** Format a tool's current state with its transcript label or its short name. */
export function toolCaption(tool: ChatTool, label = tool.label): string {
  if (tool.needsAccess) return `${label} · Permission required`;
  return `${labels.get(tool.status) ?? plainLabel(tool.status)} ${label}`;
}

/** Includes the final duration and exit code when the tool reports them. */
export function toolSummary(
  tool: ChatTool,
  now = Date.now(),
  label = tool.label,
): string {
  const elapsed = Math.max(
    0,
    Math.floor(((tool.end ?? now) - tool.start) / 1000),
  );
  const code = tool.exitCode === undefined ? "" : ` · exit ${tool.exitCode}`;
  return `${toolCaption(tool, label)}${elapsed ? ` · ${elapsed}s` : ""}${code}`;
}
