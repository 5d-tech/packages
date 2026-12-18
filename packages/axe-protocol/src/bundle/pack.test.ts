// Unit tests for the deterministic zip writer and its inverse. Pack/unpack are
// tested together because the round-trip is the property that matters; the zip
// structural assertions and the archive vector guard the "byte-identical on
// every run and every runtime" guarantee that content addressing depends on.

import { describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLockfile, hashBytes, serializeLockfile } from "../lock/lockfile";
import { unpackBundle } from "../unpack";
import {
  type BundleEntry,
  localHeaderSizeFields,
  packBundle,
  packBundleTo,
} from "./pack";
import { memorySource } from "./reader";
import { validateBundle } from "./validate";

const EOCD_SIG = 0x06054b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;

function entry(path: string, content: string): BundleEntry {
  return { path, bytes: new TextEncoder().encode(content) };
}

describe("packBundle", () => {
  test("is reproducible: two packs of the same input are byte-identical", async () => {
    const entries = [entry("b.md", "bbb"), entry("a.md", "aaa")];
    const a = await packBundle(entries);
    const b = await packBundle(entries);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });

  // The two archive vectors of axe/specs/file-format.md §3.8. Both expected values
  // come from axe/specs/reference-encoder.py, an independent encoder written from
  // the spec with reference zlib, never from this packer. They must hold on
  // every runtime; cli/scripts/smoke-node.ts re-checks packing under Node.
  const vectorText = (content: string) => new TextEncoder().encode(content);
  const VECTOR_MANIFEST = vectorText(
    '{\n  "name": "vector",\n  "version": "0.1.0",\n  "manifestVersion": 1,\n  "entrypoint": "bin/run.sh"\n}\n',
  );

  test("matches the framing vector of §3.8", async () => {
    // Pins entry order, both modes, an empty entry, and every header field.
    // It does NOT pin the deflate stream: these entries are so small that
    // every deflate implementation compresses them to the same bytes.
    const bytes = await packBundle([
      { path: "skills/empty.md", bytes: new Uint8Array(0) },
      {
        path: "bin/run.sh",
        bytes: vectorText("#!/bin/sh\nexec echo vector\n"),
        executable: true,
      },
      { path: "agent.json", bytes: VECTOR_MANIFEST },
      { path: "SOUL.md", bytes: vectorText("# Soul\n\nBe brief.\n") },
    ]);
    expect(bytes.byteLength).toBe(541);
    expect(hashBytes(bytes)).toBe(
      "f3ef5c34e3cc5f59dfaf0c9987efd8587a300e1aeae9fd20597a6b99a60d7e44",
    );
  });

  test("matches the compression vector of §3.8 (the packer writes the canonical stream)", async () => {
    // Carries the two large §3.8 inputs, which `node:zlib` compresses to
    // different bytes under Node and under Bun. This is the test that fails if
    // the packer ever stops going through ./deflate: deflate.test.ts guards
    // the encoder, this guards the packer's use of it.
    let lines = "";
    for (let i = 0; i < 20000; i += 1) {
      lines += `line ${i}: the quick brown fox jumps over the lazy dog\n`;
    }
    const entries = [
      { path: "docs/lines.txt", bytes: vectorText(lines) },
      {
        path: "data/noise.bin",
        bytes: Uint8Array.from(
          { length: 65536 },
          (_, i) => (i * 2654435761) >>> 24,
        ),
      },
      { path: "agent.json", bytes: VECTOR_MANIFEST },
    ];
    const bytes = await packBundle(entries);
    expect(bytes.byteLength).toBe(54924);
    expect(hashBytes(bytes)).toBe(
      "21eacf0ce69e0c282c134ada8732289297fdfbfda77d114bb00704a2312892ae",
    );

    // The chunked writer must produce the same archive.
    const chunks: Uint8Array[] = [];
    await packBundleTo(
      entries.map((e) => ({ path: e.path, load: () => e.bytes })),
      (chunk) => {
        chunks.push(chunk.slice());
      },
    );
    expect(hashBytes(Buffer.concat(chunks))).toBe(hashBytes(bytes));
  });

  test("matches the complete agent file vector of §6.3 (lockfile included)", async () => {
    // The framing vector's files, written to disk so the lockfile comes from
    // the real walker (which reads the execute bit), then serialized, packed
    // with ai.lock.json, and checked by the integrity checker. Both expected
    // digests come from axe/specs/reference-encoder.py.
    const dir = await mkdtemp(join(tmpdir(), "axe-agent-file-vector-"));
    try {
      await mkdir(join(dir, "skills"));
      await mkdir(join(dir, "bin"));
      await writeFile(join(dir, "skills/empty.md"), "");
      await writeFile(join(dir, "bin/run.sh"), "#!/bin/sh\nexec echo vector\n");
      await chmod(join(dir, "bin/run.sh"), 0o755);
      await writeFile(join(dir, "agent.json"), VECTOR_MANIFEST);
      await writeFile(join(dir, "SOUL.md"), "# Soul\n\nBe brief.\n");

      const { lockfile, entries } = await buildLockfile({
        sourceDir: dir,
        bundle: { name: "vector", version: "0.1.0", manifest_version: 1 },
      });
      const lockfileBytes = serializeLockfile(lockfile);
      expect(lockfileBytes.byteLength).toBe(705);
      expect(hashBytes(lockfileBytes)).toBe(
        "a0ef512f0716946b46b6f327d0d8c38de2f44dbb169519ec97b2315523d0eaf9",
      );

      const bundleEntries: BundleEntry[] = [];
      for (const fileEntry of entries) {
        bundleEntries.push({
          path: fileEntry.path,
          bytes: await readFile(fileEntry.absPath),
          executable: fileEntry.executable,
        });
      }
      bundleEntries.push({ path: "ai.lock.json", bytes: lockfileBytes });
      const bytes = await packBundle(bundleEntries);
      expect(bytes.byteLength).toBe(1002);
      expect(hashBytes(bytes)).toBe(
        "c58fb40f31bc11e0284f512c98a4c7743d5fa627f47c8ab2ae2cb6e0d6d65da6",
      );

      const checked = await validateBundle(memorySource(bytes));
      expect(checked.issues).toEqual([]);
      expect(checked.ok).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("input order does not affect output (entries are path-sorted)", async () => {
    const forward = await packBundle([entry("a.md", "a"), entry("b.md", "b")]);
    const reverse = await packBundle([entry("b.md", "b"), entry("a.md", "a")]);
    expect(Buffer.from(forward).equals(Buffer.from(reverse))).toBe(true);
  });

  test("emits a deterministic EOCD with no archive comment", async () => {
    const bytes = await packBundle([entry("a.md", "a"), entry("b.md", "b")]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = bytes.length - 22;
    expect(view.getUint32(eocd, true)).toBe(EOCD_SIG);
    expect(view.getUint16(eocd + 10, true)).toBe(2); // total entries
    expect(view.getUint16(eocd + 20, true)).toBe(0); // comment length
  });

  test("uses the deterministic 1980-01-01 timestamp on central headers", async () => {
    const bytes = await packBundle([entry("a.md", "a")]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = bytes.length - 22;
    const cdOffset = view.getUint32(eocd + 16, true);
    expect(view.getUint32(cdOffset, true)).toBe(CENTRAL_DIR_SIG);
    expect(view.getUint16(cdOffset + 12, true)).toBe(0x0000); // 00:00:00
    expect(view.getUint16(cdOffset + 14, true)).toBe(0x0021); // 1980-01-01
  });

  test("stores exactly two external-attribute values: 0644 and 0755, no type bits", async () => {
    const bytes = await packBundle([
      entry("a.md", "a"),
      { ...entry("run.sh", "#!/bin/sh\n"), executable: true },
    ]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = bytes.length - 22;
    let p = view.getUint32(eocd + 16, true);
    const attrs: Record<string, number> = {};
    for (let i = 0; i < 2; i++) {
      const nameLen = view.getUint16(p + 28, true);
      const name = new TextDecoder().decode(
        bytes.subarray(p + 46, p + 46 + nameLen),
      );
      attrs[name] = view.getUint32(p + 38, true);
      p += 46 + nameLen;
    }
    expect(attrs).toEqual({ "a.md": 0x01a40000, "run.sh": 0x01ed0000 });
  });

  test("a mode change alone changes the bytes; the same mode reproduces them", async () => {
    const plain = await packBundle([entry("run.sh", "#!/bin/sh\n")]);
    const plainAgain = await packBundle([entry("run.sh", "#!/bin/sh\n")]);
    const executable = await packBundle([
      { ...entry("run.sh", "#!/bin/sh\n"), executable: true },
    ]);
    expect(Buffer.from(plain).equals(Buffer.from(plainAgain))).toBe(true);
    expect(Buffer.from(plain).equals(Buffer.from(executable))).toBe(false);
    expect(plain.byteLength).toBe(executable.byteLength);
  });
});

describe("packBundle + unpackBundle round-trip", () => {
  test("recovers every file's exact bytes, including binary", async () => {
    const binary = new Uint8Array([0, 1, 2, 255, 254, 0, 128]);
    const entries: BundleEntry[] = [
      entry("agent.json", '{"name":"wiz"}\n'),
      entry("nested/skill.md", "# skill"),
      { path: "blob.bin", bytes: binary },
    ];
    const { files } = await unpackBundle(await packBundle(entries));
    expect(files.size).toBe(3);
    expect(new TextDecoder().decode(files.get("agent.json"))).toBe(
      '{"name":"wiz"}\n',
    );
    expect(new TextDecoder().decode(files.get("nested/skill.md"))).toBe(
      "# skill",
    );
    expect(files.get("blob.bin")).toEqual(binary);
  });

  test("round-trips an empty file", async () => {
    const { files } = await unpackBundle(
      await packBundle([{ path: "empty", bytes: new Uint8Array() }]),
    );
    expect(files.get("empty")?.byteLength).toBe(0);
  });

  test("round-trips the executable bit as a 0755 mode", async () => {
    const { files, modes } = await unpackBundle(
      await packBundle([
        entry("a.md", "a"),
        { ...entry("bin/run", "#!/bin/sh\n"), executable: true },
      ]),
    );
    expect(files.size).toBe(2);
    expect(modes.get("a.md")).toBe(0o644);
    expect(modes.get("bin/run")).toBe(0o755);
  });
});

describe("unpackBundle", () => {
  test("throws when the end-of-central-directory record is missing", async () => {
    await expect(unpackBundle(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(
      /end-of-central-directory/,
    );
  });

  test("rejects multi-disk archives", async () => {
    const bytes = await packBundle([entry("a.md", "a")]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    view.setUint16(bytes.length - 22 + 4, 1, true); // EOCD disk number
    await expect(unpackBundle(bytes)).rejects.toThrow(/multi-disk/);
  });
});

describe("byte-identity guarantee", () => {
  // Existing bundles are content-addressed over their raw bytes. This golden
  // hash pins the exact output of the packer for a fixed input; if it ever
  // changes, a re-pack of unchanged source no longer reproduces a previously
  // packed bundle's identity. Do NOT update the constant without understanding
  // that consequence (see axe/specs/file-format.md §3.5). The executable-bit
  // change deliberately left this constant alone: a non-executable entry is
  // still stored as `0o644 << 16` with no file-type bits.
  test("small-bundle output is frozen (golden sha256)", async () => {
    const bytes = await packBundle([
      entry("agent.json", '{"name":"wiz"}\n'),
      { path: "empty", bytes: new Uint8Array() },
      entry("nested/skill.md", "# skill"),
      { path: "blob.bin", bytes: new Uint8Array([0, 1, 2, 255, 254, 0, 128]) },
    ]);
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(bytes);
    expect(hasher.digest("hex")).toBe(
      "223e41a4dc5ab062449b199e17e6d557c6882bef50920aaee851dd971efeb2fa",
    );
  });

  test("small bundles contain no ZIP64 structures", async () => {
    const bytes = await packBundle([entry("a.md", "a"), entry("b.md", "b")]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i + 4 <= bytes.length; i++) {
      const sig = view.getUint32(i, true);
      expect(sig === ZIP64_EOCD_SIG || sig === ZIP64_EOCD_LOCATOR_SIG).toBe(
        false,
      );
    }
    const eocd = bytes.length - 22;
    expect(view.getUint16(eocd + 10, true)).toBe(2);
    expect(view.getUint32(eocd + 16, true)).not.toBe(0xffffffff);
  });
});

describe("packBundleTo", () => {
  test("chunked output is byte-identical to packBundle", async () => {
    const entries = [
      entry("agent.json", '{"name":"x"}\n'),
      entry("deep/nested/file.txt", "hello".repeat(1000)),
      { path: "empty", bytes: new Uint8Array() },
    ];
    const whole = await packBundle(entries);
    const chunks: Uint8Array[] = [];
    const result = await packBundleTo(
      entries.map((e) => ({ path: e.path, load: async () => e.bytes })),
      (chunk) => {
        chunks.push(chunk);
      },
    );
    const streamed = Buffer.concat(chunks);
    expect(streamed.equals(Buffer.from(whole))).toBe(true);
    expect(result.byteLength).toBe(whole.byteLength);
    expect(result.entryCount).toBe(3);
  });
});

describe("ZIP64", () => {
  // 65535 (0xFFFF) entries is the 16-bit EOCD sentinel: the packer must emit a
  // ZIP64 EOCD record + locator, and the reader must follow them. Entries are
  // tiny so this stays fast.
  test("archives with 65535+ entries round-trip through ZIP64", async () => {
    const count = 0xffff + 3;
    const shared = new TextEncoder().encode("x");
    const entries: BundleEntry[] = Array.from({ length: count }, (_, i) => ({
      path: `f/${String(i).padStart(7, "0")}`,
      bytes: shared,
    }));
    const bytes = await packBundle(entries);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    const eocd = bytes.length - 22;
    expect(view.getUint32(eocd, true)).toBe(EOCD_SIG);
    expect(view.getUint16(eocd + 10, true)).toBe(0xffff); // sentinel
    const locator = eocd - 20;
    expect(view.getUint32(locator, true)).toBe(ZIP64_EOCD_LOCATOR_SIG);
    const zip64Eocd = Number(view.getBigUint64(locator + 8, true));
    expect(view.getUint32(zip64Eocd, true)).toBe(ZIP64_EOCD_SIG);
    expect(Number(view.getBigUint64(zip64Eocd + 32, true))).toBe(count);

    const { files } = await unpackBundle(bytes);
    expect(files.size).toBe(count);
    expect(files.get("f/0000000")).toEqual(shared);
    expect(files.get(`f/${String(count - 1).padStart(7, "0")}`)).toEqual(
      shared,
    );
  }, 30_000);

  // A ZIP64 archive sets the classic EOCD entry-count field to the 0xFFFF
  // sentinel, which routes the reader into the ZIP64 branch. A non-zero classic
  // disk number must STILL be rejected there — otherwise a multi-disk archive
  // could smuggle past the disk check that only the non-ZIP64 branch used to
  // apply. Take a valid ZIP64 archive and set its classic disk number.
  test("rejects a non-zero classic disk number on a ZIP64 archive", async () => {
    const count = 0xffff + 3;
    const shared = new TextEncoder().encode("x");
    const bytes = await packBundle(
      Array.from({ length: count }, (_, i) => ({
        path: `f/${String(i).padStart(7, "0")}`,
        bytes: shared,
      })),
    );
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = bytes.length - 22;
    expect(view.getUint16(eocd + 10, true)).toBe(0xffff); // ZIP64 sentinel
    view.setUint16(eocd + 4, 1, true); // classic EOCD disk number → non-zero
    await expect(unpackBundle(bytes)).rejects.toThrow(/multi-disk/);
  }, 30_000);

  // Regression for the partial-overflow local-header bug: when only ONE of the
  // two sizes crosses 0xFFFFFFFF, spec §3.7 still requires BOTH local-header
  // size fields to be the sentinel (the local ZIP64 extra always carries both).
  // A genuine >4 GiB entry is infeasible to allocate in a unit test, so we test
  // the extracted size-field logic directly with synthetic sizes.
  describe("local-header size fields (partial overflow)", () => {
    const U32_SENTINEL = 0xffffffff;

    test("both fields are sentinel when only the uncompressed size overflows", () => {
      expect(localHeaderSizeFields(true, 100, 5 * 1024 ** 3)).toEqual([
        U32_SENTINEL,
        U32_SENTINEL,
      ]);
    });

    test("both fields are sentinel when only the compressed size overflows", () => {
      expect(localHeaderSizeFields(true, 5 * 1024 ** 3, 100)).toEqual([
        U32_SENTINEL,
        U32_SENTINEL,
      ]);
    });

    test("real sizes are preserved when ZIP64 is not needed", () => {
      expect(localHeaderSizeFields(false, 100, 200)).toEqual([100, 200]);
    });
  });
});
