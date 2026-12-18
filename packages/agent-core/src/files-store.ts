// A `SessionFileStore` (the TypeScript Portal SDK's file store) over the
// session's files folder, `FILES_ROOT` (axe/specs/agent-process.md, "Session files
// in FILES_ROOT").
//
// The SDK's stores keep bytes by SHA-256; the folder keeps them by path. This
// store bridges the two:
//
// - A file that the agent publishes (`publishFile`) is written at its path,
//   by a temporary name and a rename, and then handed to the host's
//   `publish` hook, so the host has the bytes before the `fileAdded` event.
// - An upload that the agent's own route takes waits in a staging folder
//   until the server picks its path, then moves to `uploads/<name>`.
// - An upload that the host fetched into `uploads/` is found by its path,
//   and an `addFile` for it waits until the fetch is complete. Once an
//   `addFile` has claimed an upload, its file stays, but it is no longer an
//   upload that waits: a second `addFile` of it is refused.
// - A read by digest finds the file whose bytes hash to it, and waits for a
//   file that has not arrived yet. Digests are cached by size and mtime.
//
// The folder holds one session's files, so the store serves one session: a
// host gives each agent process the folder of the session it serves. The
// `sessionId` arguments are not used to separate files.

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { finished } from "node:stream/promises";
import {
  type ByteRange,
  fileTypeFromPath,
  isSha256Hex,
  isUploadPath,
  type SessionFileStore,
  type StoredBytes,
  type UploadedFile,
  validFilePath,
} from "@portal-protocol/core/v1";
import {
  DEFAULT_FILE_WAIT_MS,
  hashFile,
  sessionFilePath,
  waitForSessionFile,
} from "./files.ts";

/** How often a wait for a digest scans the folder again. */
const SCAN_POLL_MS = 250;

/** What a `FilesRootStore` is built with. */
export type FilesRootStoreOptions = {
  /**
   * Makes a file that the agent wrote at `path` readable through the host,
   * before the server emits its `fileAdded`. On Agency this runs
   * `agrt files publish <path>` (axe/specs/agency.md, "Agent folders"). A
   * host that serves the file routes from this process needs none.
   */
  publish?: (path: string, stored: StoredBytes) => Promise<void>;
  /** How long an `addFile` or a read waits for a file that the host has not
   * fetched yet. Default `DEFAULT_FILE_WAIT_MS`. */
  waitMs?: number;
  /** Where uploads to the agent's own route wait for their path. Default: a
   * new folder in the system's temporary folder. */
  staging?: string;
};

/** The digest of one file, with what it was computed from. */
type Hashed = { sha256: string; size: number; mtimeMs: number };

/** A session file store over the `FILES_ROOT` folder (see the file comment). */
export class FilesRootStore implements SessionFileStore {
  readonly #root: string;
  readonly #publish: FilesRootStoreOptions["publish"];
  readonly #waitMs: number;
  readonly #staging: string;
  /** Digests by session file path. */
  readonly #hashed = new Map<string, Hashed>();
  /** Uploads recorded by the agent's own route, by path. */
  readonly #uploads = new Map<string, UploadedFile>();
  /** Uploads that an `addFile` claimed: the digest of each, by path. */
  readonly #claimed = new Map<string, string>();

  /** A store over the folder `root`, the session's `FILES_ROOT`. */
  constructor(root: string, options: FilesRootStoreOptions = {}) {
    this.#root = root;
    this.#publish = options.publish;
    this.#waitMs = options.waitMs ?? DEFAULT_FILE_WAIT_MS;
    this.#staging =
      options.staging ?? join(tmpdir(), `files-root-staging-${randomUUID()}`);
  }

