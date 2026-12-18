// Session files: the path rule, the `files:` reference, and its resolution by
// position in the log (Portal.md, "Files"). The shared vectors in
// portal/specs/file-reference-vectors.json check them.
//
// Pure and runtime-neutral: clients resolve references to show files, agents
// resolve them to refuse a command with a broken attachment, and scene hosts
// resolve the `{ file }` entries of a bundle. Storage of the bytes is in
// file-store.ts (portable interface) and node.ts (a disk store).

import { isWellFormedUnicode } from "./checkpoint-limits.ts";
import type {
  AgentEvent,
  ContentBlock,
  FileListEntry,
  ResourceBlock,
  Sender,
} from "./types.ts";

/** Longest file path, in UTF-8 bytes. */
export const FILE_PATH_MAX_BYTES = 1024;

/** The first segment of every user upload (Portal.md, "File paths"). */
export const UPLOADS_FOLDER = "uploads";

/** The scheme of a file reference, with its colon. Lowercase only. */
export const FILE_REFERENCE_SCHEME = "files:";

const encoder = new TextEncoder();

/** One `pchar` of RFC 3986 or a `%XX` escape: what the encoded path of a
 * reference may hold, `/` included. */
const ENCODED_PATH = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})+$/;

/** The only query a reference may carry: a version pin. */
const PIN_QUERY = /^sha256=[0-9a-f]{64}$/;

