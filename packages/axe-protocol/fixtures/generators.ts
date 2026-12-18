// Hostile-and-valid `.axe` bundle generators — the conformance corpus for the
// streaming validator and the in-memory reader.
//
// Fixtures are generated (not committed as binaries) so each attack is
// readable next to the code it targets. Every generator returns raw archive
// bytes; `validate.test.ts` runs each through BOTH the streaming validator
// (memory + file adapters) and `validateBundle`, asserting the
// verdicts agree per the expectations table there.
//
// Attacks are built two ways:
//   - lying metadata: assemble a structurally valid zip via `packBundle` with
//     a hand-written (dishonest) `ai.lock.json`;
//   - structural attacks: post-process packed bytes with a `DataView`, or
//     hand-assemble the archive byte-by-byte (overlap smuggling).

import { type BundleEntry, packBundle } from "../src/bundle/pack";
import { hashBytes } from "../src/lock/lockfile";

/** Minimal valid manifest for fixture bundles. */
const FIXTURE_MANIFEST = `{
  "name": "fixture-agent",
  "version": "1.0.0",
  "manifestVersion": 1,
  "entrypoint": "bun agent.js"
}
`;

const encoder = new TextEncoder();

interface FixtureFile {
  path: string;
  content: Uint8Array;
  /** Store as a 0755 executable entry. */
  executable?: boolean;
}

function file(path: string, content: string | Uint8Array): FixtureFile {
  return {
    path,
    content: content instanceof Uint8Array ? content : encoder.encode(content),
  };
}

interface LockEntryOverride {
  sha256?: string;
  size?: number;
  /** Drop the entry from the lockfile entirely. */
  omit?: boolean;
}

/**
 * Assemble a bundle: given files (excluding the lockfile), generate an honest
 * `ai.lock.json`, apply per-path overrides to make it lie, and pack.
 */
async function makeBundle(
  files: FixtureFile[],
  overrides: Record<string, LockEntryOverride> = {},
  extraLockEntries: Array<{ path: string; sha256: string; size: number }> = [],
  bundleMeta: { version: string } = { version: "1.0.0" },
): Promise<Uint8Array> {
  const lockFiles: Array<{ path: string; sha256: string; size: number }> = [];
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const override = overrides[f.path];
    if (override?.omit) continue;
    lockFiles.push({
      path: f.path,
      sha256: override?.sha256 ?? hashBytes(f.content),
      size: override?.size ?? f.content.byteLength,
    });
  }
  lockFiles.push(...extraLockEntries);
  lockFiles.sort((a, b) => (a.path < b.path ? -1 : 1));

  const lockfile = `${JSON.stringify(
    {
      lockfile_version: 1,
      bundle: {
        name: "fixture-agent",
        version: bundleMeta.version,
        manifest_version: 1,
      },
      files: lockFiles,
    },
    null,
    2,
  )}\n`;

  const entries: BundleEntry[] = [
    ...files.map((f) => ({
      path: f.path,
      bytes: f.content,
      executable: f.executable,
    })),
    { path: "ai.lock.json", bytes: encoder.encode(lockfile) },
  ];
  return await packBundle(entries);
}

/** Baseline files present in most fixtures. */
function baseFiles(): FixtureFile[] {
  return [file("agent.json", FIXTURE_MANIFEST), file("SOUL.md", "be kind\n")];
}

/** A fully well-formed small bundle. */
export async function validSmall(): Promise<Uint8Array> {
  return await makeBundle(baseFiles());
}

/**
 * A well-formed bundle whose `agent.json` version is not SemVer. Structurally
 * valid and lockfile-consistent, so the only thing wrong with it is the
 * publish-time version rule.
 */
export async function nonSemverVersion(): Promise<Uint8Array> {
  const manifest = `{\n  "name": "fixture-agent",\n  "version": "1",\n  "manifestVersion": 1,\n  "entrypoint": "bun agent.js"\n}\n`;
  return await makeBundle(
    [file("agent.json", manifest), file("SOUL.md", "be kind\n")],
    {},
    [],
    { version: "1" },
  );
}

/**
 * A well-formed bundle whose `about.summary` is 141 characters. Structurally
 * valid and lockfile-consistent, so the only thing wrong with it is the
 * publish-time summary cap.
 */
