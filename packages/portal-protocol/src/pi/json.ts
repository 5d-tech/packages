// Reads untrusted JSON (tool arguments, tool details) as a JSON object.

import type { JsonObject, JsonValue } from "@portal-protocol/core/v1";

/** The value when it is a JSON object (not an array, not null), else `{}`. */
export function jsonObjectFrom(value: JsonValue | undefined): JsonObject {
  return isJsonObject(value) ? value : {};
}

/** Whether the value is a JSON object (not an array, not null). */
export function isJsonObject(
  value: JsonValue | undefined,
): value is JsonObject {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}
