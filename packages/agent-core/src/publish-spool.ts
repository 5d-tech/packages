// Follows a host's publish spool and announces each file in it, so that the
// process that serves Portal emits a `fileAdded` for every file that the
// host published on the agent's behalf (axe/specs/agent-process.md, "Session files
// in FILES_ROOT").
//
// The spool is a JSON Lines file that only grows: one
// `{ path, sha256, size, mimeType }` line for each publish, and one
// `{ path, sha256, removed: true }` line for each removal. On Agency it is
// `<data dir>/.agency-files.published.jsonl`, where the data dir is the
// parent of STATE_ROOT (axe/specs/agency.md, "Session files"). The follower
// reads complete lines only (decoding UTF-8 across reads), skips a line
// that does not parse, and announces a version to an open session only when
// it is not that path's current version there, so a file the agent published
// itself is not announced twice. Each announcement is a compare-and-set
// against the version the follower saw (`announceFile`'s `ifCurrent`): when
// the agent published the path meanwhile, nothing is announced, and the
// session is given the lines again at the next read, by which time the
// agent's own publish is in the spool too. A session is given the newest
// line of each path. A removal line emits `removeFile` only when its `sha256`
// is still the path's current version, checked again with the event
// (`removeFile`'s `ifCurrent`), so a stale or replayed line, or one that a
// newer publish overtook, does nothing. A removal whose version was published
// within the same unread lines folds to a removal of the version the session
// has: the session never had it, and its bytes are gone.
// When such a removal finds nothing to remove (the session had no file at the
// list, or the agent published that very version after it), the path is listed
// again: if it now shows exactly the named version, that version is removed at
// once, against that version only; a different version the agent published
// stays.
// The follower lists each session's files before it reads the spool: a
// version the agent published itself was spooled before its `fileAdded`, so
// a version in the list is never newer than the lines read after it.

import { open, stat } from "node:fs/promises";
import {
  type AgentEvent,
  type AnnounceFileOptions,
  type FileListEntry,
  isSha256Hex,
  isUploadPath,
  parseJsonText,
  type RemoveFileOptions,
  validFilePath,
} from "@portal-protocol/core/v1";
import { isRecord, readNumber, readString } from "./json.ts";

/** One publish, as a spool line records it. */
export type PublishedFile = {
  path: string;
  sha256: string;
  size: number;
  mimeType: string;
};

/** One removal, as a spool line records it: `sha256` names the version
 * that was removed. */
export type RemovedFile = { path: string; sha256: string; removed: true };

/** One valid spool line. */
export type SpoolLine = PublishedFile | RemovedFile;

/** The server calls the follower needs: the SDK's `AgentServer` has them,
 * and so does `@portal-protocol/core/pi`'s `PiAgentServer`. */
export type FileAnnouncer = {
  sessionIds(): string[];
  listFiles(sessionId: string): FileListEntry[];
  announceFile(
    sessionId: string,
    file: PublishedFile,
    options: AnnounceFileOptions,
  ): Promise<AgentEvent | undefined>;
  removeFile(
    sessionId: string,
    path: string,
    options: RemoveFileOptions,
  ): Promise<AgentEvent | undefined>;
};

/** What `followPublishSpool` is told. */
export type PublishSpoolOptions = {
  /** The spool file. It may not exist yet. */
  file: string;
  server: FileAnnouncer;
  /** How often to read the spool. Default 1000 ms. */
  intervalMs?: number;
  /** Told about an announcement or a removal that failed, with the reason;
   * it is tried again at the next read. Default: logs the path and the
   * reason. */
  onError?: (file: SpoolLine, reason: string) => void;
};

/** A running follower. */
export type PublishSpoolFollower = {
  /** Reads the spool now and announces what is new. */
  poll(): Promise<void>;
  /** Stops reading. */
  stop(): void;
};

/** Reads one spool line, or undefined for a line that is not a publish or
 * a removal of an agent file. */
export function parseSpoolLine(line: string): SpoolLine | undefined {
  const value = parseJsonText(line);
  if (!isRecord(value)) return undefined;
  if (value.removed === true) {
    const path = readString(value.path);
    const sha256 = readString(value.sha256);
    if (
      path === undefined ||
      !validFilePath(path) ||
      isUploadPath(path) ||
      sha256 === undefined ||
      !isSha256Hex(sha256)
    )
      return undefined;
    return { path, sha256, removed: true };
  }
  return parsePublishedFile(line);
}

/** Reads one spool line, or undefined for a line that is not a publish of
 * an agent file. */
export function parsePublishedFile(line: string): PublishedFile | undefined {
  const value = parseJsonText(line);
  if (!isRecord(value)) return undefined;
  const path = readString(value.path);
  const sha256 = readString(value.sha256);
  const size = readNumber(value.size);
  const mimeType = readString(value.mimeType);
  if (
    path === undefined ||
    !validFilePath(path) ||
    isUploadPath(path) ||
    sha256 === undefined ||
    !isSha256Hex(sha256) ||
    size === undefined ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    mimeType === undefined
  )
    return undefined;
  return { path, sha256, size, mimeType };
}

