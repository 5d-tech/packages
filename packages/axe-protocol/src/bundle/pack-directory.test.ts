// Unit tests for `packDirectory`: the values a publisher declares (hash, size,
// manifest text) describe the returned bytes exactly, and the manifest text is
// the normalized one inside the bundle, not the source file. The manifest and
// `files` rules themselves are covered through `aex pack` in
// `cli/tests/pack-check.test.ts` and `cli/tests/pack-files.test.ts`.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashBytes } from "../lock/lockfile";
import { unpackBundle } from "../unpack";
import { packDirectory } from "./pack-directory";
import { memorySource } from "./reader";
import { validateBundle } from "./validate";

let sourceDir: string;

beforeEach(async () => {
  sourceDir = await mkdtemp(join(tmpdir(), "axe-pack-directory-"));
});

afterEach(async () => {
  await rm(sourceDir, { recursive: true, force: true });
});

/** Writes a bundle whose `agent.json` is compact and has an MCP URL that normalization rewrites. */
async function writeSource(version = "0.1.0"): Promise<string> {
  const manifest = `{"name":"demo","version":"${version}","manifestVersion":1,"entrypoint":"bun agent.js","runtime":{"mcp":{"tools":{"type":"http","url":"HTTPS://Example.COM/mcp/"}}}}`;
  await writeFile(join(sourceDir, "agent.json"), manifest);
  await writeFile(join(sourceDir, "agent.js"), "console.log('hi');\n");
  return manifest;
}

test("the declared hash and size describe the returned bytes", async () => {
  await writeSource();
  const packed = await packDirectory(sourceDir);

  expect(packed.sha256).toBe(hashBytes(packed.bytes));
  expect(packed.sizeBytes).toBe(packed.bytes.length);
  const result = await validateBundle(memorySource(packed.bytes));
  expect(result.ok).toBe(true);
});

test("manifestText is the agent.json inside the bundle, not the source file", async () => {
  const source = await writeSource();
  const packed = await packDirectory(sourceDir);

  const { files } = await unpackBundle(packed.bytes);
  const inBundle = new TextDecoder().decode(files.get("agent.json"));
  expect(packed.manifestText).toBe(inBundle);
  expect(inBundle).not.toContain('"target"');
  expect(packed.manifestText).not.toBe(source);
  expect(packed.manifest.runtime?.mcp?.tools).toMatchObject({
    url: "https://example.com/mcp",
  });
});

test("an env.resources request survives packing into the bundle manifest", async () => {
  await writeFile(
    join(sourceDir, "agent.json"),
    JSON.stringify({
      name: "demo",
      version: "0.1.0",
      manifestVersion: 1,
      entrypoint: "bun agent.js",
      env: { resources: { memoryMiB: 2048, vcpus: 2, diskMiB: 16384 } },
    }),
  );
  const packed = await packDirectory(sourceDir);
  const expected = { memoryMiB: 2048, vcpus: 2, diskMiB: 16384 };
  expect(packed.manifest.env.resources).toEqual(expected);
  const { files } = await unpackBundle(packed.bytes);
  const inBundle = JSON.parse(
    new TextDecoder().decode(files.get("agent.json")),
  );
  expect(inBundle.env.resources).toEqual(expected);
});

test("two packs of the same directory are byte-identical", async () => {
  await writeSource();
  const a = await packDirectory(sourceDir);
  const b = await packDirectory(sourceDir);
  expect(b.sha256).toBe(a.sha256);
});

test("it writes nothing into the source directory", async () => {
  await writeSource();
  await packDirectory(sourceDir);
  expect((await readdir(sourceDir)).sort()).toEqual(["agent.js", "agent.json"]);
});

test("a version that is not SemVer is refused", async () => {
  await writeSource("1");
  await expect(packDirectory(sourceDir)).rejects.toThrow(
    'agent.json: version "1" is not a SemVer version',
  );
});

test("a summary over 140 characters is refused, 140 is packed", async () => {
  const write = (summary: string) =>
    writeFile(
      join(sourceDir, "agent.json"),
      JSON.stringify({
        name: "demo",
        version: "0.1.0",
        manifestVersion: 1,
        about: { summary },
        entrypoint: "bun agent.js",
      }),
    );
  await writeFile(join(sourceDir, "agent.js"), "console.log('hi');\n");
  await write("a".repeat(140));
  await expect(packDirectory(sourceDir)).resolves.toBeDefined();
  await write("a".repeat(141));
  await expect(packDirectory(sourceDir)).rejects.toThrow(
    "agent.json: about.summary must be 140 characters or fewer (yours is 141)",
  );
});

test("a schedule prompt file must exist, be included, and fit the UTF-8 byte cap", async () => {
  const manifest = {
    name: "demo",
    version: "1.0.0",
    manifestVersion: 1,
    entrypoint: "bun agent.js",
    schedule: { cron: "0 9 * * *", promptPath: "check.md" },
    files: ["agent.json"],
  };
  await writeFile(join(sourceDir, "agent.json"), JSON.stringify(manifest));
  await expect(packDirectory(sourceDir)).rejects.toThrow("missing or excluded");
  await writeFile(join(sourceDir, "check.md"), "Check for changes");
  await expect(packDirectory(sourceDir)).rejects.toThrow("missing or excluded");
  await writeFile(
    join(sourceDir, "agent.json"),
    JSON.stringify({ ...manifest, files: ["check.md"] }),
  );
  expect((await packDirectory(sourceDir)).manifest.schedule?.promptPath).toBe(
    "check.md",
  );
  await writeFile(join(sourceDir, "check.md"), "x".repeat(16 * 1024 + 1));
  await expect(packDirectory(sourceDir)).rejects.toThrow("exceeds 16 KiB");
  await writeFile(join(sourceDir, "check.md"), "Check\u0000changes");
  await expect(packDirectory(sourceDir)).rejects.toThrow("contains NUL");
  await writeFile(join(sourceDir, "check.md"), new Uint8Array([255]));
  await expect(packDirectory(sourceDir)).rejects.toThrow();
});

test("a schedule prompt in a reserved file must still be admitted by files, as validate requires", async () => {
  const manifest = {
    name: "demo",
    version: "1.0.0",
    manifestVersion: 1,
    entrypoint: "bun agent.js",
    schedule: { cron: "0 9 * * *", promptPath: "agent.json" },
    files: [],
  };
  await writeFile(join(sourceDir, "agent.json"), JSON.stringify(manifest));
  await expect(packDirectory(sourceDir)).rejects.toThrow("missing or excluded");
  await writeFile(
    join(sourceDir, "agent.json"),
    JSON.stringify({ ...manifest, files: ["agent.json"] }),
  );
  const packed = await packDirectory(sourceDir);
  expect((await validateBundle(memorySource(packed.bytes))).ok).toBe(true);
});
