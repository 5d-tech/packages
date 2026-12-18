// Portable bounds for scene source and finite JSON at command and emit boundaries.
import { isWellFormedUnicode } from "./checkpoint-limits.ts";
import type { AgentEvent, JsonObject, JsonValue } from "./types.ts";

/** Largest scene document of a new event: 1 MiB, measured on its JSON string
 * encoding. A larger page is a bundle whose entry is a `file` entry (a
 * session file), so the log does not carry it again on every `setScene`. */
export const SCENE_HTML_MAX_BYTES = 1_048_576;
/** Largest total of a new bundle's `text` entries, in UTF-8 bytes. The same
 * 1 MiB as one document. `file` entries do not count: their bytes are
 * session files, bounded by the card's file limits. */
export const SCENE_BUNDLE_MAX_BYTES = 1_048_576;
/** Largest JSON serialization of a new bundle's `files` object, paths and
 * structure included: 1.5 MiB, which leaves room above the text limit for
 * escapes, paths, references, and JSON structure. */
export const SCENE_FILES_MAX_WIRE_BYTES = 1_572_864;
/** Most files one bundle may hold. */
export const SCENE_BUNDLE_MAX_FILES = 512;
/** Longest bundle path, in bytes (paths are ASCII). */
export const SCENE_PATH_MAX_BYTES = 256;
/** Upper bound on one serialized new scene event, envelope included, and on a
 * scene command and its echo. Transports and transcript stores size their
 * per-event limit from this value (or from
 * `SCENE_STORED_EVENT_MAX_WIRE_BYTES` when they carry a stored log). The
 * source and JSON field limits are measured on the JSON encoding, so the
 * bound is exact: the larger source limit (a bundle's `files`) plus 512 KiB,
 * which holds 64 KiB of state and leaves more than 400 KiB for the
 * identifiers, the title, the entry path, and the envelope. */
export const SCENE_EVENT_MAX_WIRE_BYTES = SCENE_FILES_MAX_WIRE_BYTES + 524_288;
/** Largest resolved version of a bundle's entry sent as a `file` entry:
 * 32 MiB, the `size` of its `fileAdded`. Resolution needs the log, so
 * `resolveSceneBundle` checks it, not `parseSceneBundle`. */
export const SCENE_ENTRY_FILE_MAX_BYTES = 33_554_432;

/** `SCENE_HTML_MAX_BYTES` for a reader of a stored log: the 10 MiB of
 * earlier drafts of `portal.v1`, so old sessions stay readable
 * (Portal.md, "Scene limits", "Stored logs"). */
export const SCENE_STORED_HTML_MAX_BYTES = 10_485_760;
/** `SCENE_BUNDLE_MAX_BYTES` for a reader of a stored log: 10 MiB. */
export const SCENE_STORED_BUNDLE_MAX_BYTES = 10_485_760;
/** `SCENE_FILES_MAX_WIRE_BYTES` for a reader of a stored log: 14 MiB. */
export const SCENE_STORED_FILES_MAX_WIRE_BYTES = 14_680_064;
/** `SCENE_EVENT_MAX_WIRE_BYTES` for a reader of a stored log, with the same
 * 512 KiB of room: 15,204,352 bytes. A session body bound is at least this,
 * because a hydration body carries a stored log. */
export const SCENE_STORED_EVENT_MAX_WIRE_BYTES =
  SCENE_STORED_FILES_MAX_WIRE_BYTES + 524_288;

/** Which column of limits a check applies (Portal.md, "Scene limits",
 * "Stored logs"). */
export interface SceneLimitOptions {
  /** True for a reader of a stored log (a client on replay, an engine on
   * hydration or adoption): the `SCENE_STORED_*` limits. Default false: a
   * new event, command, or echo, checked against the current limits. */
  stored?: boolean;
}

/** The inline source limits for a new event, or for a stored log. */
export function sceneSourceLimits(options: SceneLimitOptions = {}): {
  htmlBytes: number;
  bundleBytes: number;
  filesWireBytes: number;
  eventWireBytes: number;
} {
  return options.stored === true
    ? {
        htmlBytes: SCENE_STORED_HTML_MAX_BYTES,
        bundleBytes: SCENE_STORED_BUNDLE_MAX_BYTES,
        filesWireBytes: SCENE_STORED_FILES_MAX_WIRE_BYTES,
        eventWireBytes: SCENE_STORED_EVENT_MAX_WIRE_BYTES,
      }
    : {
        htmlBytes: SCENE_HTML_MAX_BYTES,
        bundleBytes: SCENE_BUNDLE_MAX_BYTES,
        filesWireBytes: SCENE_FILES_MAX_WIRE_BYTES,
        eventWireBytes: SCENE_EVENT_MAX_WIRE_BYTES,
      };
}
export const SCENE_JSON_MAX_BYTES = 65_536;
export const SCENE_JSON_MAX_DEPTH = 32;
export const SCENE_IDENTIFIER_MAX_BYTES = 128;
const encoder = new TextEncoder();

