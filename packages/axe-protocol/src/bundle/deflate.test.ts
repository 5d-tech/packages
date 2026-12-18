// Pins the canonical deflate stream (axe/specs/file-format.md §3.3) to vectors
// produced by reference zlib itself, so the encoder cannot drift and any
// other implementation can check itself against the same numbers.
//
// The expected values come from zlib 1.2.12 through Python's `zlib` module:
//
//   c = zlib.compressobj(6, zlib.DEFLATED, -15, 8, zlib.Z_DEFAULT_STRATEGY)
//   out = c.compress(data) + c.flush()
//
// For reference, `node:zlib` at level 6 gives other streams for the larger
// vectors (noise64k: 3722 bytes under Node 24, 3478 under Bun 1.3, against
// the canonical 3181), which is the divergence this encoder removes.

import { describe, expect, test } from "bun:test";
import { inflateRawSync } from "node:zlib";
import { hashBytes } from "../lock/lockfile";
import { createCanonicalDeflater, deflateCanonical } from "./deflate";

/** Deterministic pseudo-noise: the top byte of a multiplicative hash of the index. */
function noise(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 2654435761) >>> 24);
}

/** 20,000 numbered lines (1,108,890 bytes), long enough to cross many windows. */
function numberedLines(): Uint8Array {
  let text = "";
  for (let i = 0; i < 20000; i += 1) {
    text += `line ${i}: the quick brown fox jumps over the lazy dog\n`;
  }
  return new TextEncoder().encode(text);
}

interface DeflateVector {
  name: string;
  input: Uint8Array;
  /** Byte length of the canonical stream. */
  length: number;
  /** SHA-256 of the canonical stream. */
  sha256: string;
  /** The whole stream in hex, for the vectors short enough to read. */
  hex?: string;
}

const VECTORS: DeflateVector[] = [
  {
    name: "empty input",
    input: new Uint8Array(0),
    length: 2,
    sha256: "9b4fb24edd6d1d8830e272398263cdbf026b97392cc35387b991dc0248a628f9",
    hex: "0300",
  },
  {
    name: '"hi"',
    input: new TextEncoder().encode("hi"),
    length: 4,
    sha256: "1092e77d0e5e37916ff223f3a89c834d4719dda04bbe2b2c927778eb463dee0a",
    hex: "cbc80400",
  },
  {
    name: "repeated prose (1,020 bytes)",
    input: new TextEncoder().encode(
      `${"SYSTEM.md content ".repeat(40)}${"x".repeat(300)}`,
    ),
    length: 32,
    sha256: "c8153f11c109dd8c4863f74f6e8922a0513c9062a45a77c7a77180bafa311a79",
    hex: "0b8e0c0e71f5d5cb4d5148cecf2b49cd2b51081e15191519b22215a380680000",
  },
  {
    name: "pseudo-noise (65,536 bytes)",
    input: noise(65536),
    length: 3181,
    sha256: "30afca2f1dba8a2d8ca4ce38a9a12205a8022568de9b139e43b0be85fc0b171c",
  },
  {
    name: "numbered lines (1,108,890 bytes)",
    input: numberedLines(),
    length: 51337,
    sha256: "1f56ea2cf625a754ff0fd9b977e99170d7896e6ddacfc07dfddd7d021dd7bcf4",
  },
];

describe("deflateCanonical", () => {
  test.each(VECTORS)("$name matches reference zlib", (vector) => {
    const out = deflateCanonical(vector.input);
    expect(out.byteLength).toBe(vector.length);
    expect(hashBytes(out)).toBe(vector.sha256);
    if (vector.hex !== undefined) {
      expect(Buffer.from(out).toString("hex")).toBe(vector.hex);
    }
  });

  test.each(VECTORS)("$name inflates back to the input", (vector) => {
    const roundTrip = inflateRawSync(deflateCanonical(vector.input));
    expect(hashBytes(roundTrip)).toBe(hashBytes(vector.input));
  });

  test("the vector inputs are the ones the expected values were made from", () => {
    expect(numberedLines().byteLength).toBe(1108890);
    expect(Array.from(noise(4))).toEqual([0, 158, 60, 218]);
  });
});

test("streamed output retains only its canonical bytes", () => {
  const input = new Uint8Array(96).fill(65);
  const d = createCanonicalDeflater();
  const parts = [
    ...d.push(input.subarray(0, 3)),
    ...d.push(input.subarray(3)),
    ...d.finish(),
  ];
  expect(Buffer.concat(parts)).toEqual(Buffer.from(deflateCanonical(input)));
  for (const part of parts) {
    expect(part.buffer.byteLength).toBe(part.byteLength);
  }
});
