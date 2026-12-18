// Host-side staging for `aex run`. Turns a `<bundle-or-dir>` argument into a
// temp directory that holds exactly one `.axe` bundle, which the run command
// copies into the microsandbox guest. agrt then reads it from inside the guest
// via a `file://` URL pointing at the copied directory.
//
// Staging into a fresh temp dir (rather than mounting the user's directory
// directly) guarantees the mount contains a single bundle at a known guest path
// regardless of what else lives next to the source — and lets us pack a source
// directory on the fly without writing an `.axe` into the user's working tree.

import {
  copyFile,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentManifest,
  agentFileName,
  assertFilesKeepReferences,
  type BundleEntry,
  buildLockfile,
  fileSource,
  MAX_MANIFEST_BYTES,
  packBundle,
  parseManifest,
  RESERVED_FILES,
  readDirectory,
  readEntryData,
  serializeLockfile,
  validateBundle,
} from "@axe-protocol/core";
import { formatBundleIssueLines } from "./bundleIssues";
import { isRemoteUrl } from "./bundleSource";
import {
  missingEntrypointFiles,
  missingEntrypointMessage,
} from "./entrypointFiles";

// Guest directory that holds the staged bundle. Exported as the single source
// of truth: run.ts copies the staged `.axe` here and `guestBundleUrl` builds the
// `file://` URL from it, so the copy path and the URL agrt receives can never
// silently diverge. The single `.axe` lands at
// `${BUNDLE_GUEST_DIR}/${fileName}` inside the guest.
//
// Deliberately NOT under `/tmp`: the microsandbox guest init mounts a tmpfs
// over `/tmp` after it attaches virtiofs mounts, so a bind mount at
// `/tmp/<...>` boots, appears in the guest's `/proc/mounts`, and is still
// invisible to every process. Copy-in to `/tmp` would work (it writes through
// the tmpfs), but `run --dev` will bind-mount this same path, so keep one path
// that works for both. It also stops the staged archive from sharing a
// directory with agrt's extraction root: run.ts sets `BUNDLE_ROOT` to
// `GUEST_BUNDLE_ROOT` (`/tmp/bundle`), which agrt extracts into and
export const BUNDLE_GUEST_DIR = "/mnt/bundle";

// A staged bundle's file name must be a plain `<name>.axe` made of letters,
// digits, `.`, `_`, or `-`. The name flows into a shell command and a `file://`
// URL inside the guest, so rejecting anything else keeps both unambiguous and
// closes off shell-metacharacter injection at the source (defense in depth on
// top of passing the URL via the environment rather than interpolating it).
const SAFE_BUNDLE_FILENAME = /^[A-Za-z0-9._-]+\.axe$/;

/**
 * A bundle staged on the host for copying into the guest.
 * `hostDir` is a canonical (symlink-free) path holding exactly one `.axe` named
 * `fileName`, so it is safe to bind-mount as well as copy from; `cleanup` removes the
 * whole temp directory and must be called once the sandbox is torn down.
 * `manifest` is the bundle's parsed agent.json — the run command reads launch
 * metadata (name, requested permissions, model hints) from it.
 */
export interface StagedBundle {
  hostDir: string;
  fileName: string;
  manifest: AgentManifest;
  cleanup(): Promise<void>;
}

/**
 * The `file://` URL agrt is invoked with inside the guest, derived from the
 * staged file name. Kept as the single source of truth for the guest path so
 * run.ts and the tests agree (`run wiz.axe` → `file:///mnt/bundle/wiz.axe`).
 */
export function guestBundleUrl(fileName: string): string {
  return `file://${BUNDLE_GUEST_DIR}/${fileName}`;
}

/**
 * Validate a staged bundle file name against {@link SAFE_BUNDLE_FILENAME} and
 * return it, so callers can use it inline. Throws a clear, actionable error for
 * anything that isn't a plain `<name>.axe` — guarding the shell command and
 * `file://` URL the name flows into.
 */
export function assertSafeBundleFileName(fileName: string): string {
  if (!SAFE_BUNDLE_FILENAME.test(fileName)) {
    throw new Error(
      `Unsafe bundle file name ${JSON.stringify(fileName)}: expected a plain ` +
        `<name>.axe using letters, digits, '.', '_', or '-'. Change the ` +
        `name in the agent's agent.json and retry.`,
    );
  }
  return fileName;
}

/** The error text for a bundle argument that is neither a file nor a folder. */
export function noSuchBundleMessage(path: string): string {
  return `No such bundle or directory: ${path}`;
}

/**
 * Pack an agent source directory into unsigned `.axe` bytes in memory. Mirrors
 * the unsigned path of {@link runPack} (src/cli/pack.ts) but returns
 * bytes instead of writing a file, so `aex run <dir>` never drops a bundle into
 * the developer's working tree. Local runs are always unsigned (agrt only
 * integrity-checks bundles), so no signing happens here.
 */