/** Keys that JavaScript merges treat as prototype access, not data. A harness
 * that does `Object.assign(target, data)` on such a key is polluted. */
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** True when an object carries a prototype key of its own. A scene command
 * is handed to a custom harness as a whole object, extension fields
 * included, so its own keys are checked like the keys inside its data. */
export function hasPrototypeKey(value: JsonObject): boolean {
  return Object.keys(value).some((key) => PROTOTYPE_KEYS.has(key));
}

/**
 * Bounds a well-formed UTF-8 string without silently replacing lone
 * surrogates. NUL is refused: a jsonb store rewrites it to U+FFFD, so a value
 * with NUL would not round-trip, and a retry after rehydration would not
 * match the accepted command.
 */
export function validSceneString(
  value: JsonValue | undefined,
  maxBytes: number,
  allowEmpty = false,
): value is string {
  return (
    Object(value) !== value &&
    String(value) === value &&
    (allowEmpty || String(value).length > 0) &&
    !String(value).includes("\0") &&
    isWellFormedUnicode(String(value)) &&
    encoder.encode(String(value)).byteLength <= maxBytes
  );
}

/**
 * True when one serialized scene event or scene command, envelope and every
 * extension field included, fits the published wire bound. A custom payload
 * carries free JSON, so the bound is measured on the whole encoded object
 * rather than derived from its parts: an unknown field counts too, and cannot
 * pad an event past what every transport and store must accept. With
 * `stored`, the bound is `SCENE_STORED_EVENT_MAX_WIRE_BYTES`.
 */
export function validSceneWireBytes(
  value: JsonValue | AgentEvent,
  options: SceneLimitOptions = {},
): boolean {
  return (
    encoder.encode(JSON.stringify(value)).byteLength <=
    sceneSourceLimits(options).eventWireBytes
  );
}

/** Bounds scene source by its JSON string encoding, the form every transport
 * carries. Escapes for quotes, backslashes, and control characters count, so a
 * valid document cannot grow past the limit when the event is serialized.
 * With `stored`, the limit is `SCENE_STORED_HTML_MAX_BYTES`. */
export function validSceneHtml(
  value: JsonValue | undefined,
  options: SceneLimitOptions = {},
): value is string {
  const max = sceneSourceLimits(options).htmlBytes;
  return (
    validSceneString(value, max) &&
    encoder.encode(JSON.stringify(value)).byteLength - 2 <= max
  );
}

/** Scene IDs, turn IDs, and custom event names use the same portable byte bound. */
export function validSceneIdentifier(
  value: JsonValue | undefined,
): value is string {
  return validSceneString(value, SCENE_IDENTIFIER_MAX_BYTES);
}

/** Validates finite JSON before serialization, including depth and executable/native objects. */
export function validSceneJson(
  value: JsonValue | undefined,
): value is JsonValue {
  return (
    validJsonTree(value, 0) &&
    encoder.encode(JSON.stringify(value)).byteLength <= SCENE_JSON_MAX_BYTES
  );
}

/** Checks each node before JSON.stringify could coerce or execute unsupported values. */
function validJsonTree(value: JsonValue | undefined, depth: number): boolean {
  if (
    value === null ||
    value === true ||
    value === false ||
    Number.isFinite(value)
  )
    return true;
  if (Object(value) !== value)
    return validSceneString(value, SCENE_JSON_MAX_BYTES, true);
  if (depth >= SCENE_JSON_MAX_DEPTH) return false;
  if (Array.isArray(value)) return validJsonArray(value, depth);
  if (!plainRecord(value)) return false;
  return Object.entries(value).every(
    ([key, item]) =>
      !PROTOTYPE_KEYS.has(key) &&
      validSceneString(key, SCENE_JSON_MAX_BYTES, true) &&
      validJsonTree(item, depth + 1),
  );
}

/** Checks dense plain arrays without reading accessors or serialization hooks. */
function validJsonArray(value: JsonValue[], depth: number): boolean {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Array.prototype && prototype !== null) return false;
  if (
    value.length > SCENE_JSON_MAX_BYTES ||
    !dataProperties(value, true) ||
    Object.getOwnPropertyNames(value).length !== value.length + 1
  )
    return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || !validJsonTree(value[index], depth + 1))
      return false;
  }
  return true;
}

/** Restricts records to plain data properties; class instances and accessors are not JSON. */
function plainRecord(value: JsonValue | undefined): value is JsonObject {
  if (Object(value) !== value) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return dataProperties(Object(value));
}

/** Rejects symbol keys and getters before reading an array or object. */
function dataProperties(
  value: JsonObject | JsonValue[],
  array = false,
): boolean {
  return (
    Object.getOwnPropertySymbols(value).length === 0 &&
    Object.entries(Object.getOwnPropertyDescriptors(value)).every(
      ([key, descriptor]) =>
        "value" in descriptor &&
        (descriptor.enumerable || (array && key === "length")),
    )
  );
}