export async function overlongSummary(): Promise<Uint8Array> {
  const manifest = `{\n  "name": "fixture-agent",\n  "version": "1.0.0",\n  "manifestVersion": 1,\n  "about": { "summary": "${"a".repeat(141)}" },\n  "entrypoint": "bun agent.js"\n}\n`;
  return await makeBundle([
    file("agent.json", manifest),
    file("SOUL.md", "be kind\n"),
  ]);
}

/** A valid bundle with one entry stored as a 0755 executable (the packer's other mode). */
export async function executableEntry(): Promise<Uint8Array> {
  return await makeBundle([
    ...baseFiles(),
    { ...file("bin/run", "#!/bin/sh\n"), executable: true },
  ]);
}

/**
 * A valid bundle whose entries carry the S_IFREG-tagged attribute forms
 * (`0o100644`, `0o100755`) that other zip tools write for the same modes.
 * Our packer never emits the type bits, but decoders accept both forms.
 */
export async function regularFileTaggedEntries(): Promise<Uint8Array> {
  const bytes = await makeBundle([
    ...baseFiles(),
    file("bin/run", "#!/bin/sh\n"),
  ]);
  patchCentralDirectory(bytes, "SOUL.md", (view, offset) => {
    view.setUint32(offset + 38, (0o100644 << 16) >>> 0, true); // -rw-r--r--
  });
  return patchCentralDirectory(bytes, "bin/run", (view, offset) => {
    view.setUint32(offset + 38, (0o100755 << 16) >>> 0, true); // -rwxr-xr-x
  });
}

/** Entry whose external attributes are a regular file with a permission set other than 0644/0755. */
export async function unusualModeEntry(): Promise<Uint8Array> {
  const bytes = await validSmall();
  return patchCentralDirectory(bytes, "SOUL.md", (view, offset) => {
    view.setUint32(offset + 38, (0o104755 << 16) >>> 0, true); // setuid
  });
}

/** Entry whose external attributes mark it as a directory (S_IFDIR) despite a file path. */
export async function directoryModeEntry(): Promise<Uint8Array> {
  const bytes = await validSmall();
  return patchCentralDirectory(bytes, "SOUL.md", (view, offset) => {
    view.setUint32(offset + 38, (0o040755 << 16) >>> 0, true); // drwxr-xr-x
  });
}

