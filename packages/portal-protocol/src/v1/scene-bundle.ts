// Scene bundles: the rules for a `setScene` whose source is `entry` + `files`
// (a built web app) instead of one `html` document. The spec is "Scene bundles"
// in portal/specs/Portal.md; the shared vectors in
// portal/specs/scene-wire-vectors.json check them.
//
// Pure and runtime-neutral: the web app, the backend's scene host, and agents
// all import it. Reading a bundle from disk is in `node.ts`. Small text files
// travel inline as `{ text }`; binary files and large text files (the entry
// included) are session files, named by a `files:` reference in `{ file }` and
// resolved at the position of the `setScene`.

import {
  isUploadPath,
  parseFileReference,
  type ResolvedFile,
  resolveFileReference,
} from "./files.ts";
import { SCENE_FILES_URL_FOLDER } from "./scene-file-access.ts";
import {
  SCENE_BUNDLE_MAX_FILES,
  SCENE_ENTRY_FILE_MAX_BYTES,
  SCENE_PATH_MAX_BYTES,
  type SceneLimitOptions,
  sceneSourceLimits,
  validSceneString,
} from "./scene-limits.ts";
import type {
  AgentEvent,
  JsonObject,
  JsonValue,
  SceneBundleFile,
} from "./types.ts";

const encoder = new TextEncoder();

/**
 * The content type of every extension a bundle may use. The extension alone
 * decides what the scene host sends; an agent never supplies a type, so it
 * cannot make the host serve a script as HTML. `html` is valid for the entry
 * only.
 */
