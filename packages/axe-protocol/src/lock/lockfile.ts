import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { LOCKFILE_VERSION } from "../layout";
import {
  type FileEntry,
  sortByPath,
  type WalkDecision,
  walkBundleWithDecisions,
} from "./walker";

export interface LockfileFile {
  path: string;
  sha256: string;
  size: number;
}

export interface LockfileBundleMeta {
  name: string;
  version: string;
  manifest_version: number;
}

export interface Lockfile {
  lockfile_version: number;
  bundle: LockfileBundleMeta;
  files: LockfileFile[];
}

const LockfileVersionSchema = z.object({
  lockfile_version: z
    .number({ error: "ai.lock.json: missing or invalid lockfile_version" })
    .int("ai.lock.json: missing or invalid lockfile_version"),
});

const LockfileFileSchema = z.object({
  path: z.string({ error: "ai.lock.json: file path must be string" }),
  sha256: z
    .string({ error: "ai.lock.json: file sha256 must be 64 hex chars" })
    .regex(/^[0-9a-f]{64}$/, "ai.lock.json: file sha256 must be 64 hex chars"),
  size: z
    .number({ error: "ai.lock.json: file size must be non-negative integer" })
    .int("ai.lock.json: file size must be non-negative integer")
    .nonnegative("ai.lock.json: file size must be non-negative integer"),
});

const LockfileEnvelopeSchema = z.object({
  lockfile_version: z.number().int(),
  bundle: z.object(
    {
      name: z.string({
        error: "ai.lock.json: bundle requires string name and version",
      }),
      version: z.string({
        error: "ai.lock.json: bundle requires string name and version",
      }),
      manifest_version: z
        .number({
          error: "ai.lock.json: bundle.manifest_version must be integer",
        })
        .int("ai.lock.json: bundle.manifest_version must be integer"),
    },
    { error: "ai.lock.json: missing bundle object" },
  ),
  files: z.unknown().optional(),
});

/** SHA-256 hex digest of the file at `absPath`, read whole. */
export async function hashFile(absPath: string): Promise<string> {
  return hashBytes(await readFile(absPath));
}

/** SHA-256 hex digest of `bytes`; a string is hashed as UTF-8. */
export function hashBytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Walks `args.sourceDir` (honoring the manifest's `files` allowlist when
 * given) and hashes every file that ships. Returns the lockfile, the entries
 * behind it, and the walker's per-path decisions for the pack report.
 */
export async function buildLockfile(args: {
  sourceDir: string;
  bundle: LockfileBundleMeta;
  /** The manifest's `files`; undefined packs everything (see `walkBundle`). */
  files?: readonly string[];
}): Promise<{
  lockfile: Lockfile;
  entries: FileEntry[];
  decisions: WalkDecision[];
}> {
  const { entries, decisions } = await walkBundleWithDecisions(args.sourceDir, {
    files: args.files,
  });
  const files: LockfileFile[] = [];
  for (const entry of entries) {
    files.push({
      path: entry.path,
      sha256: await hashFile(entry.absPath),
      size: entry.size,
    });
  }
  return {
    lockfile: {
      lockfile_version: LOCKFILE_VERSION,
      bundle: args.bundle,
      files: sortByPath(files),
    },
    entries,
    decisions,
  };
}

/**
 * Deterministic JSON serializer for the lockfile.
 *
 * Key order is fixed by object-literal construction; `files` entries are sorted by path;
 * two-space indentation; single trailing newline. Determinism matters because the lockfile
 * bytes are the subject of the Sigstore signature.
 */
export function serializeLockfile(lock: Lockfile): Uint8Array {
  const ordered = {
    lockfile_version: lock.lockfile_version,
    bundle: {
      name: lock.bundle.name,
      version: lock.bundle.version,
      manifest_version: lock.bundle.manifest_version,
    },
    files: sortByPath(lock.files).map((f) => ({
      path: f.path,
      sha256: f.sha256,
      size: f.size,
    })),
  };
  const text = `${JSON.stringify(ordered, null, 2)}\n`;
  return new TextEncoder().encode(text);
}

export function parseLockfile(content: string | Uint8Array): Lockfile {
  const text =
    content instanceof Uint8Array ? new TextDecoder().decode(content) : content;
  let decoded: z.input<typeof LockfileEnvelopeSchema>;
  try {
    decoded = JSON.parse(text);
  } catch (cause) {
    const error = z.instanceof(Error).safeParse(cause);
    const message = error.success ? error.data.message : "unknown JSON error";
    throw new Error(`ai.lock.json: invalid JSON — ${message}`);
  }

  const parsedVersion = LockfileVersionSchema.safeParse(decoded);
  if (!parsedVersion.success) {
    throw new Error(parsedVersion.error.issues[0]?.message);
  }
  const version = parsedVersion.data.lockfile_version;
  if (version !== LOCKFILE_VERSION) {
    throw new Error(
      `ai.lock.json: unsupported lockfile_version ${version} (expected ${LOCKFILE_VERSION})`,
    );
  }

  const envelope = LockfileEnvelopeSchema.safeParse(decoded);
  if (!envelope.success) {
    throw new Error(envelope.error.issues[0]?.message);
  }
  if (!Array.isArray(envelope.data.files)) {
    throw new Error("ai.lock.json: files array missing");
  }
  const files: LockfileFile[] = [];
  for (const entry of envelope.data.files) {
    const file = LockfileFileSchema.safeParse(entry);
    if (!file.success) {
      throw new Error(file.error.issues[0]?.message);
    }
    files.push(file.data);
  }
  return {
    lockfile_version: envelope.data.lockfile_version,
    bundle: envelope.data.bundle,
    files,
  };
}