  /**
   * The absolute path of the session file at `path`, once the version
   * `sha256` (or any version) is present: it waits for a file that the host
   * has not fetched yet. Undefined when it does not arrive in time.
   */
  localPath(path: string, sha256?: string): Promise<string | undefined> {
    return waitForSessionFile(
      this.#root,
      path,
      sha256 === undefined
        ? { timeoutMs: this.#waitMs }
        : { timeoutMs: this.#waitMs, sha256 },
    );
  }

  /** Writes the bytes: at `path` for a published file, else to staging. */
  async put(
    _sessionId: string,
    bytes: ReadableStream<Uint8Array> | Uint8Array,
    path?: string,
  ): Promise<StoredBytes> {
    if (path === undefined) {
      await mkdir(this.#staging, { recursive: true });
      const temporary = join(this.#staging, `.tmp-${randomUUID()}`);
      const stored = await writeHashed(temporary, bytes);
      await rename(temporary, join(this.#staging, stored.sha256));
      return stored;
    }
    if (!validFilePath(path) || isUploadPath(path))
      throw new TypeError("an agent file needs a valid path outside uploads/");
    const file = sessionFilePath(this.#root, path);
    await mkdir(dirname(file), { recursive: true });
    const temporary = join(dirname(file), `.tmp-${randomUUID()}`);
    const stored = await writeHashed(temporary, bytes);
    await rename(temporary, file);
    await this.#remember(path, file, stored.sha256);
    await this.#publish?.(path, stored);
    return stored;
  }

  /** True when a staged upload or a file in the folder has the digest. */
  async has(_sessionId: string, sha256: string): Promise<boolean> {
    return (await this.#find(sha256)) !== undefined;
  }

  /** Streams the bytes with the digest, or one range of them. Waits for a
   * file that has not arrived yet, up to the store's wait. */
  async read(
    _sessionId: string,
    sha256: string,
    range?: ByteRange,
  ): Promise<ReadableStream<Uint8Array> | undefined> {
    if (!isSha256Hex(sha256)) return undefined;
    const deadline = Date.now() + this.#waitMs;
    let file = await this.#find(sha256);
    while (file === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, SCAN_POLL_MS));
      file = await this.#find(sha256);
    }
    if (file === undefined) return undefined;
    if (range !== undefined && range.end <= range.start)
      return new ReadableStream({ start: (c) => c.close() });
    return webStream(
      createReadStream(
        file,
        range === undefined ? {} : { start: range.start, end: range.end - 1 },
      ),
    );
  }

  /** Deletes a staged upload and the uploads in the folder with the digest.
   * The agent's own files are never deleted here. */
  async delete(_sessionId: string, sha256: string): Promise<void> {
    if (!isSha256Hex(sha256)) return;
    await rm(join(this.#staging, sha256), { force: true });
    for (const [path, hashed] of this.#hashed) {
      if (hashed.sha256 !== sha256 || !isUploadPath(path)) continue;
      await rm(sessionFilePath(this.#root, path), { force: true });
      this.#hashed.delete(path);
      this.#claimed.delete(path);
    }
  }

  /** Moves a staged upload to its path, unless a file is already there. */
  async reserveUpload(
    _sessionId: string,
    upload: UploadedFile,
  ): Promise<boolean> {
    if (!isUploadPath(upload.path) || this.#uploads.has(upload.path))
      return false;
    const file = sessionFilePath(this.#root, upload.path);
    if (await stat(file).catch(() => undefined)) return false;
    this.#uploads.set(upload.path, { ...upload });
    try {
      await mkdir(dirname(file), { recursive: true });
      const staged = join(this.#staging, upload.sha256);
      const temporary = join(dirname(file), `.tmp-${randomUUID()}`);
      await rename(staged, temporary).catch(async () => {
        // The staging folder can be on another file system.
        await copyFile(staged, temporary);
        await rm(staged, { force: true });
      });
      await rename(temporary, file);
      await this.#remember(upload.path, file, upload.sha256);
      return true;
    } catch (error) {
      this.#uploads.delete(upload.path);
      throw error;
    }
  }

  /** The upload at a path: one this store took, or one the host fetched
   * into `uploads/`, waiting for a fetch that is not complete. */
  async upload(
    _sessionId: string,
    path: string,
  ): Promise<UploadedFile | undefined> {
    const taken = this.#uploads.get(path);
    if (taken !== undefined) return { ...taken };
    if (!isUploadPath(path)) return undefined;
    const file = await waitForSessionFile(this.#root, path, {
      timeoutMs: this.#waitMs,
    });
    if (file === undefined) return undefined;
    const hashed = await this.#digest(path, file);
    if (hashed === undefined || this.#claimed.get(path) === hashed.sha256)
      return undefined;
    return {
      path,
      sha256: hashed.sha256,
      size: hashed.size,
      mimeType: fileTypeFromPath(path),
    };
  }

  /** The uploads that the agent's own route took and that no `addFile` has
   * claimed yet. An upload that the host fetched is not listed: the host
   * keeps its record. */
  async uploads(_sessionId: string): Promise<UploadedFile[]> {
    return [...this.#uploads.values()].map((upload) => ({ ...upload }));
  }

  /** Forgets the upload record at a path, after an `addFile` claimed it or
   * when the upload is dropped. The file stays: it is a session file now,
   * and a removal deletes it by digest (`delete`). */
  async deleteUpload(_sessionId: string, path: string): Promise<void> {
    const sha256 =
      this.#uploads.get(path)?.sha256 ?? this.#hashed.get(path)?.sha256;
    this.#uploads.delete(path);
    if (sha256 !== undefined && isUploadPath(path))
      this.#claimed.set(path, sha256);
  }

  /** Records the digest of a file this store just wrote. */
  async #remember(path: string, file: string, sha256: string): Promise<void> {
    const info = await stat(file);
    this.#hashed.set(path, { sha256, size: info.size, mtimeMs: info.mtimeMs });
  }

  /** The digest of the file at `path`: cached while its size and mtime stay
   * the same. Undefined when it is not a regular file. */
  async #digest(path: string, file: string): Promise<Hashed | undefined> {
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile()) {
      this.#hashed.delete(path);
      return undefined;
    }
    const cached = this.#hashed.get(path);
    if (cached?.size === info.size && cached.mtimeMs === info.mtimeMs)
      return cached;
    const hashed = {
      sha256: await hashFile(file),
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
    this.#hashed.set(path, hashed);
    return hashed;
  }

  /** The file with the digest: a staged upload, then a cached path, then a
   * scan of the folder. */
  async #find(sha256: string): Promise<string | undefined> {
    if (!isSha256Hex(sha256)) return undefined;
    const staged = join(this.#staging, sha256);
    if ((await stat(staged).catch(() => undefined))?.isFile()) return staged;
    for (const [path, hashed] of this.#hashed) {
      if (hashed.sha256 !== sha256) continue;
      const file = sessionFilePath(this.#root, path);
      if ((await this.#digest(path, file))?.sha256 === sha256) return file;
    }
    for (const path of await this.#paths()) {
      const file = sessionFilePath(this.#root, path);
      if ((await this.#digest(path, file))?.sha256 === sha256) return file;
    }
    return undefined;
  }

  /** The session file paths in the folder now. Temporary names (a leading
   * `.tmp-`) and paths that are not valid session file paths are left out. */
  async #paths(): Promise<string[]> {
    const entries = await readdir(this.#root, {
      recursive: true,
      withFileTypes: true,
    }).catch(() => []);
    return entries.flatMap((entry) => {
      if (!entry.isFile() || entry.name.startsWith(".tmp-")) return [];
      const path = relative(this.#root, join(entry.parentPath, entry.name))
        .split(sep)
        .join("/");
      return validFilePath(path) ? [path] : [];
    });
  }
}

/** Writes bytes to `file` while it hashes them. Deletes the file when the
 * stream fails. */
async function writeHashed(
  file: string,
  bytes: ReadableStream<Uint8Array> | Uint8Array,
): Promise<StoredBytes> {
  const hash = createHash("sha256");
  const out = createWriteStream(file);
  let size = 0;
  try {
    for await (const chunk of chunksOf(bytes)) {
      hash.update(chunk);
      size += chunk.byteLength;
      if (!out.write(chunk))
        await new Promise((resolve) => out.once("drain", resolve));
    }
    out.end();
    await finished(out);
    return { sha256: hash.digest("hex"), size };
  } catch (error) {
    out.destroy();
    await rm(file, { force: true });
    throw error;
  }
}

/** The chunks of a web stream, or the one chunk of a byte array. */
async function* chunksOf(
  bytes: ReadableStream<Uint8Array> | Uint8Array,
): AsyncGenerator<Uint8Array> {
  if (bytes instanceof Uint8Array) {
    yield bytes;
    return;
  }
  const reader = bytes.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** A web stream of a Node file stream's chunks. Cancelling it closes the
 * file. */
function webStream(
  source: ReturnType<typeof createReadStream>,
): ReadableStream<Uint8Array> {
  const chunks = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(new Uint8Array(next.value));
    },
    cancel() {
      source.destroy();
    },
  });
}
