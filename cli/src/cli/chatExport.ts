// Reading a chat export for `aex run --from-export`, and putting it back.
//
// A host can export one chat as a gzipped tar:
//
//   events.jsonl          the chat's durable event log, one event per line
//   state-manifest.json   [{ path, size, sha256, mode }] for the state files;
//                         `mode` ("file" or "exec") is the only place a
//                         file's exec bit survives (tar entries are all 0644)
//   state/<path>          the agent's STATE_ROOT files
//   files/<path>          the chat's session files (FILES_ROOT): uploads
//                         under files/uploads/, the agent's own files
//                         elsewhere
//   artifacts/<path>      the same folder under its old name, from a host
//                         that predates session files; a files/ entry wins
//                         over an artifacts/ entry at the same path
//
// The archive is untrusted input. It is read in memory on the host
// (tar-stream parses the tar), before anything boots: only regular files and
// folders are accepted, every path must stay inside its folder, the state
// files must match the manifest, and the event log must be in sequence
// order. Anything else refuses the whole export. The files are then written
// into the guest from memory, and no path ever goes into a shell command.
//
// The run then hydrates the agent with the whole log (Portal.md,
// "Hydration"), under the export's own session id, so the agent resumes the
// chat instead of forking it.

import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { hashBytes, isPathSafe } from "@axe-protocol/core";
import {
  type AgentEvent,
  isDurable,
  isJsonObject,
  isJsonString,
  isValidSessionId,
  parseAgentEvent,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { extract } from "tar-stream";
import { cliErrorMessage } from "./rpcClient";
import type { SandboxLike } from "./run";

const gunzipAsync = promisify(gunzip);

/** The state files an export can hold: the default `stateBytes` quota
 * (axe RuntimeMCP.md, `config.files.quotas`). */
const STATE_EXPORT_BYTES = 256 * 1024 * 1024;
/** The session files an export can hold, uploads included: the default
 * `sessionFilesBytes` quota. A host with a larger quota makes larger
 * exports; `--export-max-bytes` (`exportMaxBytes`) raises the cap. */
const SESSION_FILES_EXPORT_BYTES = 1024 * 1024 * 1024;
/** Room for the event log, the manifest, and a tar header and padding per
 * file. */
const EXPORT_OVERHEAD_BYTES = 128 * 1024 * 1024;

/**
 * The most bytes the unpacked tar may hold: the state files, the session
 * files (exports carry uploads now), and the overhead. It stops a gzip bomb
 * before it fills memory.
 */
export const MAX_TAR_BYTES =
  STATE_EXPORT_BYTES + SESSION_FILES_EXPORT_BYTES + EXPORT_OVERHEAD_BYTES;

/** The binary units that `exportMaxBytes` takes after a number. */
const SIZE_UNITS = new Map([
  ["", 1],
  ["kib", 1024],
  ["mib", 1024 * 1024],
  ["gib", 1024 * 1024 * 1024],
]);

/**
 * The cap on an unpacked export from `--export-max-bytes` (or the
 * `AEX_EXPORT_MAX_BYTES` environment variable): a whole number of bytes,
 * or one with `KiB`, `MiB`, or `GiB` after it, such as `4GiB`. Without a
 * value, the cap is {@link MAX_TAR_BYTES}, which fits the default quotas.
 * Throws for a value that is not a size.
 */
export function exportMaxBytes(value: string | undefined): number {
  const text = value?.trim() ?? "";
  if (text === "") return MAX_TAR_BYTES;
  const match = /^(\d+)\s*([KMG]iB)?$/i.exec(text);
  const unit = SIZE_UNITS.get((match?.[2] ?? "").toLowerCase());
  const bytes = Number(match?.[1]) * (unit ?? Number.NaN);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error(
      `--export-max-bytes must be a size such as 2147483648 or 4GiB, not ${JSON.stringify(text)}`,
    );
  }
  return bytes;
}

/** The longest path, and path segment, a state or session file path may have. */
const MAX_PATH_BYTES = 1024;
const MAX_SEGMENT_BYTES = 255;

/** Where the exec list goes in the guest, beside (not inside) the folders. */
const GUEST_EXEC_LIST = "/tmp/aex-export-exec.nul";

/** One file of the export. */
export interface ExportFile {
  /** The path inside its folder (STATE_ROOT or FILES_ROOT). */
  path: string;
  data: Uint8Array;
  /** True when the file was executable (state files only). */
  exec: boolean;
}

/** A read and checked export, ready to write into the guest and hydrate. */
export interface ChatExport {
  /** The session id of the exported log, kept on resume. */
  sessionId: string;
  /** The whole durable log: the hydration seed. */
  events: AgentEvent[];
  state: ExportFile[];
  /** The session files, written into FILES_ROOT. */
  files: ExportFile[];
  /** Session files left out because their path clashed with another one. */
  skippedFiles: number;
}

/** An export problem, phrased for the person who passed the file. */
function refused(reason: string): Error {
  return new Error(`chat export: ${reason}`);
}

