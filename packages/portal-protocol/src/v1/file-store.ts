// Where an agent built on the SDK server keeps the bytes of session files.
//
// The log holds only facts about files (`fileAdded`, `fileRemoved`); the bytes
// live in a store that this interface describes. The engine (server.ts) uses
// it to serve the three file routes, to accept `addFile` only for stored
// uploads, and to publish an agent's own files. A store is content-addressed
// within one session: one stored blob per SHA-256, whatever paths name it.
//
// `MemoryFileStore` is portable and keeps everything in memory (tests, demos).
// `DiskFileStore` in node.ts keeps files in a folder, for Node and Bun agents.

import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import type { UploadedFile } from "./types.ts";

/** A half-open byte range `[start, end)` of a stored file. */
export interface ByteRange {
  start: number;
  end: number;
}

/** What a store reports for stored bytes. */
export interface StoredBytes {
  /** Lowercase hex SHA-256 of the bytes. */
  sha256: string;
  size: number;
}

/**
 * The bytes of one agent's session files, and the uploads that wait for an
 * `addFile`. Every method is scoped to one session, so one session's hash
 * never reaches another session's bytes. Methods may be called concurrently.
 */
export interface SessionFileStore {
  /** Stores the bytes, computes their SHA-256 and size, and returns them.
   * Rejects when the stream errors; nothing is then stored. `path` is the
   * session file path that the agent publishes the bytes at
   * (`publishFile`); it is absent for an upload, whose path the server
   * picks after the bytes are stored. A store that keeps files by path,
   * such as a folder that the host syncs, writes them there; a
   * content-addressed store ignores it. */
  put(
    sessionId: string,
    bytes: ReadableStream<Uint8Array> | Uint8Array,
    path?: string,
  ): Promise<StoredBytes>;
  /** True when the session stores bytes with this SHA-256. */
  has(sessionId: string, sha256: string): Promise<boolean>;
  /** The stored bytes, or one range of them; undefined when not stored. */
  read(
    sessionId: string,
    sha256: string,
    range?: ByteRange,
  ): Promise<ReadableStream<Uint8Array> | undefined>;
  /** Deletes stored bytes. Deleting bytes that are not stored is not an error. */
  delete(sessionId: string, sha256: string): Promise<void>;
  /** Records an upload at its path. Returns false, and records nothing, when
   * another upload of the session already holds the path. */
  reserveUpload(sessionId: string, upload: UploadedFile): Promise<boolean>;
  /** The upload recorded at a path, if any. */
  upload(sessionId: string, path: string): Promise<UploadedFile | undefined>;
  /** Every upload recorded for the session: its pending uploads, which
   * count toward the quota and whose bytes a removal keeps. */
  uploads(sessionId: string): Promise<UploadedFile[]>;
  /** Forgets the upload recorded at a path. */
  deleteUpload(sessionId: string, path: string): Promise<void>;
}

/** Hashes a stream of chunks while it collects them. */
async function collectHashed(
  bytes: ReadableStream<Uint8Array> | Uint8Array,
): Promise<{ bytes: Uint8Array; stored: StoredBytes }> {
  const hash = sha256.create();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunksOf(bytes)) {
    hash.update(chunk);
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: joined, stored: { sha256: bytesToHex(hash.digest()), size } };
}

/** The chunks of a stream, or the one chunk of a byte array. */
export async function* chunksOf(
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

/** A stream of one byte array. */
function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** One session's part of a memory store. */
interface MemorySession {
  blobs: Map<string, Uint8Array>;
  uploads: Map<string, UploadedFile>;
}

/** A store that keeps every session's files in memory. For tests and demos:
 * it forgets everything when the process ends. */
export class MemoryFileStore implements SessionFileStore {
  readonly #sessions = new Map<string, MemorySession>();

  /** The session's part of the store, created on first use. */
  #session(sessionId: string): MemorySession {
    let session = this.#sessions.get(sessionId);
    if (session === undefined) {
      session = { blobs: new Map(), uploads: new Map() };
      this.#sessions.set(sessionId, session);
    }
    return session;
  }

  /** Collects and hashes the bytes, then keeps them under their hash. */
  async put(
    sessionId: string,
    bytes: ReadableStream<Uint8Array> | Uint8Array,
  ): Promise<StoredBytes> {
    const collected = await collectHashed(bytes);
    this.#session(sessionId).blobs.set(
      collected.stored.sha256,
      collected.bytes,
    );
    return collected.stored;
  }

  /** True when the session keeps bytes under this hash. */
  async has(sessionId: string, sha256: string): Promise<boolean> {
    return this.#session(sessionId).blobs.has(sha256);
  }

  /** The kept bytes, or a slice of them, as a stream. */
  async read(
    sessionId: string,
    sha256: string,
    range?: ByteRange,
  ): Promise<ReadableStream<Uint8Array> | undefined> {
    const bytes = this.#session(sessionId).blobs.get(sha256);
    if (bytes === undefined) return undefined;
    return streamOf(
      range === undefined ? bytes : bytes.slice(range.start, range.end),
    );
  }

  /** Forgets the bytes kept under this hash. */
  async delete(sessionId: string, sha256: string): Promise<void> {
    this.#session(sessionId).blobs.delete(sha256);
  }

  /** Records an upload unless its path is already taken. */
  async reserveUpload(
    sessionId: string,
    upload: UploadedFile,
  ): Promise<boolean> {
    const uploads = this.#session(sessionId).uploads;
    if (uploads.has(upload.path)) return false;
    uploads.set(upload.path, { ...upload });
    return true;
  }

  /** The upload recorded at a path. */
  async upload(
    sessionId: string,
    path: string,
  ): Promise<UploadedFile | undefined> {
    const upload = this.#session(sessionId).uploads.get(path);
    return upload === undefined ? undefined : { ...upload };
  }

  /** Every upload recorded for the session. */
  async uploads(sessionId: string): Promise<UploadedFile[]> {
    return [...this.#session(sessionId).uploads.values()].map((upload) => ({
      ...upload,
    }));
  }

  /** Forgets the upload recorded at a path. */
  async deleteUpload(sessionId: string, path: string): Promise<void> {
    this.#session(sessionId).uploads.delete(path);
  }
}
