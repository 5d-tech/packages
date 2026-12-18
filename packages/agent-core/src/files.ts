// The session's files folder, `FILES_ROOT` (axe/specs/agent-process.md, "Session
// files in FILES_ROOT"), as an agent with its own entrypoint reads it.
//
// The host fetches session files into the folder, maybe in the background,
// and renames each one into place when it is complete. A read of a file that
// has not arrived yet must wait, so `readSessionFile` and
// `waitForSessionFile` poll until the path is present (with the version that
// was asked for) or a deadline passes.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isSha256Hex, validFilePath } from "@portal-protocol/core/v1";

/** The variable that names the session's files folder. */
export const FILES_ROOT_ENV = "FILES_ROOT";
/** Its deprecated name, read only when `FILES_ROOT` is not set. */
export const ARTIFACTS_ROOT_ENV = "ARTIFACTS_ROOT";

/** How long a read waits for a file that has not arrived, by default. */
export const DEFAULT_FILE_WAIT_MS = 30_000;
/** How often a wait looks at the folder again. */
const POLL_MS = 100;

/**
 * The session's files folder: `FILES_ROOT`, or the deprecated
 * `ARTIFACTS_ROOT` when only that is set (agent-process.md, "Environment").
 * Undefined when the host gives the process no files folder.
 */
export function filesRootFrom(
  env: Record<string, string | undefined>,
): string | undefined {
  for (const name of [FILES_ROOT_ENV, ARTIFACTS_ROOT_ENV]) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * The absolute path of a session file in the folder. Throws for a path that
 * is not a valid session file path (Portal.md, "File paths"), so a path
 * from a model or a user can never leave the folder.
 */
export function sessionFilePath(root: string, path: string): string {
  if (!validFilePath(path))
    throw new TypeError(`not a session file path: ${JSON.stringify(path)}`);
  return join(root, ...path.split("/"));
}

/** What a wait for a session file is told. */
export type FileWaitOptions = {
  /** The version to wait for. Without it, any file at the path will do,
   * even an older version that is still there: pass the `sha256` that the
   * session's log gives the path whenever it is known. */
  sha256?: string;
  /**
   * Whether the file is on its way: true while the session names the file
   * (its log has the version), so the host must bring it. When it returns
   * false, the wait ends at once, so a reference that names no file (a
   * typo in a prompt, say) does not wait out the timeout. Without it, a file
   * that is not there is waited for until the timeout.
   */
  pending?: () => boolean | Promise<boolean>;
  /** How long to wait. Default `DEFAULT_FILE_WAIT_MS`. */
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** The SHA-256 of a file, read as a stream. */
export async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** True when `file` is a regular file, with the given digest if one is
 * given. */
async function present(file: string, sha256?: string): Promise<boolean> {
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) return false;
  return sha256 === undefined || (await hashFile(file)) === sha256;
}

/** Sleeps for `ms`, or until `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

/**
 * Waits until the session file at `path` is present in the folder, as the
 * version `sha256` when that is given. Returns its absolute path, or
 * undefined when it did not arrive before the timeout or the signal, or
 * when `pending` says that it is not on its way.
 */
export async function waitForSessionFile(
  root: string,
  path: string,
  options: FileWaitOptions = {},
): Promise<string | undefined> {
  const file = sessionFilePath(root, path);
  if (options.sha256 !== undefined && !isSha256Hex(options.sha256))
    throw new TypeError("not a lowercase SHA-256");
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_FILE_WAIT_MS);
  for (;;) {
    if (await present(file, options.sha256)) return file;
    if (options.signal?.aborted || Date.now() >= deadline) return undefined;
    if (options.pending !== undefined && !(await options.pending()))
      return undefined;
    await pause(Math.min(POLL_MS, deadline - Date.now()), options.signal);
  }
}

/**
 * Reads the session file at `path` from the folder, waiting for it when the
 * host has not fetched it yet. Undefined when it did not arrive in time. With
 * `sha256`, only that version is returned.
 */
export async function readSessionFile(
  root: string,
  path: string,
  options: FileWaitOptions = {},
): Promise<Uint8Array | undefined> {
  const file = await waitForSessionFile(root, path, options);
  if (file === undefined) return undefined;
  const bytes = new Uint8Array(await readFile(file));
  if (options.sha256 === undefined) return bytes;
  // The file can change between the wait and the read.
  const digest = createHash("sha256").update(bytes).digest("hex");
  return digest === options.sha256 ? bytes : undefined;
}
