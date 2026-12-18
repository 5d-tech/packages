// Streaming pack of one bundle entry (`StreamedBundleEntry`). The contract
// (file-format.md §3.5) is that the archive bytes are a function of the
// content alone, so feeding an entry in pieces must give the very bytes that
// feeding it whole gives, however the pieces are cut. A real deflater and
// observing sinks exercise incremental writes and rejection of changed input.

import { describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createCanonicalDeflater, deflateCanonical } from "./deflate";
import {
  packBundle,
  packBundleTo,
  type StreamedBundleEntry,
  StreamedEntryChangedError,
} from "./pack";
import { memorySource, readDirectory, readEntryData } from "./reader";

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

/** Repeated ASCII text cut to the requested byte length. */
function prose(length: number): Uint8Array {
  const line = "the quick brown fox jumps over the lazy dog\n";
  return new TextEncoder()
    .encode(line.repeat(Math.ceil(length / line.length)))
    .slice(0, length);
}

/** Split input into views without copying it. */
function split(bytes: Uint8Array, size: number): Uint8Array[] {
  const parts: Uint8Array[] = [];
  for (let at = 0; at < bytes.byteLength; at += size) {
    parts.push(bytes.subarray(at, at + size));
  }
  return parts;
}

/** An entry whose `open()` yields `parts`, and counts how often it is opened. */
function streamed(
  path: string,
  parts: Uint8Array[],
  opened = { count: 0 },
): StreamedBundleEntry {
  return {
    path,
    open: async function* () {
      opened.count += 1;
      for (const p of parts) yield p;
    },
  };
}

/** Collect a streamed archive for byte comparisons. */
async function packStreamed(entries: StreamedBundleEntry[]) {
  const chunks: Uint8Array[] = [];
  await packBundleTo(entries, (c) => {
    chunks.push(c);
  });
  return Buffer.concat(chunks);
}

// Use tiny pieces on small entries and cross output buffers on large ones.
const CASES = [
  [0, 1],
  [1, 1],
  [7, 1],
  [7, 3],
  [32_768, 4096],
  [65_535, 4096],
  [65_536, 4096],
  [1_000_003, 65_537],
  [5_000_017, 65_537],
  [5_000_017, 1 << 20],
] as const;

