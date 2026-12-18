// Streaming `.axe` bundle validator — the single validation path for untrusted
// bundles, shared by the CLI's pre-publish verify and the publish pipeline's
// disposable container.
//
// Unlike `verifyBundle` (which throws on the first problem and materializes
// the whole bundle in memory), this validator:
//   - works from a `RandomAccessSource`, so a multi-GiB bundle on disk is
//     validated with O(chunk) memory;
//   - checks the lockfile's declared total size *before* touching any file
//     data — the zip-bomb defense is the lockfile, not inflation heuristics —
//     and hard-aborts any entry whose inflate output exceeds its declared size;
//   - returns typed issues instead of throwing. The `BundleIssueCode` strings
//     are a wire contract: the bundle-validator service and the backend relay
//     them verbatim to `aex publish`, so renaming a code is a breaking change.
//
// Signature note: `SIGNATURE.sigstore`, when present, passes through
// unverified. Publisher-identity verification is a separate project; this
// validator only guarantees structural safety and lockfile integrity.

import { createHash } from "node:crypto";
import { EXCLUDED_FROM_LOCK, RESERVED_FILES } from "../layout";
import { BUNDLE_LIMITS, type BundleLimits } from "../limits";
import { filesAllowlistAdmits } from "../lock/files-filter";
import { type Lockfile, parseLockfile } from "../lock/lockfile";
import {
  type AgentManifest,
  isSemVer,
  MANIFEST_LIMITS,
  parseManifest,
  summaryLengthError,
} from "../manifest";
import type { UnpackedBundle } from "../unpack";
import {
  type RandomAccessSource,
  readDirectory,
  readEntryData,
  streamEntryData,
  type ZipDirectory,
  type ZipEntry,
  ZipError,
} from "./reader";

/**
 * Wire-contract issue codes. Structural codes mirror `ZipErrorCode`; the rest
 * cover policy (limits) and lockfile integrity.
 *
 * The `PROMPT_*` and `ICON_*` codes are NOT produced by `validateBundle` —
 * they are emitted by the publish pipeline's projection extraction (the
 * bundle-validator container) as non-fatal warnings on an otherwise COMPLETE
 * verdict. They live in this union so the issue vocabulary stays identical
 * from validator → backend → `aex publish`.
 */
export type BundleIssueCode =
  | "PROMPT_TOO_LARGE"
  | "PROMPT_NOT_FOUND"
  | "PROMPT_INVALID"
  | "ICON_NOT_FOUND"
  | "ICON_TOO_LARGE"
  | "ICON_UNSUPPORTED"
  | "ICON_INVALID"
  | "ICON_UPLOAD_FAILED"
  | "ZIP_STRUCTURE"
  | "ZIP_UNSUPPORTED"
  | "ZIP_TRAVERSAL"
  | "ZIP_SYMLINK"
  | "ZIP_ENTRY_MODE"
  | "ZIP_DUPLICATE_ENTRY"
  | "ZIP_OVERLAP"
  | "LIMIT_EXCEEDED"
  | "MANIFEST_INVALID"
  | "MANIFEST_VERSION_NOT_SEMVER"
  | "ABOUT_SUMMARY_TOO_LONG"
  | "LOCKFILE_INVALID"
  | "LOCKFILE_MISMATCH"
  | "UNDECLARED_FILE"
  | "MISSING_FILE"
  | "SIZE_MISMATCH"
  | "BOMB_SUSPECTED"
  | "HASH_MISMATCH";

export interface BundleIssue {
  code: BundleIssueCode;
  /** Entry path the issue concerns, when applicable. */
  path?: string;
  message: string;
}

export interface ValidateBundleOptions {
  /** Optionally retain unsigned files during validation, within this total byte budget. */
  collectUnsignedUpToBytes?: number;
  /** Caps to enforce. Defaults to `BUNDLE_LIMITS` from `limits.ts`. */
  limits?: BundleLimits;
  /**
   * Compute the SHA-256 of the whole archive (one extra sequential pass).
   * Callers that already hashed the bytes during download pass `false` and
   * use their own digest. Defaults to true.
   */
  computeArchiveSha256?: boolean;
  /**
   * Refuse an `about.summary` over the cap (`ABOUT_SUMMARY_TOO_LONG`). This is
   * a publish-time rule: pass `false` when reading a bundle that is already
   * published. Defaults to true.
   */
  enforceSummaryLimit?: boolean;
}

