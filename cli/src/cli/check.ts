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
  const info = remote
    ? undefined
    : await stat(opts.bundlePath).catch(() => undefined);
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
