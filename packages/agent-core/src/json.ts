// Readers for untrusted JSON. Model output, tool results, and scene input all
// arrive as `JsonValue`; the agents read each field through one of these and
// never assert a shape.

import {
  isJsonString,
  type JsonObject,
  type JsonValue,
} from "@portal-protocol/core/v1";

/** True for a JSON object (not an array, not null). */
export function isRecord(value: JsonValue | undefined): value is JsonObject {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/**
 * A string, or undefined. It never converts the value: `String(value)` calls
 * an object's own `toString`, which can throw (`{"toString": null}`), so one
 * bad field in `agent.json` would stop the agent from starting.
 */
export function readString(value: JsonValue | undefined): string | undefined {
  return isJsonString(value) ? value : undefined;
}

/** A finite number, or undefined. */
export function readNumber(value: JsonValue | undefined): number | undefined {
  return Number(value) === value && Number.isFinite(value) ? value : undefined;
}

/**
 * The first `max` characters of `text`, counted in code points. A plain
 * `slice` counts UTF-16 units and can cut an emoji in half; the half left is
 * a lone surrogate, which the SDK refuses as malformed JSON, and the client
 * then drops the whole event stream.
 */
export function clip(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}
