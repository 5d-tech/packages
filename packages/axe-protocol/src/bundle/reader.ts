// Random-access streaming zip reader — the hardened parsing core for `.axe`
// bundles. Every code path that touches untrusted archive bytes goes through
// this module: `unpackBundle` (in-memory convenience), the streaming validator
// (`bundle/validate.ts`), and the publish pipeline's container validator.
//
// Design constraints:
//   - Bounded memory. Directory metadata is materialized, file data never is:
//     entries are inflated in fixed-size chunks with a hard output budget
//     (zip-bomb defense) through `streamEntryData`.
//   - Random access, not streams. A `RandomAccessSource` is "size + read a
//     range"; the two adapters are an in-memory byte array and a local file
//     (positional reads through `node:fs`), where seeks are free.
//   - Fail closed. Structural lies (bad signatures, sentinel values without
//     ZIP64 records, local/central disagreement, multi-disk fields, comment
//     length not matching the actual tail) throw `ZipError` with a typed code.
//
// Error messages keep the historical `zip: ...` phrasing that existing tests
// and callers match on.

import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { posix } from "node:path";
import { createInflateRaw } from "node:zlib";

/** Byte-range reader over an archive. Implementations must return exactly `length` bytes or throw. */
export interface RandomAccessSource {
  size(): number | Promise<number>;
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** Adapter over bytes already in memory. */
export function memorySource(bytes: Uint8Array): RandomAccessSource {
  return {
    size: () => bytes.byteLength,
    read: async (offset, length) => {
      if (offset < 0 || offset + length > bytes.byteLength) {
        throw new ZipError("ZIP_STRUCTURE", "zip: read past end of archive");
      }
      return bytes.subarray(offset, offset + length);
    },
  };
}

/**
 * Adapter over a local file. Reads slices on demand; never loads the whole
 * file. Each read opens and closes its own handle: the source has no close
 * hook (callers such as the streaming validator hold it for the whole walk),
 * so a handle kept open would only be released by the garbage collector.
 * Reads are chunked in megabytes by every caller, so the per-read open is a
 * small fixed cost.
 */
export function fileSource(path: string): RandomAccessSource {
  return {
    size: async () => (await stat(path)).size,
    read: async (offset, length) => {
      const handle = await open(path, "r");
      try {
        const chunk = new Uint8Array(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(
            chunk,
            filled,
            length - filled,
            offset + filled,
          );
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        if (filled !== length) {
          throw new ZipError("ZIP_STRUCTURE", "zip: read past end of archive");
        }
        return chunk;
      } finally {
        await handle.close();
      }
    },
  };
}

/** Typed structural error codes; the validator maps these onto its issue vocabulary. */
export type ZipErrorCode =
  | "ZIP_STRUCTURE"
  | "ZIP_UNSUPPORTED"
  | "ZIP_TRAVERSAL"
  | "ZIP_SYMLINK"
  | "ZIP_ENTRY_MODE"
  | "ZIP_DUPLICATE_ENTRY"
  | "ZIP_OVERLAP"
  | "BOMB_SUSPECTED";

export class ZipError extends Error {
  constructor(
    readonly code: ZipErrorCode,
    message: string,
    readonly path?: string,
  ) {
    super(message);
    this.name = "ZipError";
  }
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
// const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;

const EOCD_SIZE = 22;
const ZIP64_EOCD_SIZE = 56;
const ZIP64_EOCD_LOCATOR_SIZE = 20;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;

const COMPRESSION_STORED = 0;
const COMPRESSION_DEFLATE = 8;

const U32_SENTINEL = 0xffffffff;
const U16_SENTINEL = 0xffff;

/** Unix file-type bits live in the top 16 bits of the external attributes. */
const S_IFMT = 0xf000;
const S_IFLNK = 0xa000;
const S_IFREG = 0x8000;
/** Permission bits, including setuid/setgid/sticky so those are never accepted. */
const S_PERM_MASK = 0o7777;

/**
 * The only two file modes a bundle entry may carry (axe/specs/file-format.md
 * §3.3): a plain file and an executable. Our packer writes the permission
 * bits with no file-type bits (`0o644 << 16`, `0o755 << 16`); the
 * S_IFREG-tagged forms other tools write for the same modes are accepted too.
 */
export const ZIP_ENTRY_MODE_FILE = 0o644;
export const ZIP_ENTRY_MODE_EXECUTABLE = 0o755;
export type ZipEntryMode =
  | typeof ZIP_ENTRY_MODE_FILE
  | typeof ZIP_ENTRY_MODE_EXECUTABLE;

/**
 * Classifies an entry's external attributes: the accepted mode, or a
 * `ZipError` for a symlink or any other type/permission class. Exported so
 * the validator's issue vocabulary and the reader agree on one rule.
 */
function entryModeFromAttrs(externalAttrs: number, name: string): ZipEntryMode {
  const unixMode = externalAttrs >>> 16;
  const type = unixMode & S_IFMT;
  if (type === S_IFLNK) {
    throw new ZipError(
      "ZIP_SYMLINK",
      `zip: symlink entries are not allowed: ${name}`,
      name,
    );
  }
  const perm = unixMode & S_PERM_MASK;
  if (
    (type === 0 || type === S_IFREG) &&
    (perm === ZIP_ENTRY_MODE_FILE || perm === ZIP_ENTRY_MODE_EXECUTABLE)
  ) {
    return perm;
  }
  throw new ZipError(
    "ZIP_ENTRY_MODE",
    `zip: entry mode must be a regular file with mode 0644 or 0755: ${name}`,
    name,
  );
}

/** Read chunk size for streaming reads/inflation. */
const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

export interface ZipEntry {
  path: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  externalAttrs: number;
  /** The Unix mode to apply on extract: `0o644` or `0o755` (nothing else parses). */
  mode: ZipEntryMode;
  /** Absolute offset of the first byte of compressed data (after local-header agreement check). */
  dataOffset: number;
}

export interface ZipDirectory {
  entries: ZipEntry[];
  /** Total archive size in bytes. */
  archiveSize: number;
  /** Offset of the first central-directory byte. */
  cdOffset: number;
  cdSize: number;
  /** Byte length of the EOCD comment (canonical bundles: 0). */
  commentLength: number;
  /** Whether ZIP64 structures were used. */
  zip64: boolean;
}

/** Path safety rules shared by the reader and the packer's spec (§3.3). */
export function isPathSafe(name: string): boolean {
  if (name.length === 0) return false;
  if (name.startsWith("/")) return false;
  if (name.includes("\0")) return false;
  if (name.endsWith("/")) return false;
  const normalized = posix.normalize(name);
  if (normalized.startsWith("../") || normalized === "..") return false;
  if (normalized !== name) return false;
  return true;
}

function u64ToNumber(value: bigint, field: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      `zip: ${field} exceeds the maximum supported size`,
    );
  }
  return Number(value);
}

interface Eocd {
  eocdOffset: number;
  totalEntries: number;
  cdSize: number;
  cdOffset: number;
  commentLength: number;
  zip64: boolean;
}

/**
 * Locate and parse the EOCD (and ZIP64 EOCD when present) from the archive
 * tail. The EOCD's comment length must exactly account for the bytes between
 * the record and end-of-file — a mismatched comment length is how ambiguous
 * "two EOCDs" archives smuggle a second central directory past naive parsers.
 */
async function readEocd(
  source: RandomAccessSource,
  archiveSize: number,
): Promise<Eocd> {
  if (archiveSize < EOCD_SIZE) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: end-of-central-directory record not found",
    );
  }
  const tailLength = Math.min(archiveSize, EOCD_SIZE + U16_SENTINEL);
  const tailStart = archiveSize - tailLength;
  const tail = await source.read(tailStart, tailLength);
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);

  let eocdRel = -1;
  for (let i = tail.length - EOCD_SIZE; i >= 0; i--) {
    if (
      tail[i] === 0x50 &&
      tail[i + 1] === 0x4b &&
      tail[i + 2] === 0x05 &&
      tail[i + 3] === 0x06
    ) {
      const commentLength = view.getUint16(i + 20, true);
      if (i + EOCD_SIZE + commentLength === tail.length) {
        eocdRel = i;
        break;
      }
      // Signature bytes that don't account for the tail are either file data
      // that happens to contain the signature, or a comment trick. Keep
      // scanning backward for a consistent record.
    }
  }
  if (eocdRel < 0) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: end-of-central-directory record not found",
    );
  }
  const eocdOffset = tailStart + eocdRel;
  const diskNumber = view.getUint16(eocdRel + 4, true);
  const cdStartDisk = view.getUint16(eocdRel + 6, true);
  const entriesOnDisk = view.getUint16(eocdRel + 8, true);
  const totalEntries16 = view.getUint16(eocdRel + 10, true);
  const cdSize32 = view.getUint32(eocdRel + 12, true);
  const cdOffset32 = view.getUint32(eocdRel + 16, true);
  const commentLength = view.getUint16(eocdRel + 20, true);

  const needsZip64 =
    totalEntries16 === U16_SENTINEL ||
    entriesOnDisk === U16_SENTINEL ||
    cdSize32 === U32_SENTINEL ||
    cdOffset32 === U32_SENTINEL ||
    diskNumber === U16_SENTINEL ||
    cdStartDisk === U16_SENTINEL;

  // Multi-disk archives are unsupported on every path. The classic 16-bit disk
  // fields must be 0 (single disk) or the 0xFFFF sentinel that defers to the
  // ZIP64 EOCD (whose own disk fields are verified below). This runs BEFORE the
  // ZIP64 branch: previously the check lived only in the non-ZIP64 branch, so a
  // ZIP64 archive (e.g. totalEntries16 === 0xFFFF) carrying a non-zero,
  // non-sentinel classic disk number slipped through.
  if (
    (diskNumber !== 0 && diskNumber !== U16_SENTINEL) ||
    (cdStartDisk !== 0 && cdStartDisk !== U16_SENTINEL)
  ) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: multi-disk archives are not supported",
    );
  }

  if (!needsZip64) {
    if (entriesOnDisk !== totalEntries16) {
      throw new ZipError(
        "ZIP_STRUCTURE",
        "zip: entry counts disagree between disk and total",
      );
    }
    return {
      eocdOffset,
      totalEntries: totalEntries16,
      cdSize: cdSize32,
      cdOffset: cdOffset32,
      commentLength,
      zip64: false,
    };
  }

  const locatorOffset = eocdOffset - ZIP64_EOCD_LOCATOR_SIZE;
  const locatorRel = eocdRel - ZIP64_EOCD_LOCATOR_SIZE;
  if (
    locatorOffset < 0 ||
    locatorRel < 0 ||
    view.getUint32(locatorRel, true) !== ZIP64_EOCD_LOCATOR_SIG
  ) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: zip64 sentinel present but zip64 locator missing",
    );
  }
  if (view.getUint32(locatorRel + 4, true) !== 0) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: multi-disk archives are not supported",
    );
  }
  if (view.getUint32(locatorRel + 16, true) > 1) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: multi-disk archives are not supported",
    );
  }
  const zip64EocdOffset = u64ToNumber(
    view.getBigUint64(locatorRel + 8, true),
    "zip64 EOCD offset",
  );
  if (zip64EocdOffset + ZIP64_EOCD_SIZE > archiveSize) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: zip64 end-of-central-directory record not found",
    );
  }
  const z64 = await source.read(zip64EocdOffset, ZIP64_EOCD_SIZE);
  const zv = new DataView(z64.buffer, z64.byteOffset, z64.byteLength);
  if (zv.getUint32(0, true) !== ZIP64_EOCD_SIG) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: zip64 end-of-central-directory record not found",
    );
  }
  if (zv.getUint32(16, true) !== 0 || zv.getUint32(20, true) !== 0) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: multi-disk archives are not supported",
    );
  }
  const entriesOnDisk64 = u64ToNumber(zv.getBigUint64(24, true), "entry count");
  const totalEntries = u64ToNumber(zv.getBigUint64(32, true), "entry count");
  if (entriesOnDisk64 !== totalEntries) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: entry counts disagree between disk and total",
    );
  }
  const cdSize = u64ToNumber(
    zv.getBigUint64(40, true),
    "central directory size",
  );
  const cdOffset = u64ToNumber(
    zv.getBigUint64(48, true),
    "central directory offset",
  );
  // The central directory must end exactly where the zip64 EOCD begins, and
  // the locator exactly where the EOCD begins.
  if (cdOffset + cdSize !== zip64EocdOffset) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: central directory bounds disagree with zip64 EOCD",
    );
  }
  return {
    eocdOffset,
    totalEntries,
    cdSize,
    cdOffset,
    commentLength,
    zip64: true,
  };
}

