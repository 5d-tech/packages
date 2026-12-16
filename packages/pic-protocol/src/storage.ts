// Bounded private-file operations shared by local components; no stale-lock stealing.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Hash opaque identities instead of using them as filesystem paths. */
export function storageKey(value: string): string {
  if (!value || value.length > 4096)
    throw new Error("Invalid storage identity");
  return createHash("sha256").update(value).digest("hex");
}
/** Recognizes expected filesystem faults without suppressing unrelated failures. */
export function hasCode(error: Error, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
/** Establishes a directory private to this operating-system account. */
export async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}
/** Reads one regular file with a hard byte ceiling and refuses symlinks. */
export async function readPrivate(
  path: string,
  maxBytes: number,
): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error instanceof Error && hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes)
      throw new Error("Stored file exceeds limit or is not regular");
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const result = await handle.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (result.bytesRead === 0) break;
      length += result.bytesRead;
    }
    if (length > maxBytes) throw new Error("Stored file exceeds limit");
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    await handle.close();
  }
}
/** Publishes a complete private file and syncs both bytes and directory entry. */
export async function writePrivate(path: string, value: string): Promise<void> {
  await privateDirectory(dirname(path));
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(value);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
/** Serializes one bounded update; a crashed writer needs explicit lock recovery. */
export async function withFileLock<T>(
  directory: string,
  operation: () => Promise<T>,
): Promise<T> {
  await privateDirectory(directory);
  const lock = join(directory, ".lock");
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      handle = await open(lock, "wx", 0o600);
      break;
    } catch (error) {
      if (!(error instanceof Error && hasCode(error, "EEXIST"))) throw error;
      await sleep(20);
    }
  }
  if (!handle)
    throw new Error(`Storage is locked; if its writer stopped, remove ${lock}`);
  try {
    return await operation();
  } finally {
    await handle.close();
    await rm(lock);
  }
}
