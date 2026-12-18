// Node and Bun helpers for agents, kept out of the portable surface
// (`@portal-protocol/core/v1`, which browsers import) because they need Node APIs.
// Import them from `@portal-protocol/core/v1/node`:
//
// - `gzipEventStream`: the `compressEvents` hook for `createAgentServer`. It
//   flushes after every chunk, which the web `CompressionStream` cannot do.
// - `sceneFilesFromDirectory`: reads a built web app (for example a Vite
//   `dist/`) into the `files` of a bundle `setScene`. Small text files go
//   inline; binary files and large text files are published as session files
//   and named by reference.
// - `DiskFileStore`: a `SessionFileStore` that keeps session files in a
//   folder, for the server's `files` option.

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, relative, sep } from "node:path";
import zlib from "node:zlib";
import {
  type ByteRange,
  chunksOf,
  type SessionFileStore,
  type StoredBytes,
} from "./file-store.ts";
import { formatFileReference, isSha256Hex } from "./files.ts";
import { isSceneBundleTextPath, parseSceneBundle } from "./scene-bundle.ts";
import {
  SCENE_BUNDLE_MAX_BYTES,
  SCENE_ENTRY_FILE_MAX_BYTES,
} from "./scene-limits.ts";
import type { AgentEvent, SceneBundleFile, UploadedFile } from "./types.ts";
import { parseUploadedFile } from "./wire.ts";

/** Compressed bytes the returned stream holds before it stops reading the source. */
const GZIP_OUTPUT_HIGH_WATER_BYTES = 64 * 1024;

/**
 * Wraps an event stream in gzip with a sync flush after every chunk, so each
 * SSE frame reaches the reader when it is written. Cancelling the returned
 * stream cancels the source.
 *
 * The source is read only when the returned stream has room, one chunk at a
 * time. A reader that stops reading therefore leaves the source's own queue
 * to grow, where the server's queue limit can see it and close the
 * subscription. An eager read loop would hide that backlog in the
 * compressor's output.
 */
export function gzipEventStream(
  source: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const gzip = zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH });
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        gzip.on("data", (chunk: Buffer) =>
          controller.enqueue(
            new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
          ),
        );
        gzip.on("end", () => controller.close());
        gzip.on("error", (error) => controller.error(error));
      },
      async pull() {
        try {
          const { value, done } = await reader.read();
          if (done) gzip.end();
          else
            await new Promise<void>((done) => gzip.write(value, () => done()));
        } catch (error) {
          gzip.destroy(error instanceof Error ? error : new Error("stream"));
        }
      },
      cancel(reason) {
        gzip.destroy();
        return reader.cancel(reason);
      },
    },
    new ByteLengthQueuingStrategy({
      highWaterMark: GZIP_OUTPUT_HIGH_WATER_BYTES,
    }),
  );
}

/** Every regular file under `root`, as bundle paths (`/`-separated). */
async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .map((path) => path.split(sep).join("/"))
    .sort();
}

/** Default `inlineTextMaxBytes`: a text file above 64 KiB is published. */
const INLINE_TEXT_MAX_BYTES = 65_536;
/** Default `inlineTextBudgetBytes`: a bundle keeps at most 256 KiB of text
 * inline. */
const INLINE_TEXT_BUDGET_BYTES = 262_144;

/** How `sceneFilesFromDirectory` reads a directory. */
export interface SceneDirectoryOptions {
  /** The entry document. Default `index.html`. */
  entry?: string;
  /** Publishes one file as a session file of the current session and returns
   * its `fileAdded` event: pass `ctx.publishFile`, or
   * `(path, bytes) => server.publishFile(sessionId, path, bytes)`. Without
   * it, a directory with a binary file is refused, and all text stays
   * inline. */
  publishFile?: (path: string, bytes: Uint8Array) => Promise<AgentEvent>;
  /** The session folder files are published under. Default `scene-files`.
   * A file keeps its bundle path below it. */
  folder?: string;
  /** With `publishFile`, a text file larger than this many bytes is
   * published and sent as a `file` entry, the entry document included.
   * Default 65,536 (64 KiB). It is the size above which text moves to
   * session files, not a limit. */
  inlineTextMaxBytes?: number;
  /** With `publishFile`, when the text that stays inline totals more than
   * this many bytes, the largest text files are published too, until it
   * fits. Default 262,144 (256 KiB). */
  inlineTextBudgetBytes?: number;
}

/** One file of a directory, read once. */
interface DirectoryFile {
  path: string;
  bytes: Buffer;
  text: boolean;
}

/** The text files to publish: each one above `maxBytes`, then the largest
 * of the rest (ties by path) until the inline text totals at most
 * `budgetBytes`. */