/** Entry size and offset fields that ZIP64 can expand beyond 32 bits. */
interface Zip64EntryFields {
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/**
 * Resolve an entry's 32-bit sentinel fields through its ZIP64 extra field.
 * Values appear in fixed order (uncompressed, compressed, offset), only for
 * slots holding the sentinel.
 */
function resolveZip64Fields(
  view: DataView,
  extraStart: number,
  extraLen: number,
  sizes: Zip64EntryFields,
): Zip64EntryFields {
  let { compressedSize, uncompressedSize, localHeaderOffset } = sizes;
  if (
    compressedSize !== U32_SENTINEL &&
    uncompressedSize !== U32_SENTINEL &&
    localHeaderOffset !== U32_SENTINEL
  ) {
    return { compressedSize, uncompressedSize, localHeaderOffset };
  }
  const extraEnd = extraStart + extraLen;
  let p = extraStart;
  while (p + 4 <= extraEnd) {
    const id = view.getUint16(p, true);
    const size = view.getUint16(p + 2, true);
    const dataStart = p + 4;
    if (dataStart + size > extraEnd) {
      throw new ZipError("ZIP_STRUCTURE", "zip: malformed extra field");
    }
    if (id === ZIP64_EXTRA_ID) {
      let q = dataStart;
      const readU64 = (field: string): number => {
        if (q + 8 > dataStart + size) {
          throw new ZipError(
            "ZIP_STRUCTURE",
            `zip: zip64 extra field missing ${field}`,
          );
        }
        const value = u64ToNumber(view.getBigUint64(q, true), field);
        q += 8;
        return value;
      };
      if (uncompressedSize === U32_SENTINEL) {
        uncompressedSize = readU64("uncompressed size");
      }
      if (compressedSize === U32_SENTINEL) {
        compressedSize = readU64("compressed size");
      }
      if (localHeaderOffset === U32_SENTINEL) {
        localHeaderOffset = readU64("local header offset");
      }
      return { compressedSize, uncompressedSize, localHeaderOffset };
    }
    p = dataStart + size;
  }
  throw new ZipError(
    "ZIP_STRUCTURE",
    "zip: zip64 sentinel present but zip64 extra field missing",
  );
}

/**
 * Read and validate the central directory, then verify each entry's local
 * header agrees with it (name, method, flags) and compute the data offset.
 * Enforces: no encryption/data descriptors, methods ∈ {stored, deflate},
 * UTF-8 names, path safety, external attributes that are a regular file with
 * mode 0644 or 0755 (symlinks and every other mode class rejected), no
 * duplicate paths, no overlapping entry byte ranges, and that all entry data
 * lies before the central directory.
 */
export async function readDirectory(
  source: RandomAccessSource,
): Promise<ZipDirectory> {
  const archiveSize = await source.size();
  const eocd = await readEocd(source, archiveSize);

  const directoryEnd = eocd.zip64
    ? eocd.cdOffset + eocd.cdSize // validated against the zip64 EOCD offset already
    : eocd.eocdOffset;
  if (!eocd.zip64 && eocd.cdOffset + eocd.cdSize !== directoryEnd) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: central directory bounds disagree with EOCD",
    );
  }
  if (eocd.cdOffset > archiveSize || eocd.cdSize > archiveSize) {
    throw new ZipError("ZIP_STRUCTURE", "zip: central directory out of range");
  }

  const cd = await source.read(eocd.cdOffset, eocd.cdSize);
  const view = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true });

  const seen = new Set<string>();
  const entries: ZipEntry[] = [];
  let p = 0;

  for (let i = 0; i < eocd.totalEntries; i++) {
    if (p + CENTRAL_HEADER_SIZE > cd.length) {
      throw new ZipError("ZIP_STRUCTURE", "zip: central directory truncated");
    }
    if (view.getUint32(p, true) !== CENTRAL_DIR_HEADER_SIG) {
      throw new ZipError(
        "ZIP_STRUCTURE",
        "zip: bad central directory header signature",
      );
    }
    const gpFlag = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const crc = view.getUint32(p + 16, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const diskStart = view.getUint16(p + 34, true);
    const externalAttrs = view.getUint32(p + 38, true);

    if ((gpFlag & 0x0001) !== 0) {
      throw new ZipError(
        "ZIP_UNSUPPORTED",
        "zip: encrypted entries are not allowed",
      );
    }
    if ((gpFlag & 0x0008) !== 0) {
      throw new ZipError(
        "ZIP_UNSUPPORTED",
        "zip: data descriptors are not allowed",
      );
    }
    if (p + CENTRAL_HEADER_SIZE + nameLen + extraLen + commentLen > cd.length) {
      throw new ZipError("ZIP_STRUCTURE", "zip: central directory truncated");
    }

    const nameBytes = cd.subarray(
      p + CENTRAL_HEADER_SIZE,
      p + CENTRAL_HEADER_SIZE + nameLen,
    );
    let name: string;
    try {
      name = decoder.decode(nameBytes);
    } catch {
      throw new ZipError("ZIP_UNSUPPORTED", "zip: filename is not valid UTF-8");
    }
    if (!isPathSafe(name)) {
      throw new ZipError(
        "ZIP_TRAVERSAL",
        `zip: unsafe entry path: ${name}`,
        name,
      );
    }
    if (method !== COMPRESSION_DEFLATE && method !== COMPRESSION_STORED) {
      throw new ZipError(
        "ZIP_UNSUPPORTED",
        `zip: unsupported compression method ${method} for ${name}`,
        name,
      );
    }
    if (diskStart !== 0 && diskStart !== U16_SENTINEL) {
      throw new ZipError(
        "ZIP_STRUCTURE",
        "zip: multi-disk archives are not supported",
      );
    }
    const mode = entryModeFromAttrs(externalAttrs, name);
    if (seen.has(name)) {
      throw new ZipError(
        "ZIP_DUPLICATE_ENTRY",
        `zip: duplicate entry path: ${name}`,
        name,
      );
    }
    seen.add(name);

    const resolved = resolveZip64Fields(
      view,
      p + CENTRAL_HEADER_SIZE + nameLen,
      extraLen,
      {
        compressedSize: view.getUint32(p + 20, true),
        uncompressedSize: view.getUint32(p + 24, true),
        localHeaderOffset: view.getUint32(p + 42, true),
      },
    );

    entries.push({
      path: name,
      method,
      crc32: crc,
      compressedSize: resolved.compressedSize,
      uncompressedSize: resolved.uncompressedSize,
      localHeaderOffset: resolved.localHeaderOffset,
      externalAttrs,
      mode,
      dataOffset: -1, // filled below after local-header agreement
    });

    p += CENTRAL_HEADER_SIZE + nameLen + extraLen + commentLen;
  }
  if (p !== cd.length) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      "zip: central directory size disagrees with its records",
    );
  }

  // Local-header agreement + data offsets, then overlap detection: entry byte
  // ranges must be disjoint and lie entirely before the central directory.
  // Overlapping ranges are the classic "two directories describe the same
  // bytes" smuggling vector.
  const encoder = new TextEncoder();
  for (const entry of entries) {
    if (entry.localHeaderOffset + LOCAL_HEADER_SIZE > eocd.cdOffset) {
      throw new ZipError(
        "ZIP_STRUCTURE",
        `zip: bad local file header signature for ${entry.path}`,
        entry.path,
      );
    }
    const header = await source.read(
      entry.localHeaderOffset,
      LOCAL_HEADER_SIZE,
    );
    const hv = new DataView(
      header.buffer,
      header.byteOffset,
      header.byteLength,
    );
    if (hv.getUint32(0, true) !== LOCAL_FILE_HEADER_SIG) {
      throw new ZipError(
        "ZIP_STRUCTURE",
        `zip: bad local file header signature for ${entry.path}`,
        entry.path,
      );
    }
    const localFlag = hv.getUint16(6, true);
    const localMethod = hv.getUint16(8, true);
    const localNameLen = hv.getUint16(26, true);
    const localExtraLen = hv.getUint16(28, true);
    if ((localFlag & 0x0009) !== 0) {
      throw new ZipError(
        "ZIP_UNSUPPORTED",
        `zip: local header flags disagree with central directory for ${entry.path}`,
        entry.path,
      );
    }
    if (localMethod !== entry.method) {
      throw new ZipError(
        "ZIP_STRUCTURE",
        `zip: local header disagrees with central directory for ${entry.path}`,
        entry.path,
      );
    }
    const expectedName = encoder.encode(entry.path);
    if (localNameLen !== expectedName.byteLength) {
      throw new ZipError(
        "ZIP_STRUCTURE",
        `zip: local header disagrees with central directory for ${entry.path}`,
        entry.path,
      );
    }
    const localName = await source.read(
      entry.localHeaderOffset + LOCAL_HEADER_SIZE,
      localNameLen,
    );
    for (let i = 0; i < localNameLen; i++) {
      if (localName[i] !== expectedName[i]) {
        throw new ZipError(
          "ZIP_STRUCTURE",
          `zip: local header disagrees with central directory for ${entry.path}`,
          entry.path,
        );
      }
    }
    entry.dataOffset =
      entry.localHeaderOffset +
      LOCAL_HEADER_SIZE +
      localNameLen +
      localExtraLen;
    if (entry.dataOffset + entry.compressedSize > eocd.cdOffset) {
      throw new ZipError(
        "ZIP_STRUCTURE",
        `zip: entry data out of range for ${entry.path}`,
        entry.path,
      );
    }
  }

  const byOffset = entries
    .slice()
    .sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
  let previousEnd = 0;
  for (const entry of byOffset) {
    if (entry.localHeaderOffset < previousEnd) {
      throw new ZipError(
        "ZIP_OVERLAP",
        `zip: overlapping entries at ${entry.path}`,
        entry.path,
      );
    }
    previousEnd = entry.dataOffset + entry.compressedSize;
  }
  if (previousEnd > eocd.cdOffset) {
    throw new ZipError("ZIP_STRUCTURE", "zip: entry data out of range");
  }

  return {
    entries,
    archiveSize,
    cdOffset: eocd.cdOffset,
    cdSize: eocd.cdSize,
    commentLength: eocd.commentLength,
    zip64: eocd.zip64,
  };
}