export async function packDirToBytes(
  sourceDir: string,
): Promise<{ bytes: Uint8Array; fileName: string; manifest: AgentManifest }> {
  const manifestPath = join(sourceDir, RESERVED_FILES.manifest);
  const manifestBytes = await readFile(manifestPath).catch(() => {
    throw new Error(`Missing ${RESERVED_FILES.manifest} in ${sourceDir}`);
  });
  const manifest = parseManifest(new TextDecoder().decode(manifestBytes));

  const { lockfile, entries } = await buildLockfile({
    sourceDir,
    bundle: {
      name: manifest.name,
      version: manifest.version,
      manifest_version: manifest.manifestVersion,
    },
    // The same allowlist `aex pack` applies, so a directory runs as it packs.
    files: manifest.files,
  });
  // And the same reference check, so a run never stages a bundle whose
  // allowlist dropped a prompt that pack would refuse.
  await assertFilesKeepReferences(sourceDir, manifest, entries);

  // Check a direct script invocation against the files actually packed.
  // Compound commands can build files or change directories before launch.
  if (/^(?:bun|node) [\w./-]+$/.test(manifest.entrypoint)) {
    const missing = missingEntrypointFiles(
      manifest,
      entries.map((entry) => entry.path),
    );
    if (missing.length)
      throw new Error(missingEntrypointMessage(manifest.entrypoint, missing));
  }

  const bundleEntries: BundleEntry[] = [];
  for (const entry of entries) {
    bundleEntries.push({
      path: entry.path,
      bytes: await readFile(entry.absPath),
      // As `aex pack` does: a file with an execute bit is stored as 0755, so a
      // bundled binary runs in the guest (axe/specs/file-format.md §3.3).
      executable: entry.executable,
    });
  }
  bundleEntries.push({
    path: RESERVED_FILES.lockfile,
    bytes: serializeLockfile(lockfile),
  });

  const bytes = await packBundle(bundleEntries);
  return { bytes, fileName: agentFileName(manifest.name), manifest };
}

/**
 * Validates an existing `.axe` file and returns its parsed manifest. Surfacing
 * bundle problems at stage time (rather than as an opaque agrt crash inside
 * the guest) is deliberately stricter than the previous copy-only path.
 */
async function manifestFromBundleFile(path: string): Promise<AgentManifest> {
  const validation = await validateBundle(fileSource(path), {
    computeArchiveSha256: false,
    enforceSummaryLimit: false,
  });
  if (!validation.ok || !validation.manifest) {
    throw new Error(
      `bundle failed validation:\n${formatBundleIssueLines(validation.issues).join("\n")}`,
    );
  }
  return validation.manifest;
}

/**
 * Reads only `agent.json` from an `.axe` archive that has already passed full
 * validation and SHA-256 verification (for example, a verified remote bundle
 * cache hit), avoiding decompressing and hashing every file in the archive.
 */
async function manifestFromVerifiedBundleFile(
  path: string,
): Promise<AgentManifest> {
  const source = fileSource(path);
  const dir = await readDirectory(source);
  const entry = dir.entries.find((e) => e.path === RESERVED_FILES.manifest);
  if (!entry || entry.uncompressedSize > MAX_MANIFEST_BYTES) {
    throw new Error(
      `bundle is missing or has oversized ${RESERVED_FILES.manifest}`,
    );
  }
  const bytes = await readEntryData(source, entry);
  return parseManifest(new TextDecoder().decode(bytes));
}

/** Options controlling how {@link stageBundle} inspects an input `.axe` file. */
export interface StageBundleOptions {
  /**
   * True when the caller already verified the archive's SHA-256 and integrity
   * (e.g. a remote bundle cache hit). Skips full-archive re-validation and
   * reads only `agent.json` from the zip.
   */
  verified?: boolean;
}

/**
 * Stage a `<bundle-or-dir>` argument into a fresh temp directory holding one
 * `.axe`. A directory is packed on the fly; an existing `.axe` file is copied in
 * (so the mount holds only the bundle). Remote URLs are rejected — `run` is a
 * local-development command. On any failure the temp dir is removed so a failed
 * stage never leaks. The returned `cleanup` removes the temp dir on teardown.
 */
export async function stageBundle(
  bundleOrDir: string,
  opts: StageBundleOptions = {},
): Promise<StagedBundle> {
  if (isRemoteUrl(bundleOrDir)) {
    throw new Error(
      `run takes a local .axe file or an agent source directory, not a URL: ${bundleOrDir}`,
    );
  }

  // Resolve the temp dir to its canonical path. On macOS `tmpdir()` is
  // `/var/folders/...` and `/var` is a symlink to `/private/var`; microsandbox
  // refuses to bind-mount a host path that traverses a symlink, failing
  // the whole boot with an opaque `mount <tag>: Not a directory (os error 20)`.
  // Copy-in does not care, but `run --dev` will bind-mount this directory, so
  // hand out a path that is already safe to mount.
  const hostDir = await realpath(await mkdtemp(join(tmpdir(), "aex-run-")));
  const cleanup = () => rm(hostDir, { recursive: true, force: true });

  try {
    // Only a missing path gets the "No such bundle" sentence; any other failure
    // (EACCES, ELOOP, ...) keeps its own message so the cause is not hidden.
    const info = await stat(bundleOrDir).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
      throw err;
    });
    if (!info) {
      throw new Error(noSuchBundleMessage(bundleOrDir));
    }

    let fileName: string;
    let manifest: AgentManifest;
    if (info.isDirectory()) {
      const packed = await packDirToBytes(bundleOrDir);
      fileName = assertSafeBundleFileName(packed.fileName);
      manifest = packed.manifest;
      await writeFile(join(hostDir, fileName), packed.bytes);
    } else {
      // Stage the file under its manifest name, not its own name, so a file
      // with any name or extension runs.
      manifest = opts.verified
        ? await manifestFromVerifiedBundleFile(bundleOrDir).catch(() =>
            manifestFromBundleFile(bundleOrDir),
          )
        : await manifestFromBundleFile(bundleOrDir);
      fileName = assertSafeBundleFileName(agentFileName(manifest.name));
      await copyFile(bundleOrDir, join(hostDir, fileName));
    }

    return { hostDir, fileName, manifest, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