/** 64 lowercase hexadecimal digits. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** `type/subtype`, each part one or more RFC 9110 `tchar`. */
const MEDIA_TYPE =
  /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+\/[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * True for a media type of the form `type/subtype` (Portal.md, "File
 * events"): exactly one `/`, and each part one or more RFC 9110 token
 * characters, so no space, no parameter, and no second `/`. The one rule for
 * a `fileAdded` type, an upload's `Content-Type`, and an agent's own publish.
 */
export function isMediaType(value: string): boolean {
  return MEDIA_TYPE.test(value);
}

/** True for a character of Unicode general category Cc: a C0 control, DEL,
 * or a C1 control. */
export function isControlCharacter(char: string): boolean {
  const code = char.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** True for 64 lowercase hexadecimal digits: the form of every `sha256`. */
export function isSha256Hex(value: string): boolean {
  return SHA256_HEX.test(value);
}

/**
 * True for a valid file path (Portal.md, "File paths"): 1–1,024 bytes of
 * well-formed UTF-8 segments joined by `/`, no segment empty, `.`, or `..`,
 * and no `\` or control character. Paths are compared as bytes; nothing is
 * normalized.
 */
export function validFilePath(path: string): boolean {
  if (path.length === 0 || !isWellFormedUnicode(path)) return false;
  if (encoder.encode(path).byteLength > FILE_PATH_MAX_BYTES) return false;
  if (path.includes("\\") || [...path].some(isControlCharacter)) return false;
  return path
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** True when a valid path is in the upload folder: its first segment is
 * exactly `uploads`. */
export function isUploadPath(path: string): boolean {
  return path.startsWith(`${UPLOADS_FOLDER}/`);
}

/** A parsed `files:` reference: the decoded path and an optional pin. */
export interface FileReference {
  path: string;
  /** The version pin, when the reference names one version. */
  sha256?: string;
}

/**
 * Percent-decodes one encoded path segment to a string. Undefined when an
 * escape is malformed, the bytes are not UTF-8, or the decoded segment holds a
 * `/` (an encoded slash would join two segments).
 */
function decodeSegment(segment: string): string | undefined {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.includes("/") ? undefined : decoded;
  } catch {
    return undefined;
  }
}

/**
 * Decodes an encoded path, `/`-separated with each segment percent-encoded,
 * to a valid file path. It does not check which characters are raw, so a file
 * route or a scene host can use it on a URL path, which a browser may send
 * with more characters raw than a reference allows. Undefined when a segment
 * does not decode or the result is not a valid path.
 */
export function decodeFilePath(encoded: string): string | undefined {
  const segments: string[] = [];
  for (const segment of encoded.split("/")) {
    const decoded = decodeSegment(segment);
    if (decoded === undefined) return undefined;
    segments.push(decoded);
  }
  const path = segments.join("/");
  return validFilePath(path) ? path : undefined;
}

/**
 * Encodes a valid path in the canonical form: each byte of a segment's UTF-8
 * that is not `A-Z a-z 0-9 - . _ ~` becomes `%` and two uppercase hex digits.
 * The same text is the path of a file route and the `files/<path>` URL path
 * inside a scene. Throws on a path that is not valid.
 */
export function encodeFilePath(path: string): string {
  if (!validFilePath(path)) throw new TypeError("not a valid file path");
  return path
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");
}

/**
 * Parses a `files:` reference by the steps of Portal.md ("The `files:`
 * reference"), or returns undefined for any text that is not one: another
 * scheme or case, an authority (`files://`), a raw character outside `pchar`,
 * a bad escape, bytes that are not UTF-8, an encoded `/`, a path that breaks
 * the path rule, or a query other than one lowercase `sha256` pin.
 */
export function parseFileReference(text: string): FileReference | undefined {
  if (!text.startsWith(FILE_REFERENCE_SCHEME)) return undefined;
  const rest = text.slice(FILE_REFERENCE_SCHEME.length);
  const question = rest.indexOf("?");
  const encoded = question < 0 ? rest : rest.slice(0, question);
  if (!ENCODED_PATH.test(encoded)) return undefined;
  const path = decodeFilePath(encoded);
  if (path === undefined) return undefined;
  if (question < 0) return { path };
  const query = rest.slice(question + 1);
  if (!PIN_QUERY.test(query)) return undefined;
  return { path, sha256: query.slice("sha256=".length) };
}

/**
 * Writes the canonical reference for a path and an optional pin. Throws when
 * the path is not valid or the pin is not 64 lowercase hex digits.
 */
export function formatFileReference(path: string, sha256?: string): string {
  const base = `${FILE_REFERENCE_SCHEME}${encodeFilePath(path)}`;
  if (sha256 === undefined) return base;
  if (!isSha256Hex(sha256)) throw new TypeError("not a lowercase SHA-256");
  return `${base}?sha256=${sha256}`;
}

/** One reference that `findFileReferences` found in plain text. */
export interface TextFileReference extends FileReference {
  /** The reference as it is in the text, for example `files:a.png`. */
  text: string;
  /** Where `text` starts in the searched text, in UTF-16 code units. */
  index: number;
}

/** A character that `files:` may not follow: one more scheme character
 * (ASCII letter, digit, `+`, `-`, `.`) would make a longer scheme name. */
const SCHEME_CHARACTER = /[A-Za-z0-9+\-.]/;

/** One character that a reference in plain text may hold: those of an
 * encoded path, `%`, and `?`. */
const REFERENCE_CHARACTER = /[A-Za-z0-9\-._~!$&'()*+,;=:@/%?]/;

/** Sentence punctuation that ends a reference in plain text. */
const TRAILING_PUNCTUATION = new Set([".", ",", ":", ";", "!", "?", "'", "*"]);

/** Drops the trailing sentence punctuation of a candidate reference, and a
 * trailing `)` that has no `(` to match (Portal.md, "References in plain
 * text", step 3). It counts the parentheses once and keeps the counts as it
 * drops characters, so the work is linear in the length of the candidate. */
function trimReference(candidate: string): string {
  let opens = 0;
  let closes = 0;
  for (const char of candidate) {
    if (char === "(") opens += 1;
    else if (char === ")") closes += 1;
  }
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1] ?? "";
    const unbalanced = last === ")" && closes > opens;
    if (!TRAILING_PUNCTUATION.has(last) && !unbalanced) break;
    if (last === ")") closes -= 1;
    end -= 1;
  }
  return candidate.slice(0, end);
}

/**
 * Finds the `files:` references in plain text, such as a user's prompt, by
 * the steps of Portal.md ("References in plain text"): a reference starts
 * at `files:` that does not continue a longer scheme name, runs while the
 * characters may be part of a reference, and loses trailing sentence
 * punctuation. Text that is then not a valid reference holds none there.
 * Returns the references in order. The `textReferences` vectors check the
 * steps.
 */
export function findFileReferences(text: string): TextFileReference[] {
  const found: TextFileReference[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(FILE_REFERENCE_SCHEME, from);
    if (start < 0) return found;
    const before = start === 0 ? "" : (text[start - 1] ?? "");
    let end = start + FILE_REFERENCE_SCHEME.length;
    if (SCHEME_CHARACTER.test(before)) {
      from = end;
      continue;
    }
    while (end < text.length && REFERENCE_CHARACTER.test(text[end] ?? ""))
      end += 1;
    const candidate = trimReference(text.slice(start, end));
    const parsed = parseFileReference(candidate);
    if (parsed !== undefined)
      found.push({ ...parsed, text: candidate, index: start });
    from = end;
  }
}

/** Longest upload segment, in UTF-8 bytes: the longest file name that common
 * file systems hold (Portal.md, "Upload names"). */
export const UPLOAD_NAME_MAX_BYTES = 255;

/** Longest extension, from its `.`, that a cut keeps, in UTF-8 bytes. */
const UPLOAD_EXTENSION_MAX_BYTES = 32;

/** What the query of an upload gives: `valid: false` for a malformed query
 * (`400 invalid-request`), else the segment, or null when the name gives
 * none and the agent chooses one. */
export type UploadNameSegment =
  | { valid: false }
  | { valid: true; segment: string | null };

/** Percent-decodes a query value to bytes (RFC 3986, section 2.1): `%` and
 * two hex digits is one byte, any other character is its own UTF-8, and `+`
 * stays a plus sign. Undefined for a `%` without two hex digits. */
function percentDecodeBytes(value: string): Uint8Array | undefined {
  const bytes: number[] = [];
  for (let index = 0; index < value.length; ) {
    if (value[index] === "%") {
      const hex = value.slice(index + 1, index + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return undefined;
      bytes.push(Number.parseInt(hex, 16));
      index += 3;
      continue;
    }
    const char = String.fromCodePoint(value.codePointAt(index) ?? 0);
    bytes.push(...encoder.encode(char));
    index += char.length;
  }
  return Uint8Array.from(bytes);
}

/** Removes whole characters from the end of `text` until its UTF-8 is at
 * most `maxBytes`. */
export function cutToBytes(text: string, maxBytes: number): string {
  const chars = [...text];
  let bytes = encoder.encode(text).byteLength;
  while (bytes > maxBytes) bytes -= encoder.encode(chars.pop() ?? "").length;
  return chars.join("");
}

/** Cuts a name to at most `maxBytes` (step 4 of "Upload names"): from the
 * end of the part before the last `.` when there is a `.` after the first
 * character and the part from it is at most 32 bytes, else from the end of
 * the whole name. */
export function cutUploadName(
  name: string,
  maxBytes = UPLOAD_NAME_MAX_BYTES,
): string {
  if (encoder.encode(name).byteLength <= maxBytes) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot) : "";
  const extensionBytes = encoder.encode(extension).byteLength;
  if (extension === "" || extensionBytes > UPLOAD_EXTENSION_MAX_BYTES)
    return cutToBytes(name, maxBytes);
  return cutToBytes(name.slice(0, dot), maxBytes - extensionBytes) + extension;
}

/**
 * Makes the last segment of an upload's path from the query of the upload
 * request (without the `?`), by the steps of Portal.md ("Upload names"):
 * the only parameter is `name`, at most once; its value is percent-decoded to
 * UTF-8 (`+` is a plus sign); only the text after the last `/` or `\` is
 * kept; control characters, then spaces at both ends, are removed; the text
 * is cut to 255 bytes; and an empty, `.`, or `..` result gives no segment.
 * The `uploadNames` vectors pin these rules.
 */
export function uploadNameSegment(query: string): UploadNameSegment {
  let raw: string | undefined;
  for (const part of query === "" ? [] : query.split("&")) {
    const equals = part.indexOf("=");
    const key = equals < 0 ? part : part.slice(0, equals);
    if (key !== "name" || raw !== undefined) return { valid: false };
    raw = equals < 0 ? "" : part.slice(equals + 1);
  }
  if (raw === undefined) return { valid: true, segment: null };
  const bytes = percentDecodeBytes(raw);
  if (bytes === undefined) return { valid: false };
  let name: string;
  try {
    name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return { valid: false };
  }
  const last = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  const kept = [...name.slice(last + 1)]
    .filter((char) => !isControlCharacter(char))
    .join("")
    .replace(/^ +| +$/g, "");
  const segment = cutUploadName(kept);
  const none = segment === "" || segment === "." || segment === "..";
  return { valid: true, segment: none ? null : segment };
}

/** One version of a session file: the payload of the `fileAdded` event that
 * announced it, with its envelope's `sequence` and, when present, `sender`. */
export interface ResolvedFile {
  path: string;
  sha256: string;
  size: number;
  mimeType: string;
  /** The sequence of the announcing `fileAdded` event. */
  sequence: number;
  sender?: Sender;
}

/** The version a `fileAdded` event announces, or undefined for any other
 * event. */
function announcedVersion(event: AgentEvent): ResolvedFile | undefined {
  const payload = event.payload;
  if (payload.type !== "fileAdded" || event.sequence === undefined)
    return undefined;
  const version: ResolvedFile = {
    path: payload.path,
    sha256: payload.sha256,
    size: payload.size,
    mimeType: payload.mimeType,
    sequence: event.sequence,
  };
  if (event.sender !== undefined) version.sender = event.sender;
  return version;
}

/**
 * What a log says about one path before a position: the versions announced
 * after its last removal (`live`, in log order), and every version and
 * whether the path was ever announced (`announced`), which tells a removed
 * file (`410`) from an unknown one (`404`).
 */
export interface FileHistory {
  live: ResolvedFile[];
  announced: boolean;
  announcedVersions: Set<string>;
}

/**
 * Folds the file events of `log` before `before` (a sequence; all events when
 * absent) for one path. `base` holds versions that come before the log, such
 * as the current files that a checkpoint recorded for a cut seed.
 */
export function fileHistory(
  log: readonly AgentEvent[],
  path: string,
  before = Number.POSITIVE_INFINITY,
  base: readonly ResolvedFile[] = [],
): FileHistory {
  const live = base.filter((version) => version.path === path);
  const history: FileHistory = {
    live,
    announced: live.length > 0,
    announcedVersions: new Set(live.map((version) => version.sha256)),
  };
  for (const event of log) {
    if (event.sequence === undefined || event.sequence >= before) continue;
    const payload = event.payload;
    if (payload.type === "fileRemoved" && payload.path === path) {
      history.live = [];
      continue;
    }
    const version = announcedVersion(event);
    if (version === undefined || version.path !== path) continue;
    history.live.push(version);
    history.announced = true;
    history.announcedVersions.add(version.sha256);
  }
  return history;
}

/** True when a reference argument is unparsed text. */
function isReferenceText(value: string | FileReference): value is string {
  return String(value) === value;
}

/**
 * Resolves a reference for a holding event at `sequence` (Portal.md,
 * "Resolution"): only events with a lower sequence count, and only the
 * `fileAdded` events after the path's last `fileRemoved`. Without a pin the
 * last such version wins; with one, the last whose `sha256` equals it.
 * Returns null for a broken reference and for text that is not a reference.
 * For a command that is not yet accepted, pass the sequence its echo would
 * get (the log's last sequence plus one). `base` is as for `fileHistory`.
 */
export function resolveFileReference(
  log: readonly AgentEvent[],
  sequence: number,
  reference: string | FileReference,
  base: readonly ResolvedFile[] = [],
): ResolvedFile | null {
  const parsed = isReferenceText(reference)
    ? parseFileReference(reference)
    : reference;
  if (parsed === undefined) return null;
  const { live } = fileHistory(log, parsed.path, sequence, base);
  return latestVersion(live, parsed.sha256) ?? null;
}

/** The last version in `versions` (log order), or the last whose `sha256`
 * equals `sha256` when one is given. */
export function latestVersion(
  versions: readonly ResolvedFile[],
  sha256?: string,
): ResolvedFile | undefined {
  for (let index = versions.length - 1; index >= 0; index -= 1) {
    const version = versions[index];
    if (version === undefined) continue;
    if (sha256 === undefined || version.sha256 === sha256) return version;
  }
  return undefined;
}

/** The sender of a file list entry whose event has none: an output event
 * without a sender is the agent's (Portal.md, "Senders"). */
const AGENT_SENDER: Sender = { kind: "agent" };

/**
 * The current version of every path at the end of `log` (after `base`), as
 * the list route reports them: in ascending byte order of path. `createdAt`
 * is the announcing event's, when it has one, and `sender` is always set
 * (`agent` when the event has none).
 */
export function currentFiles(
  log: readonly AgentEvent[],
  base: readonly ResolvedFile[] = [],
): FileListEntry[] {
  const current = new Map<string, FileListEntry>();
  for (const version of base)
    current.set(version.path, { ...version, sender: senderOf(version) });
  for (const event of log) {
    const payload = event.payload;
    if (payload.type === "fileRemoved") current.delete(payload.path);
    const version = announcedVersion(event);
    if (version === undefined) continue;
    const entry: FileListEntry = { ...version, sender: senderOf(version) };
    if (event.createdAt !== undefined) entry.createdAt = event.createdAt;
    current.set(version.path, entry);
  }
  return [...current.values()].sort((left, right) =>
    compareFilePaths(left.path, right.path),
  );
}

/** A version's sender, or `agent` when it has none. */
function senderOf(version: ResolvedFile): Sender {
  return version.sender ?? AGENT_SENDER;
}

/**
 * Every version that a later reference can resolve to at the end of `log`
 * (after `base`): for each path with a current file, each `sha256` announced
 * since the path's last removal, with the facts of the last `fileAdded` that
 * announced it (Portal.md, "Resolution"). In path order, then in sequence
 * order, so the last entry of a path is its current version. This is the
 * file state of a checkpoint: an engine restored from a cut seed resolves
 * every later reference, a pin to an older version included, as an engine
 * that holds the whole log does.
 */
export function referableFileVersions(
  log: readonly AgentEvent[],
  base: readonly FileListEntry[] = [],
): FileListEntry[] {
  const paths = new Map<string, Map<string, FileListEntry>>();
  const add = (entry: FileListEntry) => {
    const versions = paths.get(entry.path) ?? new Map();
    // Delete first, so a hash announced again moves to the end.
    versions.delete(entry.sha256);
    versions.set(entry.sha256, entry);
    paths.set(entry.path, versions);
  };
  for (const entry of [...base].sort((a, b) => a.sequence - b.sequence))
    add({ ...entry, sender: entry.sender ?? AGENT_SENDER });
  for (const event of log) {
    const payload = event.payload;
    if (payload.type === "fileRemoved") paths.delete(payload.path);
    const version = announcedVersion(event);
    if (version === undefined) continue;
    const entry: FileListEntry = { ...version, sender: senderOf(version) };
    if (event.createdAt !== undefined) entry.createdAt = event.createdAt;
    add(entry);
  }
  return [...paths.entries()]
    .sort(([left], [right]) => compareFilePaths(left, right))
    .flatMap(([, versions]) => [...versions.values()]);
}

/**
 * The SHA-256 of every version that a reference can still resolve to at the
 * end of `log` (after `base`): each version announced after its path's last
 * removal. An agent keeps these bytes, and may delete any others.
 */
export function liveFileVersions(
  log: readonly AgentEvent[],
  base: readonly ResolvedFile[] = [],
): Set<string> {
  const live = new Map<string, string[]>();
  for (const version of base)
    live.set(version.path, [...(live.get(version.path) ?? []), version.sha256]);
  for (const event of log) {
    const payload = event.payload;
    if (payload.type === "fileRemoved") live.delete(payload.path);
    if (payload.type === "fileAdded")
      live.set(payload.path, [
        ...(live.get(payload.path) ?? []),
        payload.sha256,
      ]);
  }
  return new Set([...live.values()].flat());
}

/** One file event of a path, in log order: a version, or a removal. */
type PathEvent =
  | { sequence: number; version: ResolvedFile }
  | { sequence: number; version?: undefined };

/**
 * Resolves many references against one log in linear time overall: it reads
 * the log once and indexes the file events by path, so each resolution reads
 * only the events of its own path. For a reader that resolves every prompt of
 * a log, such as the transcript projection. The results are those of
 * `resolveFileReference`.
 */
export class FileResolver {
  readonly #paths = new Map<string, PathEvent[]>();
  /** The base versions by path, each list in the order of `base`. */
  readonly #base = new Map<string, ResolvedFile[]>();

  /** Indexes the file events of `log` and the versions of `base` (as for
   * `fileHistory`) by path, so `live` does not scan `base` per path. */
  constructor(log: readonly AgentEvent[], base: readonly ResolvedFile[] = []) {
    for (const version of base) {
      const { path } = version;
      const versions = this.#base.get(path);
      if (versions === undefined) this.#base.set(path, [version]);
      else versions.push(version);
    }
    for (const event of log) {
      const payload = event.payload;
      if (event.sequence === undefined) continue;
      if (payload.type === "fileRemoved")
        this.#events(payload.path).push({ sequence: event.sequence });
      const version = announcedVersion(event);
      if (version !== undefined)
        this.#events(version.path).push({ sequence: event.sequence, version });
    }
  }

  /** The indexed events of one path, created on first use. */
  #events(path: string): PathEvent[] {
    let events = this.#paths.get(path);
    if (events === undefined) {
      events = [];
      this.#paths.set(path, events);
    }
    return events;
  }

  /** Resolves a reference for a holding event at `sequence`, as
   * `resolveFileReference` does. */
  resolve(
    sequence: number,
    reference: string | FileReference,
  ): ResolvedFile | null {
    const parsed = isReferenceText(reference)
      ? parseFileReference(reference)
      : reference;
    if (parsed === undefined) return null;
    return (
      latestVersion(this.live(sequence, parsed.path), parsed.sha256) ?? null
    );
  }

  /** The versions of `path` that a holding event at `sequence` can resolve
   * to: those announced after its last removal, in log order. */
  live(sequence: number, path: string): ResolvedFile[] {
    let live = [...(this.#base.get(path) ?? [])];
    for (const event of this.#paths.get(path) ?? []) {
      if (event.sequence >= sequence) continue;
      if (event.version === undefined) live = [];
      else live.push(event.version);
    }
    return live;
  }
}

/**
 * The first of `references` (unparsed text) that does not resolve for a
 * holding event at `sequence`, or undefined when all do. `base` is as for
 * `fileHistory`. It indexes `log` once, and finds the live versions of each
 * path once, so a command with many references, repeats or pins included,
 * costs the length of the log plus their number, not their product.
 */
export function firstBrokenReference(
  log: readonly AgentEvent[],
  sequence: number,
  references: readonly string[],
  base: readonly ResolvedFile[] = [],
): string | undefined {
  // No reference, nothing to resolve: skip the scan of the log.
  if (references.length === 0) return undefined;
  const resolver = new FileResolver(log, base);
  const liveHashes = new Map<string, Set<string>>();
  for (const text of new Set(references)) {
    const parsed = parseFileReference(text);
    if (parsed === undefined) return text;
    let hashes = liveHashes.get(parsed.path);
    if (hashes === undefined) {
      hashes = new Set(
        resolver.live(sequence, parsed.path).map((version) => version.sha256),
      );
      liveHashes.set(parsed.path, hashes);
    }
    if (hashes.size === 0) return text;
    if (parsed.sha256 !== undefined && !hashes.has(parsed.sha256)) return text;
  }
  return undefined;
}

/** Orders two paths by their UTF-8 bytes, as the list route sorts them. */
export function compareFilePaths(left: string, right: string): number {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

/** A `resource` block that attaches a session file: its `uri` is the
 * canonical reference, and `mimeType` the writer's hint. */
export function fileResource(
  path: string,
  options: { sha256?: string; mimeType?: string } = {},
): ResourceBlock {
  const block: ResourceBlock = {
    type: "resource",
    uri: formatFileReference(path, options.sha256),
  };
  if (options.mimeType !== undefined) block.mimeType = options.mimeType;
  return block;
}

/**
 * The file references among content blocks: the `uri` of each `resource`
 * block that starts with `files:`. A `text` block's Markdown is not read: a
 * broken link in text is not an error.
 */
export function resourceFileReferences(
  content: readonly ContentBlock[],
): string[] {
  return content.flatMap((block) =>
    block.type === "resource" && block.uri.startsWith(FILE_REFERENCE_SCHEME)
      ? [block.uri]
      : [],
  );
}

/** The media types that a host may guess from a file extension when the
 * writer gives none. */
const EXTENSION_TYPES: ReadonlyMap<string, string> = new Map([
  ["txt", "text/plain"],
  ["md", "text/markdown"],
  ["csv", "text/csv"],
  ["json", "application/json"],
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["avif", "image/avif"],
  ["svg", "image/svg+xml"],
  ["mp3", "audio/mpeg"],
  ["wav", "audio/wav"],
  ["ogg", "audio/ogg"],
  ["mp4", "video/mp4"],
  ["webm", "video/webm"],
  ["mov", "video/quicktime"],
  ["zip", "application/zip"],
  ["html", "text/html"],
  ["js", "text/javascript"],
  ["css", "text/css"],
  ["woff2", "font/woff2"],
  ["wasm", "application/wasm"],
]);

/** A media type for a path from its extension (compared without case), or
 * `application/octet-stream`. A guess, for a writer that has no type. */
export function fileTypeFromPath(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  return (
    EXTENSION_TYPES.get(name.slice(dot + 1).toLowerCase()) ??
    "application/octet-stream"
  );
}
