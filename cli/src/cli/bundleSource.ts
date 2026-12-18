// Resolves a bundle argument that may be either a local filesystem path or a
// remote `http(s)://` URL into raw bytes. Shared by the `verify` and `inspect`
// commands so a published bundle can be checked without downloading it by hand.
//
// Remote URLs include the presigned GET URLs the platform mints for a sandbox
// — those carry their auth in
// the query string, so a plain `fetch` is all that is required here.

import { readFile } from "node:fs/promises";
import { MAX_COMPRESSED_BUNDLE_BYTES } from "@axe-protocol/core";

/**
 * Whether `source` should be fetched over the network rather than read from
 * disk. Treats only `http://` and `https://` as remote; everything else
 * (including bare paths and `file://`-less relative paths) is a local path.
 */
export function isRemoteUrl(source: string): boolean {
  return /^https?:\/\//i.test(source);
}

/**
 * Load an `.axe` bundle's bytes from either a local path or a remote URL.
 *
 * For remote URLs the bytes are downloaded into memory via `fetch`; a non-2xx
 * response throws with the status so the caller can surface a clear error.
 * The body is read as a stream and the download stops once it passes
 * `maxBytes` (default: the packed-bundle cap), counted after fetch decodes any
 * `Content-Encoding`, so a small compressed response cannot expand without
 * limit. For local paths the file is read from disk in one go.
 */
export async function loadBundleBytes(
  source: string,
  maxBytes: number = MAX_COMPRESSED_BUNDLE_BYTES,
): Promise<Uint8Array> {
  if (isRemoteUrl(source)) {
    const res = await fetch(source);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(
        `Failed to download bundle from ${source}: ${res.status} ${res.statusText}`,
      );
    }
    return await readCappedBody(res, maxBytes);
  }
  return await readFile(source);
}

/**
 * Reads a response body into one buffer, and cancels the stream and throws
 * as soon as the decoded bytes pass `maxBytes`.
 */
async function readCappedBody(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`bundle download exceeds the ${maxBytes}-byte cap`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