function textToPublish(
  files: readonly DirectoryFile[],
  maxBytes: number,
  budgetBytes: number,
): Set<string> {
  const moved = new Set<string>();
  const inline: DirectoryFile[] = [];
  for (const file of files.filter((item) => item.text)) {
    if (file.bytes.byteLength > maxBytes) moved.add(file.path);
    else inline.push(file);
  }
  inline.sort(
    (a, b) =>
      b.bytes.byteLength - a.bytes.byteLength || a.path.localeCompare(b.path),
  );
  let total = inline.reduce((sum, file) => sum + file.bytes.byteLength, 0);
  for (const file of inline) {
    if (total <= budgetBytes) break;
    moved.add(file.path);
    total -= file.bytes.byteLength;
  }
  return moved;
}

/**
 * Reads a directory into a bundle's `files`. Text types (HTML, JS, CSS,
 * JSON, SVG, source maps, plain text) are sent as `text`, and every other
 * file is published as a session file (`options.publishFile`) and named by a
 * pinned `files:` reference in `{ file }`.
 *
 * With `publishFile`, large text goes to session files too, so the log does
 * not carry it again on every `setScene`: a text file larger than
 * `inlineTextMaxBytes` (64 KiB) is published, the entry document included,
 * and when the text left inline totals more than `inlineTextBudgetBytes`
 * (256 KiB) the largest text files are published until it fits. Without
 * `publishFile`, all text stays inline, so a directory whose text passes
 * `SCENE_BUNDLE_MAX_BYTES` (1 MiB) is refused.
 *
 * Session files belong to one session, so the result is for the session
 * whose `publishFile` is given: call this once per session (for example
 * before that session's first `setScene`), not once at startup for all
 * sessions. A result read without `publishFile` holds only `text` entries
 * and can be shared.
 *
 * Throws, naming the problem, when the result is not a valid bundle with the
 * entry (default `index.html`): a path the rules refuse, too many files, or
 * too much text; when a binary file needs a publisher that is not given; or
 * when a published entry is larger than `SCENE_ENTRY_FILE_MAX_BYTES`. The
 * bundle is checked before any file is published, so an agent learns before
 * it emits.
 */
export async function sceneFilesFromDirectory(
  root: string,
  options: SceneDirectoryOptions = {},
): Promise<Record<string, SceneBundleFile>> {
  const entry = options.entry ?? "index.html";
  const folder = options.folder ?? "scene-files";
  const publish = options.publishFile;
  const read: DirectoryFile[] = [];
  for (const path of await listFiles(root))
    read.push({
      path,
      bytes: await readFile(join(root, path)),
      text: isSceneBundleTextPath(path),
    });
  const moved =
    publish === undefined
      ? new Set<string>()
      : textToPublish(
          read,
          options.inlineTextMaxBytes ?? INLINE_TEXT_MAX_BYTES,
          options.inlineTextBudgetBytes ?? INLINE_TEXT_BUDGET_BYTES,
        );
  const published = read.filter((file) => !file.text || moved.has(file.path));
  // A placeholder reference checks the bundle rules before any publish.
  const files: Record<string, SceneBundleFile> = {};
  let inlineBytes = 0;
  for (const file of read) {
    if (file.text && !moved.has(file.path)) {
      files[file.path] = { text: file.bytes.toString("utf8") };
      inlineBytes += file.bytes.byteLength;
    } else
      files[file.path] = {
        file: formatFileReference(`${folder}/${file.path}`),
      };
  }
  if (publish === undefined && inlineBytes > SCENE_BUNDLE_MAX_BYTES)
    throw new Error(
      `${root} has ${inlineBytes} bytes of text, more than a scene sends inline (${SCENE_BUNDLE_MAX_BYTES}); pass publishFile to send large text files as session files`,
    );
  if (parseSceneBundle(entry, files) === undefined)
    throw new Error(
      `${root} is not a valid scene bundle with entry ${entry}: check the path rules, the file count, and the size limit (portal/specs/Portal.md, "Scene bundles")`,
    );
  const binary = read.filter((file) => !file.text).map((file) => file.path);
  if (binary.length > 0 && publish === undefined)
    throw new Error(
      `${root} has binary files (${binary.join(", ")}); pass publishFile to publish them as session files`,
    );
  const entryFile = published.find((file) => file.path === entry);
  if (
    entryFile !== undefined &&
    entryFile.bytes.byteLength > SCENE_ENTRY_FILE_MAX_BYTES
  )
    throw new Error(
      `${root}/${entry} is ${entryFile.bytes.byteLength} bytes; an entry document is at most ${SCENE_ENTRY_FILE_MAX_BYTES}`,
    );
  for (const file of published) {
    const sessionPath = `${folder}/${file.path}`;
    const event = await publish?.(sessionPath, new Uint8Array(file.bytes));
    const sha256 =
      event?.payload.type === "fileAdded" ? event.payload.sha256 : undefined;
    files[file.path] = { file: formatFileReference(sessionPath, sha256) };
  }
  return files;
}

/** A web stream of a Node file stream's chunks. */
function webStream(
  stream: ReturnType<typeof createReadStream>,
): ReadableStream<Uint8Array> {
  const iterator = stream[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(new Uint8Array(value));
    },
    cancel() {
      stream.destroy();
    },
  });
}

