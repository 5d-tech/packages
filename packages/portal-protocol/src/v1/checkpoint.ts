// Shared checkpoint limits, deterministic command identity (Portal.md,
// "Canonical JSON and command identity"), and a re-export of the compatibility
// helper that wraps legacy flat command echoes.
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { isWellFormedUnicode } from "./checkpoint-limits.ts";
import type {
  CommandPayload,
  EventPayload,
  JsonObject,
  JsonValue,
} from "./types.ts";

export {
  CHECKPOINT_DATA_MAX_BYTES,
  CHECKPOINT_SUMMARY_MAX_BYTES,
} from "./checkpoint-limits.ts";
export { convertLegacyAgentEvent } from "./wire.ts";

/** Encodes finite JSON with UTF-16 sorted keys and ECMAScript number spelling. */
export function canonicalJson(value: JsonValue | CommandPayload): string {
  if (value === null) return "null";
  if (Array.isArray(value))
    return `[${Array.from(value, canonicalJson).join(",")}]`;
  if (!isObject(value)) {
    if (String(value) === value || value === true || value === false)
      return encodeJsonScalar(value);
    if (Number(value) === value && Number.isFinite(Number(value)))
      return JSON.stringify(value);
    throw new TypeError("Expected finite JSON");
  }
  if (
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  )
    throw new TypeError("Expected finite JSON");
  if (Object.getOwnPropertySymbols(value).length !== 0)
    throw new TypeError("Expected JSON object keys");
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${encodeJsonScalar(key)}:${canonicalJson(value[key] === undefined ? rejectMissing() : value[key])}`,
      )
      .join(",") +
    "}"
  );
}

/** Returns bounded SHA-256 identity of the canonical accepted command. */
export function commandDigest(command: CommandPayload): string {
  return canonicalDigest(command);
}

/** Returns the command an input echo records, or undefined for any other event. */
export function commandFromEventPayload(
  payload: EventPayload,
): CommandPayload | undefined {
  return payload.type === "echoCommand" ? payload.command : undefined;
}

/** Narrows object input at the JSON protocol boundary. */
function isObject(
  value: JsonValue | CommandPayload | undefined,
): value is JsonObject {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/** Rejects undefined own values instead of silently dropping them. */
function rejectMissing(): never {
  throw new TypeError("Expected finite JSON");
}

/** Hashes canonical UTF-8 JSON using the portable source and command identity format. */
export function canonicalDigest(value: JsonValue | CommandPayload): string {
  return (
    "sha256:" +
    bytesToHex(sha256(new TextEncoder().encode(canonicalJson(value))))
  );
}

/** Rejects malformed Unicode before producing portable JSON string bytes. */
function encodeJsonScalar(value: JsonValue | CommandPayload): string {
  const encoded = JSON.stringify(value);
  if (String(value) === value && !isWellFormedUnicode(String(value)))
    throw new TypeError("Expected well-formed Unicode");
  return encoded;
}
