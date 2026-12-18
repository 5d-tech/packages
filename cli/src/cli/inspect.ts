// `aex inspect` command handler.
//
// Prints a bundle's lockfile without checking integrity. The bundle argument
// may be a local path or a remote `http(s)://` URL (e.g. a presigned
// object-store URL), loaded via the shared bundle source helper. Only the
// lockfile entry is inflated, and only when its declared size is within the
// lockfile cap: the other entries are never decompressed.

import {
  type Lockfile,
  MAX_LOCKFILE_BYTES,
  memorySource,
  parseLockfile,
  RESERVED_FILES,
  readDirectory,
  readEntryData,
} from "@axe-protocol/core";
import { loadBundleBytes } from "./bundleSource";

export interface InspectResult {
  lockfile: Lockfile;
}

/** Inspect a bundle given a local path or remote `http(s)://` URL. */
export async function runInspect(bundlePath: string): Promise<InspectResult> {
  const source = memorySource(await loadBundleBytes(bundlePath));
  const directory = await readDirectory(source);
  const lockEntry = directory.entries.find(
    (entry) => entry.path === RESERVED_FILES.lockfile,
  );
  if (!lockEntry) {
    throw new Error(`Bundle is missing ${RESERVED_FILES.lockfile}`);
  }
  if (lockEntry.uncompressedSize > MAX_LOCKFILE_BYTES) {
    throw new Error(
      `${RESERVED_FILES.lockfile} is ${lockEntry.uncompressedSize} bytes (cap ${MAX_LOCKFILE_BYTES})`,
    );
  }
  return { lockfile: parseLockfile(await readEntryData(source, lockEntry)) };
}
