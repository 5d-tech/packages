// In-memory zip reader for `.axe` bundles.
//
// Thin wrapper over the hardened random-access reader (`bundle/reader.ts`):
// every structural check — ZIP64 resolution, multi-disk rejection, path
// safety, duplicate/symlink/overlap detection, local↔central agreement —
// happens there, so all consumers (backend edit flow, agrt, CLI) share one
// hardened parse path.
//
// This is the small-bundle convenience API: the whole archive and all
// decompressed bytes are materialized in memory. Because that Map is the OOM
// surface, this path also enforces the publish caps in `limits.ts` (entry
// count, per-path length, total decompressed size) — the reader alone bounds
// each entry to its own declared size but not the sum. Callers handling truly
// large bundles that cannot fit in memory should use the streaming validator
// (`bundle/validate.ts`), which enforces the same caps without buffering more
// than one inflate chunk.

import {
  memorySource,
  readDirectory,
  readEntryData,
  type ZipEntryMode,
  ZipError,
} from "./bundle/reader";
import { BUNDLE_LIMITS } from "./limits";

export interface UnpackedBundle {
  files: Map<string, Uint8Array>;
  /**
   * The Unix mode of every entry in `files` (`0o644` or `0o755`). A caller
   * that writes the files to disk MUST apply these (chmod), so an executable
   * entrypoint runs without a `setup` step — the mode is the only file
   * metadata the container preserves (axe/specs/file-format.md §3.3).
   */
  modes: Map<string, ZipEntryMode>;
}

/**
 * The subset of the bundle caps that `unpackBundle` enforces, widened to
 * `number` so callers (and tests) can supply tightened values. `BUNDLE_LIMITS`
 * satisfies this shape.
 */
export type UnpackLimits = {
  readonly maxBundleEntries: number;
  readonly maxPathLength: number;
  readonly maxTotalDecompressedBytes: number;
};

/**
 * Parse a zip into a `Map<path, bytes>` plus each entry's mode. Rejects
 * encrypted entries, data descriptors, multi-disk archives, directory
 * entries, unsafe paths (absolute, traversal, NUL), duplicate paths, symlink
 * entries, any mode other than 0644/0755, and overlapping entry ranges. ZIP64
 * archives are accepted.
 *
 * Enforces the publish caps (`limits` defaults to `BUNDLE_LIMITS`): a bundle
 * exceeding the entry-count, per-path-length, or total-declared-decompressed
 * cap is rejected before its bytes are accumulated, so a hostile archive cannot
 * drive this in-memory path to OOM. Pass a custom `limits` to relax or tighten.
 */
export async function unpackBundle(
  zipBytes: Uint8Array,
  limits: UnpackLimits = BUNDLE_LIMITS,
): Promise<UnpackedBundle> {
  const source = memorySource(zipBytes);
  const directory = await readDirectory(source);

  if (directory.entries.length > limits.maxBundleEntries) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      `zip: entry count ${directory.entries.length} exceeds limit ${limits.maxBundleEntries}`,
    );
  }

  const files = new Map<string, Uint8Array>();
  const modes = new Map<string, ZipEntryMode>();
  let totalDecompressed = 0;
  for (const entry of directory.entries) {
    const pathBytes = Buffer.byteLength(entry.path, "utf8");
    if (pathBytes > limits.maxPathLength) {
      throw new ZipError(
        "ZIP_STRUCTURE",
        `zip: path length ${pathBytes} exceeds limit ${limits.maxPathLength}`,
        entry.path,
      );
    }
    totalDecompressed += entry.uncompressedSize;
    if (totalDecompressed > limits.maxTotalDecompressedBytes) {
      throw new ZipError(
        "BOMB_SUSPECTED",
        `zip: total decompressed size exceeds limit ${limits.maxTotalDecompressedBytes}`,
        entry.path,
      );
    }
    files.set(entry.path, await readEntryData(source, entry));
    modes.set(entry.path, entry.mode);
  }
  return { files, modes };
}