describe("streaming pack equals whole-entry pack", () => {
  for (const [kind, make] of [
    ["compressible", prose],
    ["incompressible", (n: number) => noise(n)],
  ] as const) {
    for (const [size, chunk] of CASES) {
      test(`gives the same bytes for ${size} ${kind} bytes in pieces of ${chunk}`, async () => {
        const bytes = make(size);
        const whole = await packBundle([
          { path: "f.bin", bytes },
          { path: "z.txt", bytes: new TextEncoder().encode("tail") },
        ]);
        const got = await packStreamed([
          streamed("z.txt", [new TextEncoder().encode("tail")]),
          streamed("f.bin", split(bytes, chunk)),
        ]);
        expect(got.equals(whole)).toBe(true);
      });
    }
  }

  test("random cuts at odd offsets give the same bytes", async () => {
    const bytes = Buffer.concat([
      prose(300_000),
      noise(200_000, 9),
      prose(100_000),
    ]);
    const whole = await packBundle([{ path: "f", bytes }]);
    let state = 12345;
    for (let round = 0; round < 8; round += 1) {
      const parts: Uint8Array[] = [];
      let at = 0;
      while (at < bytes.byteLength) {
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        const len = 1 + (state % 90_000);
        parts.push(bytes.subarray(at, at + len));
        at += len;
      }
      const got = await packStreamed([streamed("f", parts)]);
      expect(got.equals(whole)).toBe(true);
    }
  });

  test("the streaming deflater equals deflateCanonical, with empty pieces allowed", () => {
    const bytes = Buffer.concat([prose(100_000), noise(50_000)]);
    const d = createCanonicalDeflater();
    const out: Uint8Array[] = [];
    for (const part of split(bytes, 4096)) {
      out.push(...d.push(part), ...d.push(new Uint8Array(0)));
    }
    out.push(...d.finish());
    expect(Buffer.concat(out).equals(deflateCanonical(bytes))).toBe(true);
  });

  test("the streaming deflater throws when pako refuses a push", () => {
    // pako's chunked push returns false instead of throwing; a push after
    // finish is the failure a caller can reach.
    const d = createCanonicalDeflater();
    d.push(prose(1000));
    d.finish();
    expect(() => d.push(prose(10))).toThrow("deflate:");
    expect(() => d.finish()).toThrow("deflate:");
  });

  test("writes compressed data before the second read finishes", async () => {
    let reads = 0;
    let written = 0;
    const entry: StreamedBundleEntry = {
      path: "f.bin",
      *open() {
        reads += 1;
        // The second read starts after the local header has been written.
        const before = written;
        for (let seed = 1; seed <= 8; seed += 1) {
          yield noise(128 * 1024, seed);
        }
        if (reads === 2) expect(written).toBeGreaterThan(before);
      },
    };
    await packBundleTo([entry], async (chunk) => {
      await setImmediate();
      written += chunk.byteLength;
    });
  });

  test("a whole entry with an open method still packs the bytes from load", async () => {
    const bytes = prose(96);
    // Older callers can have their own open method alongside load.
    const entry = { path: "f", load: () => bytes, open: () => [noise(96)] };
    const chunks: Uint8Array[] = [];
    await packBundleTo([entry], (chunk) => {
      chunks.push(chunk);
    });
    const expected = await packBundle([{ path: entry.path, bytes }]);
    expect(Buffer.concat(chunks).equals(expected)).toBe(true);
  });

  for (const load of [undefined, "metadata"]) {
    test(`a streamed entry with load set to ${load} packs the bytes from open`, async () => {
      const bytes = prose(96);
      const entry = { path: "f", load, open: () => [bytes] };
      const expected = await packBundle([{ path: entry.path, bytes }]);
      expect((await packStreamed([entry])).equals(expected)).toBe(true);
    });
  }

  test("opens the source twice and writes the entry's executable bit", async () => {
    const opened = { count: 0 };
    const e: StreamedBundleEntry = {
      ...streamed("run.sh", [prose(1000)], opened),
      executable: true,
    };
    const whole = await packBundle([
      { path: "run.sh", bytes: prose(1000), executable: true },
    ]);
    const got = await packStreamed([e]);
    expect(opened.count).toBe(2);
    expect(got.equals(whole)).toBe(true);
  });

  // The size fixtures append each input's little-endian CRC-32, so all three
  // have CRC-32 0x2144df1c. Their (raw, deflated) lengths are (12, 9),
  // (13, 9), and (12, 14), respectively.
  const repeated = Buffer.from("41414141414141410a1cb779", "hex");
  const longer = Buffer.from("41414141414141414189c07533", "hex");
  const varied = Buffer.from("41424344454647481cb6dc68", "hex");
  for (const [field, first, second] of [
    ["CRC-32", Buffer.from("a"), Buffer.from("b")],
    ["uncompressed size", repeated, longer],
    ["compressed size", repeated, varied],
  ] as const) {
    test(`throws when only the ${field} changes on the second read`, async () => {
      let reads = 0;
      const entry = {
        path: "f",
        open: () => [reads++ === 0 ? first : second],
      };
      const error = await packStreamed([entry]).catch((err: Error) => err);
      expect(error).toBeInstanceOf(StreamedEntryChangedError);
      expect(error).toMatchObject({ path: "f" });
    });
  }

  test("a streamed archive reads back to the same bytes", async () => {
    const bytes = Buffer.concat([prose(400_000), noise(100_000, 3)]);
    const zip = await packStreamed([streamed("f.bin", split(bytes, 65_537))]);
    const source = memorySource(zip);
    const entry = (await readDirectory(source)).entries[0];
    if (!entry) throw new Error("no entry");
    const back = await readEntryData(source, entry);
    expect(Buffer.from(back).equals(Buffer.from(bytes))).toBe(true);
  });
});