export interface ValidateBundleResult {
  /** Present only for a valid, unsigned archive within the requested collection budget. */
  unpacked?: UnpackedBundle;
  /** True when no issues were found. */
  ok: boolean;
  /** All problems found, in detection order. Empty when `ok`. */
  issues: BundleIssue[];
  /** Archive size in bytes. */
  compressedSize: number;
  /** Entry count, when the directory parsed. */
  entryCount?: number;
  /** Sum of lockfile-declared sizes plus reserved-file sizes, when computable. */
  totalDeclaredBytes?: number;
  /** SHA-256 (lowercase hex) of the whole archive, when requested and readable. */
  archiveSha256?: string;
  /** Parsed manifest, when present and valid. */
  manifest?: AgentManifest;
  /** Raw `agent.json` bytes, when present and within caps. */
  manifestBytes?: Uint8Array;
  /** Parsed lockfile, when present and valid. */
  lockfile?: Lockfile;
  /** Raw `ai.lock.json` bytes, when present and within caps. */
  lockfileBytes?: Uint8Array;
  /** Whether a `SIGNATURE.sigstore` entry is present (passed through unverified). */
  signed: boolean;
}

function zipErrorToIssue(err: ZipError): BundleIssue {
  return { code: err.code, path: err.path, message: err.message };
}

/** The first path that `files` lists twice, or undefined when every path is unique. */
function firstDuplicatePath(
  files: readonly { path: string }[],
): string | undefined {
  const seen = new Set<string>();
  for (const { path } of files) {
    if (seen.has(path)) return path;
    seen.add(path);
  }
  return undefined;
}

/**
 * Read a reserved entry (manifest/lockfile) with a byte cap enforced before
 * allocation, using the central directory's declared size.
 */
async function readCappedEntry(
  source: RandomAccessSource,
  entry: ZipEntry,
  cap: number,
  issues: BundleIssue[],
): Promise<Uint8Array | undefined> {
  if (entry.uncompressedSize > cap) {
    issues.push({
      code: "LIMIT_EXCEEDED",
      path: entry.path,
      message: `${entry.path} is ${entry.uncompressedSize} bytes (cap ${cap})`,
    });
    return undefined;
  }
  try {
    return await readEntryData(source, entry);
  } catch (err) {
    if (err instanceof ZipError) {
      issues.push(zipErrorToIssue(err));
      return undefined;
    }
    throw err;
  }
}

/**
 * Validate an `.axe` bundle from a random-access source. Never throws for
 * bundle-content problems — only for source I/O failures. Validation order is
 * cheapest-first so hostile bundles are rejected before any expensive work:
 * archive size → structure (directory walk, local-header agreement, overlap)
 * → caps → manifest/lockfile parse → declared-total cap → per-file
 * stream-inflate with declared-size abort + SHA-256.
 */