/** The folder name of a key: its SHA-256, so that no session ID or path
 * reaches the file system as a name. */
function keyName(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Parses the text of an upload record, or undefined when it is not one. */
function parseRecord(text: string): UploadedFile | undefined {
  try {
    return parseUploadedFile(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * A `SessionFileStore` in a folder: `<root>/<session>/blobs/<sha256>` for
 * bytes and `<root>/<session>/uploads/<key>.json` for upload records, where
 * each name is a SHA-256 so that no input reaches the file system as a
 * name. Bytes are written to a temporary file while they are hashed, then
 * renamed into place, so a reader never sees part of a file.
 */
export class DiskFileStore implements SessionFileStore {
  readonly #root: string;

  /** Keeps files under `root`, which is created when needed. */
  constructor(root: string) {
    this.#root = root;
  }

  /** The folder of one session. */
  #session(sessionId: string): string {
    return join(this.#root, keyName(sessionId));
  }

  /** The file of one stored blob; undefined for a malformed hash. */
  #blob(sessionId: string, sha256: string): string | undefined {
    return isSha256Hex(sha256)
      ? join(this.#session(sessionId), "blobs", sha256)
      : undefined;
  }

  /** The record file of one upload path. */
  #upload(sessionId: string, path: string): string {
    return join(this.#session(sessionId), "uploads", `${keyName(path)}.json`);
  }

  /** Streams the bytes to a temporary file while hashing, then renames it
   * to its hash. */
  async put(
    sessionId: string,
    bytes: ReadableStream<Uint8Array> | Uint8Array,
  ): Promise<StoredBytes> {
    const blobs = join(this.#session(sessionId), "blobs");
    await mkdir(blobs, { recursive: true });
    const temporary = join(blobs, `.tmp-${randomUUID()}`);
    const hash = createHash("sha256");
    let size = 0;
    try {
      const chunks: Uint8Array[] = [];
      for await (const chunk of chunksOf(bytes)) {
        hash.update(chunk);
        size += chunk.byteLength;
        chunks.push(chunk);
        if (chunks.length >= 64) {
          await writeFile(temporary, chunks.splice(0), { flag: "a" });
        }
      }
      await writeFile(temporary, chunks, { flag: "a" });
      const sha256 = hash.digest("hex");
      await rename(temporary, join(blobs, sha256));
      return { sha256, size };
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** True when the blob file exists. */
  async has(sessionId: string, sha256: string): Promise<boolean> {
    const file = this.#blob(sessionId, sha256);
    if (file === undefined) return false;
    return stat(file).then(
      () => true,
      () => false,
    );
  }

  /** Streams the blob, or one range of it. */
  async read(
    sessionId: string,
    sha256: string,
    range?: ByteRange,
  ): Promise<ReadableStream<Uint8Array> | undefined> {
    const file = this.#blob(sessionId, sha256);
    if (file === undefined || !(await this.has(sessionId, sha256)))
      return undefined;
    if (range !== undefined && range.end <= range.start)
      return new Response(new Uint8Array()).body ?? undefined;
    const stream = createReadStream(
      file,
      range === undefined ? {} : { start: range.start, end: range.end - 1 },
    );
    return webStream(stream);
  }

  /** Deletes the blob file. */
  async delete(sessionId: string, sha256: string): Promise<void> {
    const file = this.#blob(sessionId, sha256);
    if (file !== undefined) await rm(file, { force: true });
  }

  /** Writes the record only when no record holds the path. */
  async reserveUpload(
    sessionId: string,
    upload: UploadedFile,
  ): Promise<boolean> {
    await mkdir(join(this.#session(sessionId), "uploads"), { recursive: true });
    try {
      await writeFile(
        this.#upload(sessionId, upload.path),
        JSON.stringify(upload),
        { flag: "wx" },
      );
      return true;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST")
        return false;
      throw error;
    }
  }

  /** Reads the record of an upload path. */
  async upload(
    sessionId: string,
    path: string,
  ): Promise<UploadedFile | undefined> {
    const text = await readFile(this.#upload(sessionId, path), "utf8").catch(
      () => undefined,
    );
    if (text === undefined) return undefined;
    const upload = parseRecord(text);
    return upload?.path === path ? upload : undefined;
  }

  /** Reads every upload record of the session. A record that does not
   * parse is skipped. */
  async uploads(sessionId: string): Promise<UploadedFile[]> {
    const folder = join(this.#session(sessionId), "uploads");
    const names = await readdir(folder).catch((): string[] => []);
    const uploads: UploadedFile[] = [];
    for (const name of names.filter((entry) => entry.endsWith(".json"))) {
      const text = await readFile(join(folder, name), "utf8").catch(
        () => undefined,
      );
      const upload = text === undefined ? undefined : parseRecord(text);
      if (upload !== undefined) uploads.push(upload);
    }
    return uploads;
  }

  /** Deletes the record of an upload path. */
  async deleteUpload(sessionId: string, path: string): Promise<void> {
    await rm(this.#upload(sessionId, path), { force: true });
  }
}
