// Deterministic zip writer for `.axe` bundles.
//
// Entries come either whole (`load()`) or in pieces (`open()`, read twice; see
// `StreamedBundleEntry`), and give identical bytes either way.
//
// Two entry points share one header-writing core:
//   - `packBundle(entries)` — in-memory, returns the whole archive as one
//     `Uint8Array`. The historical API; fine for kilobyte-scale bundles.
//   - `packBundleTo(entries, sink)` — chunked. A whole (`load()`) entry is
//     loaded, deflated and flushed one at a time, so peak memory is one entry
//     (raw + compressed) plus per-entry central-directory metadata. A streamed
//     (`open()`) entry is read in pieces, so its memory is one piece and its
//     compressed output, however large the file. This is the path for
//     gigabyte-scale bundles with vendored dependencies.
//
// ZIP64 is emitted **conditionally**: per-entry extra fields only when a size or
// offset crosses 0xFFFFFFFF, and the ZIP64 EOCD record + locator only when the
// entry count reaches 0xFFFF or the central directory crosses 0xFFFFFFFF.
// Small bundles therefore carry no ZIP64 bytes at all, which content-addressed
// keys depend on (see axe/specs/file-format.md §3.5, §3.7).
//
// Entry data goes through `./deflate`, never through `node:zlib` directly:
// the spec pins one deflate stream (reference zlib's), and the runtimes'
// built-in zlib builds each emit a different one.

import { z } from "zod";
import { sortByPath } from "../lock/walker";
import { createCanonicalDeflater, deflateCanonical } from "./deflate";

export interface BundleEntry {
  path: string;
  bytes: Uint8Array;
  /** Store the entry with mode `0755` instead of `0644`. Defaults to false. */
  executable?: boolean;
}

/**
 * Lazily-loaded pack input for `packBundleTo`. `load()` is called exactly once,
 * when the entry is about to be written, so callers can back it with
 * `readFile(...)` without holding the whole bundle in memory. An entry that
 * supplies both methods uses `load()`. If `load` is not callable, the packer
 * reads the entry through `open()`.
 */
export interface LazyBundleEntry {
  path: string;
  load(): Promise<Uint8Array> | Uint8Array;
  /** Store the entry with mode `0755` instead of `0644`. Defaults to false. */
  executable?: boolean;
}

/**
 * Pack input that supplies an entry's bytes in pieces, so memory does not grow
 * with the entry. `open()` is called **twice**, and each call must yield the
 * same bytes: a local header carries the CRC-32 and both sizes and the
 * format forbids data descriptors (file-format.md §3.1), so the first pass
 * measures (CRC-32, size, compressed size; nothing is kept) and the second
 * pass compresses again and writes. Sources that cannot be read twice must use
 * `LazyBundleEntry`. Packing throws if the CRC-32, uncompressed size, or
 * compressed size changes between reads. At that point the sink has received
 * the entry's header and data, so the caller must discard the partial archive.
 */
export interface StreamedBundleEntry {
  path: string;
  open(): AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  /** Store the entry with mode `0755` instead of `0644`. Defaults to false. */
  executable?: boolean;
}

const LoadMethodSchema = z.function();

/** Only entries with both field names need a runtime check to select their reader. */
function hasLoader(
  entry: LazyBundleEntry | StreamedBundleEntry,
): entry is LazyBundleEntry {
  return (
    "load" in entry &&
    (!("open" in entry) || LoadMethodSchema.safeParse(entry.load).success)
  );
}

/**
 * A `StreamedBundleEntry` gave different bytes on its second `open()` than on
 * its first, so the header already written for it is wrong. The sink holds a
 * partial archive that the caller must discard.
 */
export class StreamedEntryChangedError extends Error {
  constructor(readonly path: string) {
    super(`pack: ${path} yielded different bytes on its second read`);
    this.name = "StreamedEntryChangedError";
  }
}

/** Receives archive bytes in write order. May be backed by a file writer or an array. */
export type PackSink = (chunk: Uint8Array) => void | Promise<void>;