export interface StreamEntryOptions {
  /**
   * Hard cap on decompressed output. The stream aborts the moment inflate
   * output exceeds it — before the excess bytes are buffered anywhere. This is
   * the zip-bomb backstop; callers pass the lockfile-declared size.
   */
  maxOutputBytes: number;
  /** Receives decompressed chunks in order. Must not retain them past the call. */
  onData(chunk: Uint8Array): void;
}

/**
 * Decompress one entry from the source in fixed-size chunks with a hard
 * output budget. Returns the total decompressed byte count. Memory use is
 * O(chunk size), independent of entry size.
 */
export async function streamEntryData(
  source: RandomAccessSource,
  entry: ZipEntry,
  opts: StreamEntryOptions,
): Promise<number> {
  if (entry.dataOffset < 0) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      `zip: entry has no resolved data offset: ${entry.path}`,
      entry.path,
    );
  }

  if (entry.method === COMPRESSION_STORED) {
    let produced = 0;
    let offset = entry.dataOffset;
    let remaining = entry.compressedSize;
    while (remaining > 0) {
      const len = Math.min(STREAM_CHUNK_BYTES, remaining);
      const chunk = await source.read(offset, len);
      produced += chunk.byteLength;
      if (produced > opts.maxOutputBytes) {
        throw new ZipError(
          "BOMB_SUSPECTED",
          `zip: ${entry.path}: output exceeds declared size`,
          entry.path,
        );
      }
      opts.onData(chunk);
      offset += len;
      remaining -= len;
    }
    return produced;
  }

  const inflater = createInflateRaw();
  let produced = 0;
  let settled = false;

  return await new Promise<number>((resolve, reject) => {
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(err);
    };
    inflater.on("data", (chunk: Buffer) => {
      produced += chunk.byteLength;
      if (produced > opts.maxOutputBytes) {
        fail(
          new ZipError(
            "BOMB_SUSPECTED",
            `zip: ${entry.path}: output exceeds declared size`,
            entry.path,
          ),
        );
        return;
      }
      opts.onData(
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
      );
    });
    inflater.on("error", (err: Error) => {
      // Preserve the underlying zlib diagnostic (e.g. "invalid stored block
      // lengths", "incorrect header check") — without it, field debugging of a
      // corrupt/truncated deflate stream only sees the entry path.
      fail(
        new ZipError(
          "ZIP_STRUCTURE",
          `zip: ${entry.path}: invalid deflate stream: ${err.message}`,
          entry.path,
        ),
      );
    });
    inflater.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(produced);
      }
    });
    void (async () => {
      let offset = entry.dataOffset;
      let remaining = entry.compressedSize;
      while (remaining > 0 && !settled) {
        const len = Math.min(STREAM_CHUNK_BYTES, remaining);
        const chunk = await source.read(offset, len);
        offset += len;
        remaining -= len;
        if (!inflater.write(chunk)) {
          await new Promise<void>((drained) => inflater.once("drain", drained));
        }
      }
      if (!settled) inflater.end();
    })().catch(fail);
  });
}