export async function validateBundle(
  source: RandomAccessSource,
  opts: ValidateBundleOptions = {},
): Promise<ValidateBundleResult> {
  const limits = opts.limits ?? BUNDLE_LIMITS;
  const issues: BundleIssue[] = [];
  const compressedSize = await source.size();

  const result: ValidateBundleResult = {
    ok: false,
    issues,
    compressedSize,
    signed: false,
  };

  if (compressedSize > limits.maxCompressedBundleBytes) {
    issues.push({
      code: "LIMIT_EXCEEDED",
      message: `bundle is ${compressedSize} bytes (cap ${limits.maxCompressedBundleBytes})`,
    });
    return result;
  }

  let directory: ZipDirectory;
  try {
    directory = await readDirectory(source);
  } catch (err) {
    if (err instanceof ZipError) {
      issues.push(zipErrorToIssue(err));
      return result;
    }
    throw err;
  }
  result.entryCount = directory.entries.length;

  // Canonical bundles carry no archive comment; a non-empty comment on a
  // published bundle is at best a re-zipped archive and at worst an EOCD
  // ambiguity trick.
  if (directory.commentLength !== 0) {
    issues.push({
      code: "ZIP_STRUCTURE",
      message: "archive comments are not allowed",
    });
  }
  if (directory.entries.length > limits.maxBundleEntries) {
    issues.push({
      code: "LIMIT_EXCEEDED",
      message: `bundle has ${directory.entries.length} entries (cap ${limits.maxBundleEntries})`,
    });
    return result;
  }
  const encoder = new TextEncoder();
  for (const entry of directory.entries) {
    if (encoder.encode(entry.path).byteLength > limits.maxPathLength) {
      issues.push({
        code: "LIMIT_EXCEEDED",
        path: entry.path,
        message: `entry path exceeds ${limits.maxPathLength} bytes`,
      });
    }
  }
  if (issues.length > 0) return result;

  const byPath = new Map(directory.entries.map((e) => [e.path, e]));
  const manifestEntry = byPath.get(RESERVED_FILES.manifest);
  const lockfileEntry = byPath.get(RESERVED_FILES.lockfile);
  result.signed = byPath.has(RESERVED_FILES.signature);

  if (!manifestEntry) {
    issues.push({
      code: "MISSING_FILE",
      path: RESERVED_FILES.manifest,
      message: `bundle is missing ${RESERVED_FILES.manifest}`,
    });
  }
  if (!lockfileEntry) {
    issues.push({
      code: "MISSING_FILE",
      path: RESERVED_FILES.lockfile,
      message: `bundle is missing ${RESERVED_FILES.lockfile}`,
    });
  }
  if (!manifestEntry || !lockfileEntry) return result;

  const manifestBytes = await readCappedEntry(
    source,
    manifestEntry,
    limits.maxManifestBytes,
    issues,
  );
  const lockfileBytes = await readCappedEntry(
    source,
    lockfileEntry,
    limits.maxLockfileBytes,
    issues,
  );
  if (!manifestBytes || !lockfileBytes) return result;
  result.manifestBytes = manifestBytes;
  result.lockfileBytes = lockfileBytes;

  let manifest: AgentManifest | undefined;
  try {
    manifest = parseManifest(new TextDecoder().decode(manifestBytes));
    result.manifest = manifest;
  } catch (err) {
    issues.push({
      code: "MANIFEST_INVALID",
      path: RESERVED_FILES.manifest,
      message: err instanceof Error ? err.message : String(err),
    });
  }
  // SemVer is a publish-time rule, not a parse-time one: `parseManifest`
  // stays lenient so stored rows keep parsing, and the validator (the one
  // gate every published bundle passes) is where a bad version is refused.
  if (manifest && !isSemVer(manifest.version)) {
    issues.push({
      code: "MANIFEST_VERSION_NOT_SEMVER",
      path: RESERVED_FILES.manifest,
      message: `agent.json: version "${manifest.version}" is not a SemVer version (expected MAJOR.MINOR.PATCH)`,
    });
  }
  // The Summary cap is a publish-time rule for the same reason: a stored
  // manifest from before the cap must keep parsing.
  const summaryError =
    opts.enforceSummaryLimit === false
      ? undefined
      : summaryLengthError(manifest?.about?.summary);
  if (summaryError !== undefined) {
    issues.push({
      code: "ABOUT_SUMMARY_TOO_LONG",
      path: RESERVED_FILES.manifest,
      message: `agent.json: ${summaryError}`,
    });
  }
  let lockfile: Lockfile | undefined;
  try {
    lockfile = parseLockfile(lockfileBytes);
    result.lockfile = lockfile;
  } catch (err) {
    issues.push({
      code: "LOCKFILE_INVALID",
      path: RESERVED_FILES.lockfile,
      message: err instanceof Error ? err.message : String(err),
    });
  }
  if (!manifest || !lockfile) return result;

  // `files` holds one entry per file (file-format.md §6.1). A path listed
  // twice would make the per-file loop below inflate and hash the same entry
  // again for each copy, so reject it before any file data is read.
  const duplicate = firstDuplicatePath(lockfile.files);
  if (duplicate !== undefined) {
    issues.push({
      code: "LOCKFILE_INVALID",
      path: RESERVED_FILES.lockfile,
      message: `ai.lock.json lists ${duplicate} more than once`,
    });
    return result;
  }

  const schedulePath = manifest.schedule?.promptPath?.replace(/^(\.\/)+/u, "");
  if (schedulePath !== undefined) {
    const scheduleEntry = byPath.get(schedulePath);
    const admitted = filesAllowlistAdmits(
      manifest.files,
      schedulePath,
      directory.entries.map((entry) => entry.path),
    );
    if (!scheduleEntry || !admitted) {
      issues.push({
        code: "MANIFEST_INVALID",
        path: schedulePath,
        message: "schedule.promptPath is missing or excluded by files",
      });
    } else {
      const text = await readCappedEntry(
        source,
        scheduleEntry,
        MANIFEST_LIMITS.maxSchedulePromptBytes,
        issues,
      );
      if (text) {
        try {
          const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
            text,
          );
          if (decoded.includes("\u0000"))
            throw new Error("schedule_prompt_contains_nul");
        } catch {
          issues.push({
            code: "MANIFEST_INVALID",
            path: schedulePath,
            message: "schedule.promptPath must be UTF-8 text without NUL",
          });
        }
      }
    }
  }

  if (
    lockfile.bundle.name !== manifest.name ||
    lockfile.bundle.version !== manifest.version ||
    lockfile.bundle.manifest_version !== manifest.manifestVersion
  ) {
    issues.push({
      code: "LOCKFILE_MISMATCH",
      path: RESERVED_FILES.lockfile,
      message: "lockfile bundle metadata disagrees with agent.json",
    });
  }

  // Cross-check central directory ↔ lockfile. Reserved generated files are
  // never declared; everything else must be declared exactly once with the
  // exact size the directory claims.
  const declared = new Map(lockfile.files.map((f) => [f.path, f]));
  for (const entry of directory.entries) {
    if (EXCLUDED_FROM_LOCK.has(entry.path)) continue;
    const decl = declared.get(entry.path);
    if (!decl) {
      issues.push({
        code: "UNDECLARED_FILE",
        path: entry.path,
        message: `bundle contains undeclared file: ${entry.path}`,
      });
      continue;
    }
    if (decl.size !== entry.uncompressedSize) {
      issues.push({
        code: "SIZE_MISMATCH",
        path: entry.path,
        message: `${entry.path} declared ${decl.size} bytes in lockfile, central directory says ${entry.uncompressedSize}`,
      });
    }
  }
  for (const decl of lockfile.files) {
    if (!byPath.has(decl.path)) {
      issues.push({
        code: "MISSING_FILE",
        path: decl.path,
        message: `bundle is missing file declared in lock: ${decl.path}`,
      });
    }
  }

  // Total-decompressed cap, from declarations alone — checked before any file
  // data is inflated.
  let totalDeclaredBytes = 0;
  for (const decl of lockfile.files) totalDeclaredBytes += decl.size;
  for (const path of EXCLUDED_FROM_LOCK) {
    const entry = byPath.get(path);
    if (entry) totalDeclaredBytes += entry.uncompressedSize;
  }
  result.totalDeclaredBytes = totalDeclaredBytes;
  if (totalDeclaredBytes > limits.maxTotalDecompressedBytes) {
    issues.push({
      code: "LIMIT_EXCEEDED",
      message: `bundle declares ${totalDeclaredBytes} decompressed bytes (cap ${limits.maxTotalDecompressedBytes})`,
    });
    return result;
  }
  if (issues.length > 0) return result;

  const collect =
    !result.signed &&
    totalDeclaredBytes <= (opts.collectUnsignedUpToBytes ?? -1);
  const files = new Map<string, Uint8Array>();
  if (collect) files.set(lockfileEntry.path, lockfileBytes);

  // Per-file streaming verification: inflate each declared entry with its
  // declared size as a hard output budget, hashing as we go.
  for (const decl of lockfile.files) {
    const entry = byPath.get(decl.path);
    if (!entry) continue; // already reported as MISSING_FILE
    const hasher = createHash("sha256");
    let produced: number;
    try {
      if (entry === manifestEntry) {
        produced = manifestBytes.length;
        hasher.update(manifestBytes);
        if (collect) files.set(entry.path, manifestBytes);
      } else {
        const bytes = collect ? new Uint8Array(decl.size) : undefined;
        let offset = 0;
        produced = await streamEntryData(source, entry, {
          maxOutputBytes: decl.size,
          onData: (chunk) => {
            hasher.update(chunk);
            bytes?.set(chunk, offset);
            offset += chunk.length;
          },
        });
        if (bytes) files.set(entry.path, bytes);
      }
    } catch (err) {
      if (err instanceof ZipError) {
        issues.push(zipErrorToIssue(err));
        continue;
      }
      throw err;
    }
    if (produced !== decl.size) {
      issues.push({
        code: "SIZE_MISMATCH",
        path: decl.path,
        message: `${decl.path} inflated to ${produced} bytes, lockfile declares ${decl.size}`,
      });
      continue;
    }
    const digest = hasher.digest("hex");
    if (digest !== decl.sha256) {
      issues.push({
        code: "HASH_MISMATCH",
        path: decl.path,
        message: `${decl.path} sha256 mismatch (declared ${decl.sha256}, actual ${digest})`,
      });
    }
  }

  // The lockfile's own hash is what a signature (if any) binds to; expose the
  // archive hash for content addressing when the caller didn't compute one.
  if (opts.computeArchiveSha256 !== false) {
    const hasher = createHash("sha256");
    const CHUNK = 8 * 1024 * 1024;
    let offset = 0;
    while (offset < compressedSize) {
      const len = Math.min(CHUNK, compressedSize - offset);
      hasher.update(await source.read(offset, len));
      offset += len;
    }
    result.archiveSha256 = hasher.digest("hex");
  }

  result.ok = issues.length === 0;
  if (result.ok && collect) {
    result.unpacked = {
      files,
      modes: new Map(
        directory.entries.map((entry) => [entry.path, entry.mode]),
      ),
    };
  }
  return result;
}
