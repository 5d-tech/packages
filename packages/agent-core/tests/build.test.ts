// bundlePiAgent: a bundle that contains Pi reads Photon's wasm from beside
// itself, ships that wasm, and resizes an image over Pi's limits when run
// from another folder.

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { bundlePiAgent, PHOTON_WASM } from "../src/build.ts";

/** CRC-32 of a PNG chunk's type and data. */
function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** One PNG chunk: length, type, data, CRC. */
function chunk(type: string, data: Uint8Array): Buffer {
  const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  typed.copy(out, 4);
  out.writeUInt32BE(crc32(typed), 8 + data.length);
  return out;
}

/** A grey RGB PNG of the given size. */
function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const row = Buffer.alloc(1 + width * 3, 0x80);
  row[0] = 0; // filter: none
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", new Uint8Array()),
  ]);
}

test("a bundled Pi agent resizes an image with the wasm beside it", async () => {
  const outdir = mkdtempSync(join(tmpdir(), "axe-kit-build-"));
  await bundlePiAgent({
    entrypoint: join(import.meta.dir, "fixtures", "resize-image.ts"),
    outdir,
  });
  expect(existsSync(join(outdir, PHOTON_WASM))).toBe(true);
  // Photon reads the wasm beside the bundle, not from the build machine.
  const bundle = readFileSync(join(outdir, "agent.js"), "utf8");
  expect(bundle).toContain(
    'fileURLToPath(import.meta.url)), "photon_rs_bg.wasm")',
  );
  expect(bundle).not.toContain('join(__dirname, "photon_rs_bg.wasm")');

  // Wider than Pi's 2000 px limit, so it must be resized.
  const image = join(outdir, "wide.png");
  writeFileSync(image, png(3000, 40));
  const run = Bun.spawnSync(["bun", join(outdir, "agent.js"), image], {
    cwd: tmpdir(),
  });
  expect(run.stderr.toString()).toBe("");
  expect(JSON.parse(run.stdout.toString())).toEqual({
    width: 2000,
    height: 27,
  });
}, 60000);
