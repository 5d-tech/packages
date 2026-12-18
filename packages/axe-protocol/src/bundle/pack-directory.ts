// Packs a source directory into `.axe` bundle bytes: the logic behind
// `aex pack`, in the SDK so that any packer (the CLI, an agent that builds
// agents) makes the same bundle from the same directory.
//
// It parses and normalizes the manifest (the bytes written into the bundle are
// the re-serialized, current shape — a legacy-shape source is rewritten),
// enforces the publish-time rule `parseManifest` deliberately leaves alone
// (SemVer `version`), builds the lockfile, and returns the deterministic zip.
// The executable bit of each source file is preserved as the entry's mode
// (axe/specs/file-format.md §3.3).
//
// With a `files` allowlist in the manifest, it also refuses a bundle whose
// allowlist drops something the manifest itself points at: a local
// `visuals.icon`. That check is the difference between "the icon is missing"
// at pack time and at launch.
//
// The result carries the exact `agent.json` text in the bundle. A publisher
// that pins the manifest (an index that compares the approved manifest with
// the uploaded one) must send that text, not the source file: the two differ
// whenever normalization changed anything, even whitespace.

import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { RESERVED_FILES } from "../layout";
import { filesAllowlistAdmits } from "../lock/files-filter";
import { buildLockfile, hashBytes, serializeLockfile } from "../lock/lockfile";
import type { WalkDecision } from "../lock/walker";
import {
  type AgentManifest,
  isSemVer,
  MANIFEST_LIMITS,
  manifestWarnings,
  normalizeManifestMcpUrls,
  parseManifest,
  summaryLengthError,
} from "../manifest";
import { type BundleEntry, packBundle } from "./pack";

/** A directory packed into bundle bytes, with what a publisher declares. */
export interface PackedDirectory {
  /** The `.axe` archive. */
  bytes: Uint8Array;
  /** Lowercase hex SHA-256 of `bytes`. */
  sha256: string;
  /** `bytes.length`. */
  sizeBytes: number;
  /** The exact `agent.json` text inside `bytes`. */
  manifestText: string;
  /** The parsed, normalized manifest that `manifestText` serializes. */
  manifest: AgentManifest;
  /** The number of source files packed, `agent.json` included, `ai.lock.json` not. */
  fileCount: number;
  /** Every path the walker visited, for a pack report. */
  decisions: WalkDecision[];
  /** Non-fatal findings for the caller to show. */
  warnings: string[];
}

/**
 * Packs `sourceDir` into bundle bytes and returns them with the hash, size and
 * manifest text a publisher declares. Throws with a message naming the field
 * when the directory or manifest is missing, the manifest is invalid, the
 * version is not SemVer, the summary is over 140 characters, or the `files`
 * allowlist drops a file the manifest references. Reads the disk; writes
 * nothing.
 */
export async function packDirectory(
  sourceDir: string,
): Promise<PackedDirectory> {
  const srcStat = await stat(sourceDir).catch(() => null);
  if (!srcStat?.isDirectory()) {
    throw new Error(`Source is not a directory: ${sourceDir}`);
  }

  const manifestPath = join(sourceDir, RESERVED_FILES.manifest);
  const manifestBytes = await readFile(manifestPath).catch(() => {
    throw new Error(`Missing ${RESERVED_FILES.manifest} in ${sourceDir}`);
  });
  const rawManifestText = new TextDecoder().decode(manifestBytes);
  const manifest = normalizeManifestMcpUrls(parseManifest(rawManifestText));
  if (!isSemVer(manifest.version)) {
    throw new Error(
      `agent.json: version "${manifest.version}" is not a SemVer version (expected MAJOR.MINOR.PATCH, e.g. 0.1.0)`,
    );
  }
  const summaryError = summaryLengthError(manifest.about?.summary);
  if (summaryError !== undefined) {
    throw new Error(`agent.json: ${summaryError}`);
  }
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const normalizedManifestBytes = new TextEncoder().encode(manifestText);

  const { lockfile, entries, decisions } = await buildLockfile({
    sourceDir,
    bundle: {
      name: manifest.name,
      version: manifest.version,
      manifest_version: manifest.manifestVersion,
    },
    files: manifest.files,
  });
  const warnings: string[] = manifestWarnings(rawManifestText);
  if (manifest.files !== undefined && manifest.files.length === 0) {
    warnings.push(
      "agent.json: files is an empty list; only agent.json is packed",
    );
  }
  await assertFilesKeepReferences(sourceDir, manifest, entries);
  await assertSchedulePrompt(
    sourceDir,
    manifest,
    new Set(entries.map((entry) => entry.path)),
  );

  const manifestLockfileEntry = lockfile.files.find(
    (file) => file.path === RESERVED_FILES.manifest,
  );
  if (manifestLockfileEntry) {
    manifestLockfileEntry.sha256 = hashBytes(normalizedManifestBytes);
    manifestLockfileEntry.size = normalizedManifestBytes.length;
  }
  const lockfileBytes = serializeLockfile(lockfile);

  const bundleEntries: BundleEntry[] = [];
  for (const entry of entries) {
    bundleEntries.push({
      path: entry.path,
      bytes:
        entry.path === RESERVED_FILES.manifest
          ? normalizedManifestBytes
          : await readFile(entry.absPath),
      executable: entry.executable,
    });
  }
  bundleEntries.push({ path: RESERVED_FILES.lockfile, bytes: lockfileBytes });

  const bytes = await packBundle(bundleEntries);
  return {
    bytes,
    sha256: hashBytes(bytes),
    sizeBytes: bytes.length,
    manifestText,
    manifest,
    fileCount: entries.length,
    decisions,
    warnings,
  };
}

