// Tests for the in-memory unpack path: the publish caps it now enforces
// (entry count, path length, total decompressed size) and the multi-disk
// rejection that must hold on the ZIP64 code path, not just the classic one.

import { describe, expect, test } from "bun:test";
import { type BundleEntry, packBundle } from "./bundle/pack";
import { BUNDLE_LIMITS } from "./limits";
import { unpackBundle } from "./unpack";

const U16_SENTINEL = 0xffff;

function entry(path: string, content: string): BundleEntry {
  return { path, bytes: new TextEncoder().encode(content) };
}

describe("unpackBundle cap enforcement", () => {
  test("rejects a bundle with more entries than the entry-count cap", async () => {
    const bytes = await packBundle([entry("a", "a"), entry("b", "b")]);
    await expect(
      unpackBundle(bytes, { ...BUNDLE_LIMITS, maxBundleEntries: 1 }),
    ).rejects.toThrow(/entry count 2 exceeds limit 1/);
  });

  test("rejects a bundle whose path exceeds the path-length cap", async () => {
    const bytes = await packBundle([entry("a-long-path.md", "x")]);
    await expect(
      unpackBundle(bytes, { ...BUNDLE_LIMITS, maxPathLength: 4 }),
    ).rejects.toThrow(/path length \d+ exceeds limit 4/);
  });

  test("rejects a bundle whose total declared decompressed size exceeds the cap", async () => {
    const bytes = await packBundle([
      entry("a", "aaaaaaaaaa"),
      entry("b", "bbbbbbbbbb"),
    ]);
    // Two 10-byte entries = 20 bytes total; cap at 15 must trip on the second.
    await expect(
      unpackBundle(bytes, { ...BUNDLE_LIMITS, maxTotalDecompressedBytes: 15 }),
    ).rejects.toThrow(/total decompressed size exceeds limit 15/);
  });

  test("accepts a normal bundle under the default caps", async () => {
    const bytes = await packBundle([entry("agent.json", "{}\n")]);
    const { files, modes } = await unpackBundle(bytes);
    expect(new TextDecoder().decode(files.get("agent.json"))).toBe("{}\n");
    expect(modes.get("agent.json")).toBe(0o644);
  });

  test("rejects an entry whose mode is neither 0644 nor 0755", async () => {
    const bytes = await packBundle([entry("agent.json", "{}\n")]);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const eocd = bytes.length - 22;
    const cdOffset = view.getUint32(eocd + 16, true);
    view.setUint32(cdOffset + 38, (0o100600 << 16) >>> 0, true); // -rw-------
    await expect(unpackBundle(bytes)).rejects.toThrow(/entry mode/);
  });
});

describe("unpackBundle multi-disk rejection on the ZIP64 path", () => {
  // A ZIP64 archive (entry count >= 0xFFFF forces the ZIP64 EOCD) whose classic
  // 16-bit disk field carries a non-zero, non-sentinel value must be rejected.
  // Before the fix the disk-field check ran only on the non-ZIP64 branch, so
  // this slipped through.
  test("rejects a ZIP64 archive with a non-zero classic disk field", async () => {
    const count = 0xffff + 2;
    const shared = new TextEncoder().encode("x");
    const entries: BundleEntry[] = Array.from({ length: count }, (_, i) => ({
      path: `f/${String(i).padStart(7, "0")}`,
      bytes: shared,
    }));
    const bytes = await packBundle(entries);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Classic EOCD sits in the trailing 22 bytes; its disk number is at +4.
    const eocd = bytes.length - 22;
    expect(view.getUint16(eocd + 10, true)).toBe(U16_SENTINEL); // is ZIP64
    view.setUint16(eocd + 4, 5, true); // non-zero, non-sentinel classic disk
    await expect(unpackBundle(bytes)).rejects.toThrow(/multi-disk/);
  }, 30_000);
});
