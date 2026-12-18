// `aex check` command handler.
//
// Checks a bundle's integrity: every file's SHA-256 matches `ai.lock.json`, the
// archive is structurally sound, and it stays within the publish caps. This is
// NOT tamper-evidence — without a signature anchoring the lockfile, an attacker
// who rewrites a file can also rewrite its lockfile hash. It only catches
// corruption and casual edits. Signed, authenticated verification is a separate
// future project.
//
// One implementation (`validateBundle` from @axe-protocol/core) over a
// random-access source: a local file is checked with bounded memory; a remote
// `http(s)://` bundle is downloaded and checked in memory; an agent folder is
// packed in memory, as `aex run` packs it, and checked the same way.

import { stat } from "node:fs/promises";
import {
  fileSource,
  manifestWarnings,
  memorySource,
  validateBundle,
} from "@axe-protocol/core";
import { formatBundleIssueLines } from "./bundleIssues";
import { isRemoteUrl, loadBundleBytes } from "./bundleSource";
import { noSuchBundleMessage, packDirToBytes } from "./bundleStaging";
import {
  missingEntrypointFiles,
  missingEntrypointMessage,
} from "./entrypointFiles";

export interface CheckCommandOptions {
  /** Local path or remote `http(s)://` URL to the `.axe` bundle, or an agent folder. */
  bundlePath: string;
}

export interface CheckResult {
  bundleName: string;
  bundleVersion: string;
  fileCount: number;
  /** Non-fatal manifest findings (`manifestWarnings`). */
  warnings: string[];
  /** Set only when the path was an agent folder, packed in memory to be checked. */
  folder?: true;
}

/**
 * Validates the bundle at `opts.bundlePath`. Throws with every issue when it
 * fails; returns its identity and any non-fatal manifest warnings.
 */
export async function runCheck(
  opts: CheckCommandOptions,
): Promise<CheckResult> {
  const remote = isRemoteUrl(opts.bundlePath);
  // Only a missing path gets the "No such bundle" sentence; any other failure
  // (EACCES, ELOOP, ...) keeps its own message so the cause is not hidden.
  const info = remote
    ? undefined
    : await stat(opts.bundlePath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT" || err.code === "ENOTDIR") return undefined;
        throw err;
      });
  if (!remote && !info) throw new Error(noSuchBundleMessage(opts.bundlePath));
  const isFolder = info?.isDirectory() === true;
  // Nothing is written for a folder.
  const source = isFolder
    ? memorySource((await packDirToBytes(opts.bundlePath)).bytes)
    : remote
      ? memorySource(await loadBundleBytes(opts.bundlePath))
      : fileSource(opts.bundlePath);

  const result = await validateBundle(source, {
    // The summary cap is a publish-time rule; a bundle published before it
    // must still check.
    enforceSummaryLimit: false,
  });
  if (!result.ok || !result.lockfile) {
    throw new Error(
      `Bundle failed integrity check:\n${formatBundleIssueLines(result.issues).join("\n")}`,
    );
  }
  // A folder is checked to run or publish, so it must hold what its entrypoint
  // runs, with or without a `files` list: the check `aex publish` makes on the
  // packed file. A bundle file is checked as it is.
  if (isFolder && result.manifest) {
    const missing = missingEntrypointFiles(
      result.manifest,
      result.lockfile.files.map((file) => file.path),
    );
    if (missing.length > 0) {
      throw new Error(
        missingEntrypointMessage(result.manifest.entrypoint, missing),
      );
    }
  }
  const checked: CheckResult = {
    bundleName: result.lockfile.bundle.name,
    bundleVersion: result.lockfile.bundle.version,
    fileCount: result.lockfile.files.length,
    warnings: result.manifestBytes
      ? manifestWarnings(new TextDecoder().decode(result.manifestBytes))
      : [],
  };
  if (isFolder) checked.folder = true;
  return checked;
}

/**
 * The lines `aex check` prints on success, before any warnings. A folder is
 * packed in memory from the same files the lockfile is made from, so its
 * checksums always match and the checksum note would mislead; it says what a
 * folder check covers instead.
 */
export function checkSummaryLines(result: CheckResult): string[] {
  return [
    `✓ integrity check passed: ${result.bundleName}@${result.bundleVersion}`,
    `  files: ${result.fileCount}`,
    result.folder
      ? "  note: on a folder this checks structure, the manifest and the size caps"
      : "  note: checks checksums against the lockfile; not tamper-proof (bundles are unsigned)",
  ];
}