/** What a caller expects of an entry's decompressed bytes. */
export interface ExpectedEntryContent {
  /** Uncompressed size in bytes. */
  size: number;
  /** SHA-256 of the uncompressed bytes, lowercase hex (the lockfile's value). */
  sha256: string;
}

/** An entry's decompressed bytes did not match what the caller expected. */
export class EntryContentMismatchError extends Error {
  constructor(
    readonly kind: "size" | "sha256",
    readonly path: string,
    message: string,
  ) {
    super(message);
    this.name = "EntryContentMismatchError";
  }
}

/**
 * Pull-based form of `streamEntryData`: yields one entry's decompressed
 * bytes in chunks, at the pace the consumer takes them, so a caller can
 * repack an entry without holding it in memory. Memory is O(chunk size).
 * The output is budgeted by `expected.size` (zip-bomb backstop) or, if
 * absent, by the central directory's size.
 *
 * With `expected`, the size and SHA-256 are checked as the bytes go by, and
 * the iterator throws `EntryContentMismatchError` after the last chunk, so a
 * consumer that finishes the loop without an error has seen exactly the
 * expected bytes. A chunk is a view that is valid until the next one is
 * requested.
 */
export async function* entryChunks(
  source: RandomAccessSource,
  entry: ZipEntry,
  expected?: ExpectedEntryContent,
): AsyncGenerator<Uint8Array, void, undefined> {
  const maxOutputBytes = expected?.size ?? entry.uncompressedSize;
  const hasher = expected ? createHash("sha256") : undefined;
  let produced = 0;
  const account = (chunk: Uint8Array) => {
    produced += chunk.byteLength;
    if (produced > maxOutputBytes) {
      throw new ZipError(
        "BOMB_SUSPECTED",
        `zip: ${entry.path}: output exceeds declared size`,
        entry.path,
      );
    }
    hasher?.update(chunk);
  };

  if (entry.dataOffset < 0) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      `zip: entry has no resolved data offset: ${entry.path}`,
      entry.path,
    );
  }
  if (entry.method === COMPRESSION_STORED) {
    for (let at = 0; at < entry.compressedSize; at += STREAM_CHUNK_BYTES) {
      const len = Math.min(STREAM_CHUNK_BYTES, entry.compressedSize - at);
      const chunk = await source.read(entry.dataOffset + at, len);
      account(chunk);
      yield chunk;
    }
  } else {
    const inflater = createInflateRaw();
    // A failure of the source itself (a disk or network error) is not a bad
    // archive: it is rethrown as it came, like on the stored path.
    let sourceError: unknown;
    // Feed compressed bytes at the pace the inflater drains them. A failure
    // here, or a bad stream, surfaces through the `for await` below.
    void (async () => {
      let offset = entry.dataOffset;
      let remaining = entry.compressedSize;
      while (remaining > 0 && !inflater.destroyed) {
        const len = Math.min(STREAM_CHUNK_BYTES, remaining);
        const chunk = await source.read(offset, len);
        // The consumer may have stopped while the read was in flight.
        if (inflater.destroyed) return;
        offset += len;
        remaining -= len;
        if (!inflater.write(chunk)) {
          await new Promise<void>((resolve) => {
            // Only one of the two fires: remove both, or each wait leaves a
            // listener behind.
            const done = () => {
              inflater.off("drain", done);
              inflater.off("close", done);
              resolve();
            };
            inflater.on("drain", done);
            inflater.on("close", done);
          });
        }
      }
      inflater.end();
    })().catch((err: Error) => {
      sourceError = err;
      inflater.destroy(err);
    });
    try {
      for await (const chunk of inflater) {
        const bytes = new Uint8Array(
          chunk.buffer,
          chunk.byteOffset,
          chunk.byteLength,
        );
        account(bytes);
        yield bytes;
      }
    } catch (err) {
      if (sourceError !== undefined) throw sourceError;
      if (err instanceof ZipError) throw err;
      throw new ZipError(
        "ZIP_STRUCTURE",
        `zip: ${entry.path}: invalid deflate stream: ${err instanceof Error ? err.message : String(err)}`,
        entry.path,
      );
    } finally {
      inflater.destroy();
    }
  }

  if (!expected && produced !== entry.uncompressedSize) {
    // Same check as `readEntryData`: the directory's size is the contract.
    throw new ZipError(
      "ZIP_STRUCTURE",
      `zip: ${entry.path}: uncompressed size mismatch`,
      entry.path,
    );
  }
  if (expected && hasher) {
    if (produced !== expected.size) {
      throw new EntryContentMismatchError(
        "size",
        entry.path,
        `${entry.path} inflated to ${produced} bytes, expected ${expected.size}`,
      );
    }
    const digest = hasher.digest("hex");
    if (digest !== expected.sha256) {
      throw new EntryContentMismatchError(
        "sha256",
        entry.path,
        `${entry.path} sha256 mismatch (expected ${expected.sha256}, actual ${digest})`,
      );
    }
  }
}

/**
 * Materialize one entry's decompressed bytes. Budgeted by the central
 * directory's declared uncompressed size and checked for exact agreement, so
 * callers never allocate more than the directory claims.
 */
export async function readEntryData(
  source: RandomAccessSource,
  entry: ZipEntry,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const produced = await streamEntryData(source, entry, {
    maxOutputBytes: entry.uncompressedSize,
    onData: (chunk) => {
      // streamEntryData may hand back views into shared buffers; copy since we retain.
      chunks.push(chunk.slice());
    },
  });
  if (produced !== entry.uncompressedSize) {
    throw new ZipError(
      "ZIP_STRUCTURE",
      `zip: ${entry.path}: uncompressed size mismatch`,
      entry.path,
    );
  }
  const out = new Uint8Array(produced);
  let p = 0;
  for (const chunk of chunks) {
    out.set(chunk, p);
    p += chunk.byteLength;
  }
  return out;
}
