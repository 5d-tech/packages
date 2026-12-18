// Streaming whole-file hashing used by CLI publish and remote bundle caching.
//
// Bundle archives may be large, so this helper never materializes the full
// file in memory and returns the byte count from the same pass as the digest.

import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

/** Bytes read per pass; one buffer is reused for the whole file. */
const READ_CHUNK_BYTES = 1024 * 1024;

/** Reads a file's SHA-256 and byte length without holding it all in memory. */
export async function hashFile(
  path: string,
): Promise<{ sha256: string; size: number }> {
  const hasher = createHash("sha256");
  let size = 0;
  const handle = await open(path, "r");
  try {
    const chunk = new Uint8Array(READ_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hasher.update(chunk.subarray(0, bytesRead));
      size += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return { sha256: hasher.digest("hex"), size };
}