/** Requires scheduled prompt text to exist, be admitted, fit the cap, and be UTF-8. */
async function assertSchedulePrompt(
  sourceDir: string,
  manifest: AgentManifest,
  packed: ReadonlySet<string>,
): Promise<void> {
  const path = manifest.schedule?.promptPath;
  if (path === undefined) return;
  const relativePath = normalizeLocalRef(path);
  if (
    !packed.has(relativePath) ||
    !filesAllowlistAdmits(manifest.files, relativePath, [...packed])
  )
    throw new Error(
      `agent.json: schedule.promptPath is missing or excluded by files: ${path}`,
    );
  const file = await readFile(join(sourceDir, relativePath));
  if (file.length > MANIFEST_LIMITS.maxSchedulePromptBytes)
    throw new Error("agent.json: schedule.promptPath exceeds 16 KiB");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(file);
  if (text.includes("\u0000"))
    throw new Error("agent.json: schedule.promptPath contains NUL");
}

/**
 * Refuses an allowlist that drops a file the manifest references and that
 * exists on disk: a local `visuals.icon`.
 * A referenced file that does not exist at all is not this check's concern;
 * the error is about what `files` dropped. Runs only when the manifest
 * declares `files`. Shared by `packDirectory` and the `aex run <dir>` staging
 * path, so a directory that packs is a directory that runs.
 */
export async function assertFilesKeepReferences(
  sourceDir: string,
  manifest: AgentManifest,
  entries: readonly { path: string }[],
): Promise<void> {
  if (manifest.files === undefined) return;
  await checkManifestReferences(
    sourceDir,
    manifest,
    new Set(entries.map((entry) => entry.path)),
  );
}

/** The reference check itself, against the set of packed paths. */
async function checkManifestReferences(
  sourceDir: string,
  manifest: AgentManifest,
  packed: ReadonlySet<string>,
): Promise<void> {
  const icon = manifest.visuals?.icon;
  if (icon !== undefined && !/^https?:\/\//.test(icon)) {
    await requirePacked(
      sourceDir,
      packed,
      normalizeLocalRef(icon),
      "visuals.icon",
    );
  }
}

/** Throws when `path` exists in the source tree but is not among the packed entries. */
async function requirePacked(
  sourceDir: string,
  packed: ReadonlySet<string>,
  path: string,
  role: string,
): Promise<void> {
  if (packed.has(path)) return;
  const onDisk = await stat(join(sourceDir, path))
    .then((s) => s.isFile())
    .catch(() => false);
  if (!onDisk) return;
  throw new Error(
    `agent.json: files excludes ${path} (${role}); add it to files or remove the pattern that drops it`,
  );
}

/** Strips a leading `./` so a manifest path compares with a bundle entry path. */
function normalizeLocalRef(path: string): string {
  return path.replace(/^(\.\/)+/, "");
}