/** One tar entry: tar-stream's type ("file", "symlink", …) and its bytes. */
interface TarEntry {
  path: string;
  type: string;
  data: Uint8Array;
}

/** Reads every entry of a tar with its bytes. */
async function readTar(tar: Uint8Array): Promise<TarEntry[]> {
  const entries: TarEntry[] = [];
  const reader = extract();
  reader.end(tar);
  try {
    for await (const entry of reader) {
      entries.push({
        path: entry.header.name.replace(/\/$/, ""),
        // tar-stream reads an unknown typeflag (GNU sparse, …) as null,
        // which stays a type that sortEntries refuses.
        type: String(entry.header.type),
        data: await buffer(entry),
      });
    }
  } catch (error) {
    throw refused(
      `the archive is not a readable tar (${cliErrorMessage(error)})`,
    );
  }
  return entries;
}

/**
 * True when `path` stays inside its folder: the bundle path rule
 * (`isPathSafe`), plus no `.`, no backslash, and no over-long part.
 */
function isSafeExportPath(path: string): boolean {
  return (
    isPathSafe(path) &&
    path !== "." &&
    !path.includes("\\") &&
    Buffer.byteLength(path) <= MAX_PATH_BYTES &&
    path
      .split("/")
      .every((part) => Buffer.byteLength(part) <= MAX_SEGMENT_BYTES)
  );
}

/** The export's files, sorted into the five kinds of entry. */
interface ExportEntries {
  events?: Uint8Array;
  manifest?: Uint8Array;
  state: Map<string, Uint8Array>;
  files: Map<string, Uint8Array>;
  /** The `artifacts/` folder of an older host: session files too. */
  artifacts: Map<string, Uint8Array>;
}

/**
 * Sorts tar entries by folder. Refuses anything but regular files and
 * folders (links, devices, …), a duplicate path, and an unsafe path.
 */
function sortEntries(entries: readonly TarEntry[]): ExportEntries {
  const sorted: ExportEntries = {
    state: new Map(),
    files: new Map(),
    artifacts: new Map(),
  };
  const seen = new Set<string>();
  for (const { path, type, data } of entries) {
    if (type !== "file" && type !== "directory") {
      throw refused(
        `${JSON.stringify(path)} is not a regular file or a folder (tar type "${type}")`,
      );
    }
    if (seen.has(path)) throw refused(`${JSON.stringify(path)} appears twice`);
    seen.add(path);
    if (type === "file" && path === "events.jsonl") {
      sorted.events = data;
      continue;
    }
    if (type === "file" && path === "state-manifest.json") {
      sorted.manifest = data;
      continue;
    }
    const [top, ...rest] = path.split("/");
    const inner = rest.join("/");
    const folder =
      top === "state"
        ? sorted.state
        : top === "files"
          ? sorted.files
          : top === "artifacts"
            ? sorted.artifacts
            : undefined;
    if (!folder) throw refused(`unexpected entry ${JSON.stringify(path)}`);
    if (type === "directory" && inner === "") continue;
    if (!isSafeExportPath(inner)) {
      throw refused(`${JSON.stringify(path)} is an unsafe path`);
    }
    if (type === "file") folder.set(inner, data);
  }
  return sorted;
}

/**
 * Parses `events.jsonl`: durable events in sequence order, and the session
 * id of the first. The agent checks the log again when it adopts it; this
 * check fails before the boot.
 */
function parseEventLog(bytes: Uint8Array) {
  const events: (AgentEvent & { sequence: number })[] = [];
  const lines = new TextDecoder().decode(bytes).split("\n");
  if (lines.at(-1) === "") lines.pop();
  lines.forEach((line, index) => {
    const where = `events.jsonl line ${index + 1}`;
    const value = parseJsonText(line);
    // A stored log: an old scene keeps the larger stored limits.
    const event =
      value === undefined
        ? undefined
        : parseAgentEvent(value, { stored: true });
    if (event === undefined) throw refused(`${where} is not a Portal event`);
    if (!isDurable(event)) {
      throw refused(`${where}: a durable event needs a sequence`);
    }
    const previous = events.at(-1)?.sequence;
    if (previous !== undefined && event.sequence <= previous) {
      throw refused(
        `${where}: sequence ${event.sequence} is not after ${previous}`,
      );
    }
    events.push(event);
  });
  const sessionId = events[0]?.sessionId;
  if (sessionId === undefined) {
    throw refused(
      "events.jsonl holds no events, so there is no chat to resume",
    );
  }
  if (!isValidSessionId(sessionId)) {
    throw refused(`${JSON.stringify(sessionId)} is not a valid session id`);
  }
  return { sessionId, events };
}

/**
 * Checks the state files against `state-manifest.json`: a list of entries
 * with a known mode, each path once, the same set of paths, and each file's
 * size and digest as recorded. Returns which paths are exec.
 */
