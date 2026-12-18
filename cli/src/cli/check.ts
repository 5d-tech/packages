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
// `http(s)://` bundle is downloaded and checked in memory.

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  agentFileName,
  fileSource,
  manifestWarnings,
  memorySource,
  parseManifest,
  RESERVED_FILES,
  validateBundle,
} from "@axe-protocol/core";
import { formatBundleIssueLines } from "./bundleIssues";
import { isRemoteUrl, loadBundleBytes } from "./bundleSource";

export interface CheckCommandOptions {
  /** Local path or remote `http(s)://` URL to the `.axe` bundle. */
  bundlePath: string;
}

export interface CheckResult {
  bundleName: string;
  bundleVersion: string;
  fileCount: number;
  /** Non-fatal manifest findings (`manifestWarnings`). */
  warnings: string[];
}

/**
 * The message for a folder given where an agent file belongs. It names the file
 * `aex pack <dir>` writes (`agentFileName` of the manifest's name, as in
 * `runPack`), or says the folder has no readable `agent.json`.
 */
async function folderMessage(dir: string): Promise<string> {
  try {
    const manifest = parseManifest(
      await readFile(join(dir, RESERVED_FILES.manifest), "utf8"),
    );
    return `${dir} is a folder — run aex pack ${dir}, then check ${agentFileName(manifest.name)}`;
  } catch {
    return `${dir} is a folder with no readable ${RESERVED_FILES.manifest} — check an .axe file`;
  }
}

/**
 * Validates the bundle at `opts.bundlePath`. Throws with every issue when it
 * fails; returns its identity and any non-fatal manifest warnings.
 */
export async function runCheck(
  opts: CheckCommandOptions,
): Promise<CheckResult> {
  const remote = isRemoteUrl(opts.bundlePath);
  if (
    !remote &&
    (await stat(opts.bundlePath).then(
      (s) => s.isDirectory(),
      () => false,
    ))
  ) {
    throw new Error(await folderMessage(opts.bundlePath));
  }
  const source = remote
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
  return {
    bundleName: result.lockfile.bundle.name,
    bundleVersion: result.lockfile.bundle.version,
    fileCount: result.lockfile.files.length,
    warnings: result.manifestBytes
      ? manifestWarnings(new TextDecoder().decode(result.manifestBytes))
      : [],
  };
}