/**
 * Starts following the spool. Every `intervalMs` it reads the lines added
 * since the last read and announces them to each open session. A session
 * that it sees for the first time gets the newest line of each path.
 */
export function followPublishSpool(
  options: PublishSpoolOptions,
): PublishSpoolFollower {
  const lines: SpoolLine[] = [];
  /** How many of `lines` each open session has been given. */
  const given = new Map<string, number>();
  let offset = 0;
  let partial = "";
  // One decoder for the whole spool: a read can end inside a multibyte
  // character of a path.
  let decoder = new TextDecoder();
  let running: Promise<void> | undefined;
  const onError =
    options.onError ??
    ((file: SpoolLine, reason: string) =>
      console.error(
        `@5d-tech/agent-core: publish spool: ${file.path} was not applied: ${reason}`,
      ));

  /** Appends the complete lines written since the last read. */
  async function readNew(): Promise<void> {
    const info = await stat(options.file).catch(() => undefined);
    if (info === undefined || info.size === offset) return;
    if (info.size < offset) {
      // A new spool: start over.
      offset = 0;
      partial = "";
      decoder = new TextDecoder();
      lines.length = 0;
      given.clear();
    }
    const handle = await open(options.file, "r");
    try {
      const buffer = new Uint8Array(info.size - offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      offset += bytesRead;
      const text =
        partial +
        decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
      const parts = text.split("\n");
      partial = parts.pop() ?? "";
      for (const line of parts) {
        const entry = parseSpoolLine(line);
        if (entry !== undefined) lines.push(entry);
      }
    } finally {
      await handle.close();
    }
  }

  /** Announces to one session the lines it has not been given. Returns
   * false when one failed, so the session is given them again later. */
  async function announceTo(
    sessionId: string,
    from: number,
    current: Map<string, FileListEntry>,
  ): Promise<boolean> {
    const newest = new Map<string, SpoolLine>();
    /** The publishes in these lines, as `path` and `sha256`. */
    const published = new Set<string>();
    for (const file of lines.slice(from)) {
      newest.set(file.path, file);
      if (!("removed" in file)) published.add(`${file.path}\n${file.sha256}`);
    }
    let complete = true;
    for (const file of newest.values()) {
      const seen = current.get(file.path)?.sha256 ?? null;
      try {
        if ("removed" in file) {
          // A compare-and-set, as for a publish: a version the agent
          // published since the list is never removed, unless it is the
          // very version this line names (below). Its own publish line
          // follows this one, so nothing is left to do.
          // A version published in these lines and already removed never
          // reached the session: remove the version it has instead.
          const named =
            seen === file.sha256 ||
            published.has(`${file.path}\n${file.sha256}`);
          if (!named) continue;
          const event =
            seen === null
              ? undefined
              : await options.server.removeFile(sessionId, file.path, {
                  ifCurrent: seen,
                });
          // Nothing was removed: the session had no file at the list, or
          // the path changed since. When the agent now has the very version
          // this line names (it published it itself, after the list), remove
          // that version, and only that one. A different version is live,
          // with its bytes: it is left alone.
          if (
            event === undefined &&
            options.server
              .listFiles(sessionId)
              .some((f) => f.path === file.path && f.sha256 === file.sha256)
          )
            await options.server.removeFile(sessionId, file.path, {
              ifCurrent: file.sha256,
            });
          continue;
        }
        if (seen === file.sha256) continue;
        const event = await options.server.announceFile(sessionId, file, {
          ifCurrent: seen,
        });
        // The path changed since the list: try again at the next read.
        if (event === undefined) complete = false;
      } catch (error) {
        complete = false;
        onError(file, error instanceof Error ? error.message : String(error));
      }
    }
    return complete;
  }

  /** One read and one round of announcements. */
  async function pollOnce(): Promise<void> {
    // Each session's files, listed before the read (see the file comment).
    const listed = new Map<string, Map<string, FileListEntry>>();
    for (const sessionId of options.server.sessionIds()) {
      try {
        const files = options.server.listFiles(sessionId);
        listed.set(sessionId, new Map(files.map((file) => [file.path, file])));
      } catch {
        // The session closed meanwhile.
      }
    }
    await readNew();
    for (const sessionId of given.keys())
      if (!listed.has(sessionId)) given.delete(sessionId);
    for (const [sessionId, current] of listed) {
      const from = given.get(sessionId) ?? 0;
      if (from === lines.length && given.has(sessionId)) continue;
      const end = lines.length;
      if (await announceTo(sessionId, from, current)) given.set(sessionId, end);
    }
  }

  /** Runs one poll at a time. */
  function poll(): Promise<void> {
    running ??= pollOnce().finally(() => {
      running = undefined;
    });
    return running;
  }

  /** One timed poll; a failure is logged and the next tick tries again. */
  async function tick(): Promise<void> {
    try {
      await poll();
    } catch (error) {
      console.error(
        `@5d-tech/agent-core: publish spool: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const timer = setInterval(() => void tick(), options.intervalMs ?? 1000);
  timer.unref?.();
  return { poll, stop: () => clearInterval(timer) };
}