export const SCENE_BUNDLE_TYPES: ReadonlyMap<string, string> = new Map([
  ["html", "text/html; charset=utf-8"],
  ["js", "text/javascript; charset=utf-8"],
  ["mjs", "text/javascript; charset=utf-8"],
  ["css", "text/css; charset=utf-8"],
  ["json", "application/json"],
  ["map", "application/json"],
  ["txt", "text/plain; charset=utf-8"],
  ["csv", "text/csv; charset=utf-8"],
  ["svg", "image/svg+xml"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["avif", "image/avif"],
  ["ico", "image/x-icon"],
  ["woff", "font/woff"],
  ["woff2", "font/woff2"],
  ["ttf", "font/ttf"],
  ["otf", "font/otf"],
  ["mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
  ["ogg", "audio/ogg"],
  ["mp4", "video/mp4"],
  ["webm", "video/webm"],
  ["wasm", "application/wasm"],
]);

/** Extensions whose files are text, so a reader sends them as `text`; any
 * other file is published as a session file and sent as `file`. */
const TEXT_EXTENSIONS = new Set([
  "html",
  "js",
  "mjs",
  "css",
  "json",
  "map",
  "txt",
  "csv",
  "svg",
]);

const PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;

/** The lowercase extension of a path's last segment, or undefined. */
function extensionOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? undefined : name.slice(dot + 1).toLowerCase();
}

/** The content type the scene host sends for a bundle path, or undefined
 * when the extension is not in the table. */
export function sceneBundleType(path: string): string | undefined {
  const extension = extensionOf(path);
  return extension === undefined
    ? undefined
    : SCENE_BUNDLE_TYPES.get(extension);
}

/** The types that a browser runs or that can hold script. A scene host never
 * serves the bytes of an upload with one of them (Portal.md, "Session files
 * in a scene"). */
const ACTIVE_TYPES = new Set([
  "text/html",
  "text/javascript",
  "text/css",
  "image/svg+xml",
  "application/wasm",
]);

/**
 * The content type a scene host sends for the bytes of a session file in a
 * scene (Portal.md, "Session files in a scene"): the table type for the
 * extension of `scenePath`, the path that the scene uses (a `file` entry's
 * key, or the `<path>` of a `files/<path>` read). An extension outside the
 * table, and `.html`, give `application/octet-stream`: a host serves the
 * entry, a `file` entry too, as `text/html; charset=utf-8` with the bootstrap
 * in front, not through this function. When `sessionPath` is
 * under `uploads/`, an active type (HTML, script, CSS, SVG, wasm) gives
 * `application/octet-stream` too. The `fileAdded` type never decides.
 */
export function sceneSessionFileType(
  scenePath: string,
  sessionPath: string,
): string {
  const octets = "application/octet-stream";
  const type = sceneBundleType(scenePath);
  if (type === undefined || extensionOf(scenePath) === "html") return octets;
  const base = type.split(";")[0] ?? type;
  return isUploadPath(sessionPath) && ACTIVE_TYPES.has(base) ? octets : type;
}

/** True when a file at this path should be sent as `text`: its extension is
 * a text type. Anything else is a session file sent as `file`. */
export function isSceneBundleTextPath(path: string): boolean {
  const extension = extensionOf(path);
  return extension !== undefined && TEXT_EXTENSIONS.has(extension);
}

/**
 * True for a valid bundle path: 1–256 bytes of `[A-Za-z0-9._-]` segments
 * joined by `/`, no empty, `.`, or `..` segment, a first segment other than
 * `files` (reserved for declared file access), and an extension from
 * `SCENE_BUNDLE_TYPES`. Without `%` or a backslash, each URL path names at most
 * one file, so the scene host can look a request up by its raw path.
 */
export function validSceneBundlePath(path: string): boolean {
  if (path.length === 0 || path.length > SCENE_PATH_MAX_BYTES) return false;
  const segments = path.split("/");
  if (segments[0] === SCENE_FILES_URL_FOLDER) return false;
  if (
    !segments.every(
      (segment) =>
        PATH_SEGMENT.test(segment) && segment !== "." && segment !== "..",
    )
  )
    return false;
  return sceneBundleType(path) !== undefined;
}

/** How `parseSceneBundle` reads a bundle. */
export interface SceneBundleParseOptions extends SceneLimitOptions {
  /** True for a bundle of a stored log, which may hold an old `{ base64 }`
   * entry (Portal.md, "Old `{ base64 }` entries") and is checked against
   * the `SCENE_STORED_*` limits ("Scene limits", "Stored logs"). A host
   * refuses an installation with a `{ base64 }` entry with
   * `bundle-unsupported`. Default false: a new event, with the current
   * limits and no `{ base64 }` entry. */
  stored?: boolean;
}

/** One file without extension fields and the UTF-8 size of its text (0 for
 * a `file` entry), or undefined when the file is malformed: not exactly one
 * of `text` and `file`, text that is not a bounded scene string, or a `file`
 * that is not a valid `files:` reference. Other keys are ignored. With
 * `stored`, an object with a string `base64` and neither `text` nor `file`
 * is kept as an old entry. */
function parseSceneBundleFile(
  file: JsonValue | SceneBundleFile | undefined,
  options: SceneBundleParseOptions = {},
): { file: SceneBundleFile; size: number } | undefined {
  if (!isPlainObject(file)) return undefined;
  const { text, file: reference } = file;
  if (
    options.stored === true &&
    text === undefined &&
    reference === undefined &&
    "base64" in file &&
    String(file.base64) === file.base64
  )
    return { file: { base64: file.base64 }, size: 0 };
  if ((text === undefined) === (reference === undefined)) return undefined;
  if (text !== undefined) {
    return validSceneString(text, sceneSourceLimits(options).bundleBytes, true)
      ? { file: { text }, size: encoder.encode(text).byteLength }
      : undefined;
  }
  if (
    String(reference) !== reference ||
    parseFileReference(reference) === undefined
  )
    return undefined;
  return { file: { file: reference }, size: 0 };
}

/**
 * Validates a bundle and returns its files without extension fields, or
 * undefined. Checks every rule in "Scene bundles": the entry (a lowercase
 * `.html` path whose file is `text`, or a `file` whose reference does not
 * decode under `uploads/`, whatever `fileAccess` holds), each path and file,
 * the file count, the total of the `text` entries, and the wire size of
 * `files` (measured on the value as received, so an unknown field counts
 * too). With `stored`, the text and wire limits are the `SCENE_STORED_*`
 * ones. A `file` entry's reference is checked for its form only;
 * `resolveSceneBundle` resolves it against the log and bounds the entry's
 * version.
 */
export function parseSceneBundle(
  entry: JsonValue | undefined,
  files: JsonValue | Record<string, SceneBundleFile> | undefined,
  options: SceneBundleParseOptions = {},
): Record<string, SceneBundleFile> | undefined {
  if (String(entry) !== entry || !isPlainObject(files)) return undefined;
  const limits = sceneSourceLimits(options);
  const paths = Object.keys(files);
  if (paths.length === 0 || paths.length > SCENE_BUNDLE_MAX_FILES)
    return undefined;
  if (encoder.encode(JSON.stringify(files)).byteLength > limits.filesWireBytes)
    return undefined;
  const parsed: Record<string, SceneBundleFile> = {};
  let total = 0;
  for (const path of paths) {
    const file = parseSceneBundleFile(files[path], options);
    if (file === undefined || !validSceneBundlePath(path)) return undefined;
    if (extensionOf(path) === "html" && path !== entry) return undefined;
    total += file.size;
    parsed[path] = file.file;
  }
  const entryFile = parsed[entry];
  if (
    total > limits.bundleBytes ||
    entryFile === undefined ||
    !validEntryFile(entryFile) ||
    !entry.endsWith(".html")
  )
    return undefined;
  return parsed;
}

/** True for a file the entry may be: `text`, or a `file` whose reference
 * does not decode to a path under `uploads/`. The entry is served as HTML,
 * and a host never serves an upload with an active type, so `fileAccess`
 * cannot admit an upload here (Portal.md, "Scene bundles"). */
function validEntryFile(file: SceneBundleFile): boolean {
  if (file.text !== undefined) return true;
  if (file.file === undefined) return false;
  const reference = parseFileReference(file.file);
  return reference !== undefined && !isUploadPath(reference.path);
}

/** True for a plain object: the shape of `files` and of each file. */
function isPlainObject<T extends JsonValue | SceneBundleFile | undefined>(
  value: T | Record<string, SceneBundleFile>,
): value is Extract<T, JsonObject> | Record<string, SceneBundleFile> {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/** The UTF-8 bytes of a valid bundle's `text` entries: what
 * `SCENE_BUNDLE_MAX_BYTES` bounds. `file` entries add nothing here, the
 * entry included when it is a `file` entry. */
export function sceneBundleBytes(
  files: Record<string, SceneBundleFile>,
): number {
  return Object.values(files).reduce(
    (sum, file) =>
      sum + (parseSceneBundleFile(file, { stored: true })?.size ?? 0),
    0,
  );
}

/** The bytes of a `text` entry as the scene host serves them, or undefined
 * for a `file` entry, whose bytes come from the session's files (the version
 * that `resolveSceneBundle` names). */
export function sceneBundleFileContent(
  file: SceneBundleFile,
): Uint8Array | undefined {
  return file.text === undefined ? undefined : encoder.encode(file.text);
}

/** A bundle whose `file` entries are resolved: for each such path, the
 * session file version a host serves for it. */
export interface ResolvedSceneBundle {
  /** Bundle path to the version of each `file` entry, the entry included
   * when it is a `file` entry. */
  files: Record<string, ResolvedFile>;
  /** The size an approval question shows: the `text` bytes plus the `size`
   * of each resolved version, the entry included. */
  totalBytes: number;
}

/**
 * Resolves every `file` entry of a valid bundle at the position of its
 * `setScene` (`sequence`, the event's own sequence), against the session's
 * log. Returns undefined when any entry does not resolve, when the entry is
 * a `file` entry whose version is larger than `SCENE_ENTRY_FILE_MAX_BYTES`,
 * or when it holds an old `{ base64 }` entry of a stored log: a host then
 * refuses the installation with `sceneRejected` reason `bundle-unsupported`,
 * without asking the user. The entry is the bundle's one `.html` path (a
 * valid bundle allows `.html` for the entry only). `base` is as for
 * `resolveFileReference`.
 */
export function resolveSceneBundle(
  bundle: Record<string, SceneBundleFile>,
  log: readonly AgentEvent[],
  sequence: number,
  base: readonly ResolvedFile[] = [],
): ResolvedSceneBundle | undefined {
  const resolved: ResolvedSceneBundle = {
    files: {},
    totalBytes: sceneBundleBytes(bundle),
  };
  for (const [path, file] of Object.entries(bundle)) {
    if (file.base64 !== undefined) return undefined;
    if (file.file === undefined) continue;
    const version = resolveFileReference(log, sequence, file.file, base);
    if (version === null) return undefined;
    if (
      extensionOf(path) === "html" &&
      version.size > SCENE_ENTRY_FILE_MAX_BYTES
    )
      return undefined;
    resolved.files[path] = version;
    resolved.totalBytes += version.size;
  }
  return resolved;
}