function checkState(
  state: ReadonlyMap<string, Uint8Array>,
  manifestBytes: Uint8Array,
): Set<string> {
  const malformed = refused(
    "state-manifest.json is not a list of {path, size, sha256, mode} entries",
  );
  const manifest = parseJsonText(new TextDecoder().decode(manifestBytes));
  if (!Array.isArray(manifest)) throw malformed;
  const exec = new Set<string>();
  const listed = new Set<string>();
  for (const entry of manifest) {
    if (!isJsonObject(entry)) throw malformed;
    const { path, size, sha256, mode } = entry;
    if (!isJsonString(path) || (mode !== "file" && mode !== "exec")) {
      throw malformed;
    }
    if (listed.has(path)) {
      throw refused(`state/${path} appears twice in state-manifest.json`);
    }
    listed.add(path);
    const bytes = state.get(path);
    if (bytes === undefined) {
      throw refused(
        `state/${path} is in state-manifest.json but missing from the export`,
      );
    }
    if (bytes.byteLength !== size || hashBytes(bytes) !== sha256) {
      throw refused(`state/${path} does not match state-manifest.json`);
    }
    if (mode === "exec") exec.add(path);
  }
  for (const path of state.keys()) {
    if (!listed.has(path)) {
      throw refused(`state/${path} is not in state-manifest.json`);
    }
  }
  return exec;
}

/**
 * The paths that cannot share one folder with the others: a path that is
 * also a folder of another path (`a` beside `a/b`). Sorted, so `a` is kept
 * and `a/b` is the clash.
 */
function clashingPaths(paths: Iterable<string>): Set<string> {
  const clashing = new Set<string>();
  const files = new Set<string>();
  const folders = new Set<string>();
  for (const path of [...paths].sort()) {
    const parents = path
      .split("/")
      .slice(0, -1)
      .map((_, i, parts) => parts.slice(0, i + 1).join("/"));
    if (folders.has(path) || parents.some((parent) => files.has(parent))) {
      clashing.add(path);
      continue;
    }
    files.add(path);
    for (const parent of parents) folders.add(parent);
  }
  return clashing;
}

/**
 * Reads and checks a chat export in memory. Throws a `chat export: …` error
 * for anything that is not a well-formed export.
 */
export async function readChatExport(
  file: string,
  limits: { maxTarBytes?: number } = {},
): Promise<ChatExport> {
  const maxTarBytes = limits.maxTarBytes ?? MAX_TAR_BYTES;
  let tar: Uint8Array;
  try {
    tar = await gunzipAsync(await readFile(file), {
      maxOutputLength: maxTarBytes,
    });
  } catch (error) {
    throw refused(
      `cannot unpack ${file} (at most ${maxTarBytes} bytes unpacked; an export from a host with a larger session files quota needs a larger --export-max-bytes): ${cliErrorMessage(error)}`,
    );
  }
  const entries = sortEntries(await readTar(tar));
  if (!entries.events) throw refused("the archive has no events.jsonl");
  if (!entries.manifest) {
    throw refused("the archive has no state-manifest.json");
  }
  const { sessionId, events } = parseEventLog(entries.events);
  const exec = checkState(entries.state, entries.manifest);
  const [stateClash] = clashingPaths(entries.state.keys());
  if (stateClash !== undefined) {
    throw refused(`state/${stateClash} clashes with another state file`);
  }
  // An older host's artifacts/ are session files too; files/ wins a tie.
  const files = new Map([...entries.artifacts, ...entries.files]);
  const skipped = clashingPaths(files.keys());
  return {
    sessionId,
    events,
    state: [...entries.state].map(([path, data]) => ({
      path,
      data,
      exec: exec.has(path),
    })),
    files: [...files]
      .filter(([path]) => !skipped.has(path))
      .map(([path, data]) => ({ path, data, exec: false })),
    skippedFiles: skipped.size,
  };
}

/** The guest folders an export goes into. */
export interface ExportRoots {
  stateRoot: string;
  filesRoot: string;
}

/**
 * Writes the export's files into the guest before the agent starts: makes
 * each file's folder, writes the file from memory, and marks the exec files.
 * The exec paths travel as a NUL-separated list file read by `xargs -0`, so
 * no path from the export is ever part of a shell command.
 */
export async function writeExportIntoGuest(
  sandbox: Pick<SandboxLike, "shell" | "write" | "mkdir">,
  exported: ChatExport,
  roots: ExportRoots,
): Promise<void> {
  const files = [
    ...exported.state.map((file) => ({ file, root: roots.stateRoot })),
    ...exported.files.map((file) => ({ file, root: roots.filesRoot })),
  ];
  const made = new Set([roots.stateRoot, roots.filesRoot]);
  const exec: string[] = [];
  for (const { file, root } of files) {
    const guestPath = posix.join(root, file.path);
    const folder = posix.dirname(guestPath);
    if (!made.has(folder)) {
      await sandbox.mkdir(folder);
      made.add(folder);
    }
    await sandbox.write(guestPath, file.data);
    if (file.exec) exec.push(guestPath);
  }
  if (exec.length === 0) return;
  await sandbox.write(GUEST_EXEC_LIST, `${exec.join("\0")}\0`);
  await sandbox.shell(
    `xargs -0 chmod +x < ${GUEST_EXEC_LIST}; rm -f ${GUEST_EXEC_LIST}`,
  );
}
