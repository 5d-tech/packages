// `aex pack` command handler.
//
// Packs a source directory into an `.axe` file. The packing itself (manifest
// normalization, the SemVer rule, the lockfile, the `files` reference check
// and the deterministic zip) is `packDirectory` in `@axe-protocol/core`, so every
// packer makes the same bundle from the same directory. This handler writes
// the bytes and returns what the pack report in `pack-report.ts` needs.

import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  agentFileName,
  packDirectory,
  type WalkDecision,
} from "@axe-protocol/core";
import { missingEntrypointFiles } from "./entrypointFiles";

export interface PackCommandOptions {
  sourceDir: string;
  outputPath?: string;
}

export interface PackResult {
  outputPath: string;
  fileCount: number;
  bundleName: string;
  bundleVersion: string;
  /** The manifest's `files`, undefined when it declares none. */
  files: readonly string[] | undefined;
  /** Every path the walker visited, for the pack report. */
  decisions: WalkDecision[];
  /** Non-fatal findings the command prints after the bundle is written. */
  warnings: string[];
}

/**
 * Packs `opts.sourceDir` into `<name>.axe` (or `opts.outputPath`). Throws with
 * a message naming the field when the manifest is missing, invalid, has a
 * non-SemVer version, or has a `files` allowlist that drops a file the
 * manifest references.
 */
export async function runPack(opts: PackCommandOptions): Promise<PackResult> {
  const packed = await packDirectory(opts.sourceDir);
  const outputPath =
    opts.outputPath ?? `./${agentFileName(packed.manifest.name)}`;
  await replaceFile(outputPath, packed.bytes);

  return {
    outputPath,
    fileCount: packed.fileCount,
    bundleName: packed.manifest.name,
    bundleVersion: packed.manifest.version,
    files: packed.manifest.files,
    decisions: packed.decisions,
    warnings: [
      ...packed.warnings,
      ...(await entrypointWarnings(opts.sourceDir, packed)),
    ],
  };
}

/**
 * One warning per file that `entrypoint` runs and the bundle does not hold:
 * the agent cannot start without it, and `aex publish` refuses the bundle.
 * Pack still writes the file: it is a warning, not an error. A file that is
 * not on disk has not been built; one that is on disk was left out by `files`.
 */
async function entrypointWarnings(
  sourceDir: string,
  packed: Awaited<ReturnType<typeof packDirectory>>,
): Promise<string[]> {
  const included = packed.decisions
    .filter((decision) => decision.kind === "included")
    .map((decision) => decision.path);
  const warnings: string[] = [];
  for (const path of missingEntrypointFiles(packed.manifest, included)) {
    const onDisk = await stat(join(sourceDir, path)).then(
      () => true,
      () => false,
    );
    warnings.push(
      onDisk
        ? `agent.json: files leaves out ${path}, which entrypoint runs; add it to files`
        : `${path} isn't built yet — run npm run build, then pack again`,
    );
  }
  return warnings;
}

/**
 * Writes `bytes` to `path` through a new sibling file and a rename, so the
 * write never follows a symlink that already sits at `path`: the rename
 * replaces the link itself, not the file it points to. The sibling is
 * created exclusively (`wx`), so a planted file or link at its name fails
 * the write instead of being followed.
 */
async function replaceFile(path: string, bytes: Uint8Array): Promise<void> {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}