/** A valid bundle with a multi-megabyte binary file (exercises chunked inflate). */
export async function validLarge(): Promise<Uint8Array> {
  const big = new Uint8Array(12 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = i % 251;
  return await makeBundle([...baseFiles(), file("vendor/blob.bin", big)]);
}

/** Path traversal: an entry named `../evil`. */
export async function traversalPath(): Promise<Uint8Array> {
  return await makeBundle([...baseFiles(), file("../evil", "pwned\n")]);
}

/** Absolute path entry. */
export async function absolutePath(): Promise<Uint8Array> {
  return await makeBundle([...baseFiles(), file("/etc/crontab", "pwned\n")]);
}

/**
 * A lockfile that lists `SOUL.md` `copies` extra times, each copy honest
 * (right hash and size). Without a uniqueness check a validator inflates and
 * hashes the one archive entry once per copy.
 */
export async function duplicateLockPaths(copies: number): Promise<Uint8Array> {
  const soul = file("SOUL.md", "be kind\n");
  const copy = {
    path: soul.path,
    sha256: hashBytes(soul.content),
    size: soul.content.byteLength,
  };
  return await makeBundle(
    [file("agent.json", FIXTURE_MANIFEST), soul],
    {},
    Array.from({ length: copies }, () => copy),
  );
}

/** Entry whose external attributes mark it as a symlink (S_IFLNK). */
export async function symlinkEntry(): Promise<Uint8Array> {
  const bytes = await makeBundle([
    ...baseFiles(),
    file("link.txt", "/etc/passwd"),
  ]);
  return patchCentralDirectory(bytes, "link.txt", (view, offset) => {
    view.setUint32(offset + 38, (0xa1a4 << 16) >>> 0, true); // lrw-r--r--
  });
}

/**
 * Zip bomb: the deflate stream inflates far past what the lockfile and
 * central directory declare. Both metadata layers claim `declaredSize` bytes;
 * the stream actually produces megabytes.
 */
export async function zipBomb(): Promise<Uint8Array> {
  const real = new Uint8Array(8 * 1024 * 1024); // zeros: compresses tiny, inflates big
  const declaredSize = 64;
  const declared = real.subarray(0, declaredSize);
  const bytes = await makeBundle([...baseFiles(), file("bomb.bin", real)], {
    "bomb.bin": { size: declaredSize, sha256: hashBytes(declared) },
  });
  // Make the central directory + local header agree with the lie so the bomb
  // is only detectable by actually inflating with a budget.
  return patchEntrySizes(bytes, "bomb.bin", { uncompressedSize: declaredSize });
}

/** A file present in the zip but absent from the lockfile. */
export async function undeclaredFile(): Promise<Uint8Array> {
  return await makeBundle([...baseFiles(), file("stowaway.txt", "hi\n")], {
    "stowaway.txt": { omit: true },
  });
}

/** A lockfile entry whose file is missing from the zip. */
export async function missingFile(): Promise<Uint8Array> {
  return await makeBundle(baseFiles(), {}, [
    { path: "ghost.txt", sha256: hashBytes("boo"), size: 3 },
  ]);
}

/** Lockfile sha256 doesn't match the file bytes. */
export async function hashMismatch(): Promise<Uint8Array> {
  return await makeBundle(baseFiles(), {
    "SOUL.md": { sha256: hashBytes("something else entirely") },
  });
}

/** Lockfile size doesn't match the central directory. */
export async function sizeMismatch(): Promise<Uint8Array> {
  return await makeBundle(baseFiles(), {
    "SOUL.md": { size: 9999 },
  });
}

/** EOCD claims more entries than the central directory holds. */
export async function lyingEocdCount(): Promise<Uint8Array> {
  const bytes = await validSmall();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  view.setUint16(eocd + 8, 7, true);
  view.setUint16(eocd + 10, 7, true);
  return bytes;
}

/** EOCD comment length that doesn't account for the actual trailing bytes. */
export async function commentTrick(): Promise<Uint8Array> {
  const bytes = await validSmall();
  const out = new Uint8Array(bytes.length + 8);
  out.set(bytes, 0);
  out.set(encoder.encode("trailer!"), bytes.length);
  // Comment length still says 0, but 8 bytes follow the EOCD.
  return out;
}

/** Central-directory record whose declared size lies about the deflate stream (truncation). */
export async function lyingCdSize(): Promise<Uint8Array> {
  const bytes = await validSmall();
  // Shrink SOUL.md's compressed size by 2: the deflate stream is cut short.
  return patchEntrySizes(bytes, "SOUL.md", { compressedSizeDelta: -2 });
}

/** Encrypted-entry flag set. */
export async function encryptedEntry(): Promise<Uint8Array> {
  const bytes = await validSmall();
  return patchCentralDirectory(bytes, "SOUL.md", (view, offset) => {
    view.setUint16(offset + 8, view.getUint16(offset + 8, true) | 0x0001, true);
  });
}

/** Entry path longer than the 512-byte cap. */
export async function pathTooLong(): Promise<Uint8Array> {
  return await makeBundle([
    ...baseFiles(),
    file(`deep/${"a".repeat(600)}.txt`, "x"),
  ]);
}

/**
 * Overlapping entries — hand-assembled archive where a second central-directory
 * record points into the middle of the first entry's data, which embeds a
 * counterfeit local header. A naive extractor that trusts the directory sees
 * two "files"; the bytes are shared. Entries use method=stored so the inner
 * header can be spliced byte-exactly.
 */
export async function overlappingEntries(): Promise<Uint8Array> {
  const inner = encoder.encode("smuggled");
  const innerName = encoder.encode("inner.txt");
  // Counterfeit local header + data for "inner.txt", embedded as outer's data.
  const innerLocal = new Uint8Array(30 + innerName.length + inner.length);
  {
    const v = new DataView(innerLocal.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 20, true);
    v.setUint16(6, 0x0800, true);
    v.setUint16(8, 0, true); // stored
    v.setUint32(14, crc32(inner), true);
    v.setUint32(18, inner.length, true);
    v.setUint32(22, inner.length, true);
    v.setUint16(26, innerName.length, true);
    innerLocal.set(innerName, 30);
    innerLocal.set(inner, 30 + innerName.length);
  }

  const outerName = encoder.encode("outer.bin");
  const outerData = innerLocal; // outer's stored data IS the counterfeit record
  const outerLocal = new Uint8Array(30 + outerName.length);
  {
    const v = new DataView(outerLocal.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 20, true);
    v.setUint16(6, 0x0800, true);
    v.setUint16(8, 0, true);
    v.setUint32(14, crc32(outerData), true);
    v.setUint32(18, outerData.length, true);
    v.setUint32(22, outerData.length, true);
    v.setUint16(26, outerName.length, true);
    outerLocal.set(outerName, 30);
  }

  const outerOffset = 0;
  const innerOffset = outerLocal.length; // points INSIDE outer's data region

  const cd: Uint8Array[] = [];
  const central = (
    name: Uint8Array,
    data: Uint8Array,
    localOffset: number,
  ): Uint8Array => {
    const rec = new Uint8Array(46 + name.length);
    const v = new DataView(rec.buffer);
    v.setUint32(0, 0x02014b50, true);
    v.setUint16(4, 0x031e, true);
    v.setUint16(6, 20, true);
    v.setUint16(8, 0x0800, true);
    v.setUint16(10, 0, true); // stored
    v.setUint32(16, crc32(data), true);
    v.setUint32(20, data.length, true);
    v.setUint32(24, data.length, true);
    v.setUint16(28, name.length, true);
    v.setUint32(38, (0o644 << 16) >>> 0, true);
    v.setUint32(42, localOffset, true);
    rec.set(name, 46);
    return rec;
  };
  cd.push(central(innerName, inner, innerOffset));
  cd.push(central(outerName, outerData, outerOffset));

  const body = concat([outerLocal, outerData]);
  const cdBytes = concat(cd);
  const eocd = new Uint8Array(22);
  {
    const v = new DataView(eocd.buffer);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(8, 2, true);
    v.setUint16(10, 2, true);
    v.setUint32(12, cdBytes.length, true);
    v.setUint32(16, body.length, true);
  }
  return concat([body, cdBytes, eocd]);
}

/** Valid ZIP64 bundle with >65534 entries (also exercises the entry-count path at scale). */
export async function zip64ManyEntries(): Promise<Uint8Array> {
  const count = 0xffff + 2;
  const files: FixtureFile[] = [file("agent.json", FIXTURE_MANIFEST)];
  for (let i = 0; i < count; i++) {
    files.push(file(`f/${String(i).padStart(7, "0")}.txt`, "x"));
  }
  return await makeBundle(files);
}

// --- Low-level helpers ---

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

/** CRC-32 (poly 0xEDB88320) over the given bytes. */
function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = (CRC_TABLE[(c ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Concatenate byte arrays. */
function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

/**
 * Locate the central-directory record for `name` and invoke `mutate` with a
 * view over the whole archive and the record's absolute offset. Used to inject
 * flags/attrs the honest packer never emits.
 */
function patchCentralDirectory(
  bytes: Uint8Array,
  name: string,
  mutate: (view: DataView, recordOffset: number) => void,
): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = bytes.length - 22;
  const total = view.getUint16(eocd + 10, true);
  let p = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let i = 0; i < total; i++) {
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const entryName = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (entryName === name) {
      mutate(view, p);
      return bytes;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`patchCentralDirectory: entry not found: ${name}`);
}

/**
 * Patch an entry's size fields in both the central directory and its local
 * header, so the two agree on a lie. `uncompressedSize` sets the uncompressed
 * field; `compressedSizeDelta` adjusts the compressed field (negative values
 * truncate the readable deflate stream).
 */
function patchEntrySizes(
  bytes: Uint8Array,
  name: string,
  opts: { uncompressedSize?: number; compressedSizeDelta?: number },
): Uint8Array {
  let localOffset = -1;
  patchCentralDirectory(bytes, name, (view, p) => {
    localOffset = view.getUint32(p + 42, true);
    if (opts.uncompressedSize !== undefined) {
      view.setUint32(p + 24, opts.uncompressedSize, true);
    }
    if (opts.compressedSizeDelta !== undefined) {
      view.setUint32(
        p + 20,
        view.getUint32(p + 20, true) + opts.compressedSizeDelta,
        true,
      );
    }
  });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (opts.uncompressedSize !== undefined) {
    view.setUint32(localOffset + 22, opts.uncompressedSize, true);
  }
  if (opts.compressedSizeDelta !== undefined) {
    view.setUint32(
      localOffset + 18,
      view.getUint32(localOffset + 18, true) + opts.compressedSizeDelta,
      true,
    );
  }
  return bytes;
}
