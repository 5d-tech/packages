// Reading one bundle entry in chunks with `entryChunks`: round trips, the size
// and SHA-256 check at the end, the output limit, and cleanup when the
// consumer stops or the source fails.

import { describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import zlib from "node:zlib";
import { packBundle } from "./pack";
import { entryChunks, memorySource, readDirectory } from "./reader";

/** Seeded xorshift noise: incompressible, and the same on every run. */
function noise(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

function prose(length: number): Uint8Array {
  const line = "the quick brown fox jumps over the lazy dog\n";
  return new TextEncoder()
    .encode(line.repeat(Math.ceil(length / 44)))
    .slice(0, length);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

describe("entryChunks", () => {
  /** A specifier for a fresh copy of the reader, which binds to a mocked `node:zlib`. */
  function freshReader(tag: string): string {
    return `./reader?${tag}`;
  }

  async function archive(bytes: Uint8Array) {
    const zip = await packBundle([{ path: "f.bin", bytes }]);
    const source = memorySource(zip);
    const dir = await readDirectory(source);
    const entry = dir.entries[0];
    if (!entry) throw new Error("no entry");
    return { source, entry };
  }
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

  for (const size of [0, 1, 100_000, 9_000_000]) {
    test(`round-trips ${size} bytes and verifies size and sha256`, async () => {
      const bytes = concat([prose(Math.floor(size / 2)), noise(size)]).slice(
        0,
        size,
      );
      const { source, entry } = await archive(bytes);
      const parts: Uint8Array[] = [];
      for await (const c of entryChunks(source, entry, {
        size,
        sha256: sha(bytes),
      })) {
        parts.push(c.slice());
      }
      expect(Buffer.from(concat(parts)).equals(Buffer.from(bytes))).toBe(true);
    });
  }

  test("throws a sha256 mismatch after the last chunk", async () => {
    const bytes = prose(10_000);
    const { source, entry } = await archive(bytes);
    const run = async () => {
      for await (const _ of entryChunks(source, entry, {
        size: bytes.byteLength,
        sha256: "0".repeat(64),
      })) {
        // consume
      }
    };
    await expect(run()).rejects.toMatchObject({
      name: "EntryContentMismatchError",
      kind: "sha256",
    });
  });

  test("stops with BOMB_SUSPECTED when the output exceeds the expected size", async () => {
    const bytes = prose(10_000);
    const { source, entry } = await archive(bytes);
    const run = async () => {
      for await (const _ of entryChunks(source, entry, {
        size: 100,
        sha256: sha(bytes),
      })) {
        // consume
      }
    };
    await expect(run()).rejects.toMatchObject({ code: "BOMB_SUSPECTED" });
  });

  test("throws a size mismatch when the declared size is larger", async () => {
    const bytes = prose(10_000);
    const { source, entry } = await archive(bytes);
    const run = async () => {
      for await (const _ of entryChunks(source, entry, {
        size: 10_001,
        sha256: sha(bytes),
      })) {
        // consume
      }
    };
    await expect(run()).rejects.toMatchObject({ kind: "size" });
  });

  test("reports a corrupt deflate stream as ZIP_STRUCTURE", async () => {
    const bytes = noise(50_000);
    const zip = await packBundle([{ path: "f.bin", bytes }]);
    const dir = await readDirectory(memorySource(zip));
    const entry = dir.entries[0];
    if (!entry) throw new Error("no entry");
    zip.fill(0xff, entry.dataOffset, entry.dataOffset + 8); // block type 3 is invalid
    const run = async () => {
      for await (const _ of entryChunks(memorySource(zip), entry)) {
        // consume
      }
    };
    await expect(run()).rejects.toMatchObject({ code: "ZIP_STRUCTURE" });
  });

  test("without expected, a short entry is a ZIP_STRUCTURE size mismatch", async () => {
    const bytes = prose(10_000);
    const { source, entry } = await archive(bytes);
    const lying = { ...entry, uncompressedSize: 10_010 };
    const run = async () => {
      for await (const _ of entryChunks(source, lying)) {
        // consume
      }
    };
    await expect(run()).rejects.toMatchObject({
      code: "ZIP_STRUCTURE",
      message: expect.stringContaining("uncompressed size mismatch"),
    });
  });

  test("a failing source passes through unwrapped, on the deflate path", async () => {
    const bytes = prose(100_000);
    const { source, entry } = await archive(bytes);
    const failure = new Error("EIO: disk gone");
    const failing = {
      size: () => source.size(),
      read: () => Promise.reject(failure),
    };
    const run = async () => {
      for await (const _ of entryChunks(failing, entry)) {
        // consume
      }
    };
    await expect(run()).rejects.toBe(failure);
  });

  test("breaking out early stops reading the source", async () => {
    // Incompressible, so the entry spans many 4 MiB reads.
    const bytes = noise(20 * 1024 * 1024);
    const { source, entry } = await archive(bytes);
    let reads = 0;
    const counting = {
      size: () => source.size(),
      read: (offset: number, length: number) => {
        reads += 1;
        return source.read(offset, length);
      },
    };
    for await (const _ of entryChunks(counting, entry)) {
      break;
    }
    const atBreak = reads;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(reads).toBe(atBreak);
    expect(atBreak).toBeLessThan(5);
  });

  test("waiting for the inflater to drain leaves no listener behind", async () => {
    // Incompressible, so each 4 MiB read fills the inflater and waits for
    // "drain": more waits than the default limit of 10 listeners.
    const bytes = noise(48 * 1024 * 1024);
    const { source, entry } = await archive(bytes);
    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on("warning", onWarning);
    try {
      for await (const _ of entryChunks(source, entry)) {
        // consume
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off("warning", onWarning);
    }
    expect(warnings.map((w) => w.name)).not.toContain(
      "MaxListenersExceededWarning",
    );
  });

  // Last resort: a fake source cannot see a write to a destroyed inflater (the
  // write is silently dropped and the pump just stops), so this wraps the real
  // inflater to count writes after destroy. Wrapping needs `mock.module`, which
  // applies to the whole test process, not only this file; it only forwards
  // `createInflateRaw`, so other tests behave the same.
  test("a read that finishes after the consumer broke out is not written", async () => {
    const bytes = noise(10 * 1024 * 1024);
    const { source, entry } = await archive(bytes);
    let writesAfterDestroy = 0;
    // Counts the wrapper's inflaters, so the test fails if the mock never
    // reached the fresh reader (it would then see no write at all).
    let inflatersCreated = 0;
    mock.module("node:zlib", () => ({
      ...zlib,
      createInflateRaw: (...args: Parameters<typeof zlib.createInflateRaw>) => {
        inflatersCreated += 1;
        const inflater = zlib.createInflateRaw(...args);
        const write = inflater.write.bind(inflater);
        // SAFETY: the wrapper forwards every argument to the real `write` and
        // returns its result, so the replaced method keeps its type.
        inflater.write = ((...a: Parameters<typeof write>) => {
          if (inflater.destroyed) writesAfterDestroy += 1;
          return write(...a);
        }) as typeof inflater.write;
        return inflater;
      },
    }));
    const fresh: typeof import("./reader") = await import(freshReader("late"));
    // The second read is slow, so the consumer breaks while it is in flight.
    let reads = 0;
    const slow = {
      size: () => source.size(),
      read: async (offset: number, length: number) => {
        reads += 1;
        if (reads === 2) await new Promise((r) => setTimeout(r, 100));
        return source.read(offset, length);
      },
    };
    for await (const _ of fresh.entryChunks(slow, entry)) {
      if (reads >= 2) break; // read 2 is in flight
    }
    await new Promise((r) => setTimeout(r, 200));
    expect(reads).toBe(2);
    expect(inflatersCreated).toBe(1);
    expect(writesAfterDestroy).toBe(0);
  });
});