export interface PackResult {
  /** Total archive size in bytes. */
  byteLength: number;
  /** Number of entries written. */
  entryCount: number;
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;

const VERSION_NEEDED = 20;
const VERSION_NEEDED_ZIP64 = 45;
const VERSION_MADE_BY = 0x031e;
const GP_FLAG_UTF8 = 0x0800;
const COMPRESSION_DEFLATE = 8;
const DOS_DATE_1980_01_01 = 0x0021;
const DOS_TIME_MIDNIGHT = 0x0000;
// Unix permission bits in the high 16 bits of the central-directory external
// attributes, with NO file-type bits: every bundle ever packed carries
// `0o644 << 16`, and adding S_IFREG would change the bytes of a repack of
// unchanged source. These are the ONLY two values the packer emits, so packing
// stays reproducible (git tracks the execute bit and nothing else) —
// axe/specs/file-format.md §3.3. Decoders also accept the S_IFREG-tagged forms.
const EXTERNAL_ATTR_FILE = (0o644 << 16) >>> 0; // 0x01a40000
const EXTERNAL_ATTR_EXECUTABLE = (0o755 << 16) >>> 0; // 0x01ed0000

const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const EOCD_SIZE = 22;
const ZIP64_EOCD_SIZE = 56;
const ZIP64_EOCD_LOCATOR_SIZE = 20;

/** 32-bit zip fields use 0xFFFFFFFF as the "see ZIP64 extra field" sentinel. */
const U32_SENTINEL = 0xffffffff;
/** 16-bit entry counts use 0xFFFF as the ZIP64 sentinel. */
const U16_SENTINEL = 0xffff;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

/** CRC-32 of `data`; pass the previous result as `previous` to continue a running value. */
function crc32(data: Uint8Array, previous = 0): number {
  let c = (previous ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    c = (CRC_TABLE[(c ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface EntryMeasure {
  crc: number;
  uncompressedSize: number;
  compressedSize: number;
}

/**
 * Pass over an entry's chunks that compresses them, counts the compressed
 * bytes, and hands each compressed piece to `onCompressed` (a no-op when only
 * measuring). Memory is one input chunk plus its compressed output.
 */
async function runStreamed(
  entry: StreamedBundleEntry,
  onCompressed: PackSink,
): Promise<EntryMeasure> {
  const deflater = createCanonicalDeflater();
  const m: EntryMeasure = { crc: 0, uncompressedSize: 0, compressedSize: 0 };
  /** Account for each piece and wait for its sink before writing another. */
  const emit = async (pieces: Uint8Array[]) => {
    for (const piece of pieces) {
      m.compressedSize += piece.byteLength;
      await onCompressed(piece);
    }
  };
  for await (const chunk of entry.open()) {
    m.crc = crc32(chunk, m.crc);
    m.uncompressedSize += chunk.byteLength;
    await emit(deflater.push(chunk));
  }
  await emit(deflater.finish());
  return m;
}

/** Central-directory metadata retained per entry until the directory is written. */
interface CentralRecord extends EntryMeasure {
  nameBytes: Uint8Array;
  localHeaderOffset: number;
  externalAttrs: number;
}

/**
 * Build the ZIP64 extra field for a local file header. The local header
 * variant always carries both sizes (APPNOTE 4.5.3: fields appear when the
 * corresponding header field is 0xFFFFFFFF, and local headers set both).
 */
function zip64LocalExtra(
  uncompressedSize: number,
  compressedSize: number,
): Uint8Array {
  const extra = new Uint8Array(4 + 16);
  const v = new DataView(extra.buffer);
  v.setUint16(0, ZIP64_EXTRA_ID, true);
  v.setUint16(2, 16, true);
  v.setBigUint64(4, BigInt(uncompressedSize), true);
  v.setBigUint64(12, BigInt(compressedSize), true);
  return extra;
}

/**
 * Build the ZIP64 extra field for a central-directory record. Only the fields
 * whose 32-bit slots overflow are included, in APPNOTE order: uncompressed
 * size, compressed size, local header offset.
 */
function zip64CentralExtra(e: CentralRecord): Uint8Array {
  const values: number[] = [];
  if (e.uncompressedSize >= U32_SENTINEL) values.push(e.uncompressedSize);
  if (e.compressedSize >= U32_SENTINEL) values.push(e.compressedSize);
  if (e.localHeaderOffset >= U32_SENTINEL) values.push(e.localHeaderOffset);
  const extra = new Uint8Array(4 + values.length * 8);
  const v = new DataView(extra.buffer);
  v.setUint16(0, ZIP64_EXTRA_ID, true);
  v.setUint16(2, values.length * 8, true);
  values.forEach((value, i) => {
    v.setBigUint64(4 + i * 8, BigInt(value), true);
  });
  return extra;
}

/** Clamp a value into a 32-bit zip field, substituting the ZIP64 sentinel on overflow. */
function u32OrSentinel(value: number): number {
  return value >= U32_SENTINEL ? U32_SENTINEL : value;
}

/**
 * Compute the two 32-bit size fields (compressed, uncompressed) written into a
 * local file header. When the entry needs ZIP64, **both** fields must be the
 * sentinel `0xFFFFFFFF` — the real sizes live in the local ZIP64 extra, which
 * always carries both (see `zip64LocalExtra`). Sentinelizing only the field
 * that individually overflows (the old per-field `u32OrSentinel` behaviour)
 * produces a header that third-party parsers misread: they take the first
 * ZIP64 extra u64 as the size of whichever local field showed `0xFFFFFFFF`.
 * The central directory is different — there the extra holds only the fields
 * that overflow, so per-field sentinelizing is correct there. Exported for the
 * partial-overflow unit test, which cannot allocate a real >4 GiB entry.
 */
export function localHeaderSizeFields(
  needsZip64: boolean,
  compressedSize: number,
  uncompressedSize: number,
): [number, number] {
  if (needsZip64) return [U32_SENTINEL, U32_SENTINEL];
  return [compressedSize, uncompressedSize];
}

/**
 * Pack entries into a deterministic zip, flushing chunks to `sink` in write
 * order. Always-Deflate, as the canonical stream of `./deflate`; UTF-8 paths;
 * fixed DOS timestamp 1980-01-01 00:00; no comments; entries written in
 * bytewise-sorted path order; ZIP64 structures only when required. Two packs
 * of the same input produce byte-identical output on every runtime.
 *
 * Entry bytes are loaded and released one entry at a time; only
 * central-directory metadata (~60 bytes + path per entry) is retained.
 * If packing throws, the sink holds a partial archive and the caller must
 * discard it.
 */
export async function packBundleTo(
  entries: (LazyBundleEntry | StreamedBundleEntry)[],
  sink: PackSink,
): Promise<PackResult> {
  const sorted = sortByPath(entries);
  const encoder = new TextEncoder();

  const records: CentralRecord[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBytes = encoder.encode(entry.path);
    // A whole entry is compressed up front. A streamed one is measured now
    // and compressed again as it is written (see `StreamedBundleEntry`).
    let whole: Uint8Array | undefined;
    let streamedEntry: StreamedBundleEntry | undefined;
    let measure: EntryMeasure;
    if (hasLoader(entry)) {
      const bytes = await entry.load();
      whole = deflateCanonical(bytes);
      measure = {
        crc: crc32(bytes),
        uncompressedSize: bytes.byteLength,
        compressedSize: whole.byteLength,
      };
    } else {
      streamedEntry = entry;
      measure = await runStreamed(entry, () => {});
    }
    const record: CentralRecord = {
      nameBytes,
      ...measure,
      localHeaderOffset: offset,
      externalAttrs: entry.executable
        ? EXTERNAL_ATTR_EXECUTABLE
        : EXTERNAL_ATTR_FILE,
    };
    records.push(record);

    const needsZip64 =
      record.uncompressedSize >= U32_SENTINEL ||
      record.compressedSize >= U32_SENTINEL;
    const extra = needsZip64
      ? zip64LocalExtra(record.uncompressedSize, record.compressedSize)
      : new Uint8Array(0);

    const header = new Uint8Array(LOCAL_HEADER_SIZE);
    const view = new DataView(header.buffer);
    view.setUint32(0, LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(4, needsZip64 ? VERSION_NEEDED_ZIP64 : VERSION_NEEDED, true);
    view.setUint16(6, GP_FLAG_UTF8, true);
    view.setUint16(8, COMPRESSION_DEFLATE, true);
    view.setUint16(10, DOS_TIME_MIDNIGHT, true);
    view.setUint16(12, DOS_DATE_1980_01_01, true);
    view.setUint32(14, record.crc, true);
    const [localCompressed, localUncompressed] = localHeaderSizeFields(
      needsZip64,
      record.compressedSize,
      record.uncompressedSize,
    );
    view.setUint32(18, localCompressed, true);
    view.setUint32(22, localUncompressed, true);
    view.setUint16(26, nameBytes.byteLength, true);
    view.setUint16(28, extra.byteLength, true);

    await sink(header);
    await sink(nameBytes);
    if (extra.byteLength > 0) await sink(extra);
    if (whole) {
      await sink(whole);
    } else if (streamedEntry) {
      const written = await runStreamed(streamedEntry, sink);
      if (
        written.crc !== record.crc ||
        written.uncompressedSize !== record.uncompressedSize ||
        written.compressedSize !== record.compressedSize
      ) {
        throw new StreamedEntryChangedError(entry.path);
      }
    }
    offset +=
      LOCAL_HEADER_SIZE +
      nameBytes.byteLength +
      extra.byteLength +
      record.compressedSize;
  }

  const centralDirOffset = offset;
  for (const e of records) {
    const extra =
      e.uncompressedSize >= U32_SENTINEL ||
      e.compressedSize >= U32_SENTINEL ||
      e.localHeaderOffset >= U32_SENTINEL
        ? zip64CentralExtra(e)
        : new Uint8Array(0);

    const header = new Uint8Array(CENTRAL_HEADER_SIZE);
    const view = new DataView(header.buffer);
    view.setUint32(0, CENTRAL_DIR_HEADER_SIG, true);
    view.setUint16(4, VERSION_MADE_BY, true);
    view.setUint16(
      6,
      extra.byteLength > 0 ? VERSION_NEEDED_ZIP64 : VERSION_NEEDED,
      true,
    );
    view.setUint16(8, GP_FLAG_UTF8, true);
    view.setUint16(10, COMPRESSION_DEFLATE, true);
    view.setUint16(12, DOS_TIME_MIDNIGHT, true);
    view.setUint16(14, DOS_DATE_1980_01_01, true);
    view.setUint32(16, e.crc, true);
    view.setUint32(20, u32OrSentinel(e.compressedSize), true);
    view.setUint32(24, u32OrSentinel(e.uncompressedSize), true);
    view.setUint16(28, e.nameBytes.byteLength, true);
    view.setUint16(30, extra.byteLength, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, e.externalAttrs, true);
    view.setUint32(42, u32OrSentinel(e.localHeaderOffset), true);

    await sink(header);
    await sink(e.nameBytes);
    if (extra.byteLength > 0) await sink(extra);
    offset += CENTRAL_HEADER_SIZE + e.nameBytes.byteLength + extra.byteLength;
  }
  const centralDirSize = offset - centralDirOffset;

  const needsZip64Eocd =
    records.length >= U16_SENTINEL ||
    centralDirSize >= U32_SENTINEL ||
    centralDirOffset >= U32_SENTINEL;

  if (needsZip64Eocd) {
    const zip64Eocd = new Uint8Array(ZIP64_EOCD_SIZE);
    const v = new DataView(zip64Eocd.buffer);
    v.setUint32(0, ZIP64_EOCD_SIG, true);
    // Size of the record, not counting the leading 12 bytes (sig + this field).
    v.setBigUint64(4, BigInt(ZIP64_EOCD_SIZE - 12), true);
    v.setUint16(12, VERSION_NEEDED_ZIP64, true);
    v.setUint16(14, VERSION_NEEDED_ZIP64, true);
    v.setUint32(16, 0, true); // this disk
    v.setUint32(20, 0, true); // disk with central directory
    v.setBigUint64(24, BigInt(records.length), true);
    v.setBigUint64(32, BigInt(records.length), true);
    v.setBigUint64(40, BigInt(centralDirSize), true);
    v.setBigUint64(48, BigInt(centralDirOffset), true);
    await sink(zip64Eocd);

    const locator = new Uint8Array(ZIP64_EOCD_LOCATOR_SIZE);
    const lv = new DataView(locator.buffer);
    lv.setUint32(0, ZIP64_EOCD_LOCATOR_SIG, true);
    lv.setUint32(4, 0, true); // disk with the zip64 EOCD
    lv.setBigUint64(8, BigInt(offset), true);
    lv.setUint32(16, 1, true); // total disks
    await sink(locator);
    offset += ZIP64_EOCD_SIZE + ZIP64_EOCD_LOCATOR_SIZE;
  }

  const eocd = new Uint8Array(EOCD_SIZE);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, EOCD_SIG, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  const entryCount16 =
    records.length >= U16_SENTINEL ? U16_SENTINEL : records.length;
  ev.setUint16(8, entryCount16, true);
  ev.setUint16(10, entryCount16, true);
  ev.setUint32(12, u32OrSentinel(centralDirSize), true);
  ev.setUint32(16, u32OrSentinel(centralDirOffset), true);
  ev.setUint16(20, 0, true);
  await sink(eocd);
  offset += EOCD_SIZE;

  return { byteLength: offset, entryCount: records.length };
}

/**
 * Build a deterministic zip fully in memory. Wrapper over `packBundleTo`; the
 * byte output is identical. Prefer `packBundleTo` when the bundle may be large.
 */
export async function packBundle(entries: BundleEntry[]): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  await packBundleTo(
    entries.map((e) => ({
      path: e.path,
      load: () => e.bytes,
      executable: e.executable,
    })),
    (chunk) => {
      chunks.push(chunk);
      total += chunk.byteLength;
    },
  );
  const out = new Uint8Array(total);
  let p = 0;
  for (const chunk of chunks) {
    out.set(chunk, p);
    p += chunk.byteLength;
  }
  return out;
}
