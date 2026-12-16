// Tests for host-side bundle staging used by `aex run`: packing a source dir to
// bytes in memory, staging a dir or an `.axe` file into a temp mount directory,
// and the guest file:// URL. All daemon-free — no microsandbox involved.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packBundle, RESERVED_FILES, unpackBundle } from "@axe-protocol/core";
import {
  assertSafeBundleFileName,
  guestBundleUrl,
  packDirToBytes,
  stageBundle,
} from "../src/cli/bundleStaging";
import { overlongSummary } from "./fixtures/overlong-summary";

let workDir: string;
let sourceDir: string;

beforeEach(async () => {
  // fallow-ignore-next-line code-duplication
  workDir = await mkdtemp(join(tmpdir(), "aex-staging-"));
  sourceDir = join(workDir, "src");
  await mkdir(sourceDir);
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"stage-agent","version":"0.3.0","manifestVersion":1,"entrypoint":"bun agent.js"}\n`,
  );
  await writeFile(join(sourceDir, "SOUL.md"), "the soul\n");
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

test("guestBundleUrl builds a file:// URL under the mount dir", () => {
  expect(guestBundleUrl("wiz.axe")).toBe("file:///mnt/bundle/wiz.axe");
  expect(guestBundleUrl("stage-agent.axe")).toBe(
    "file:///mnt/bundle/stage-agent.axe",
  );
});

test("packDirToBytes produces a valid unsigned bundle named after the manifest", async () => {
  const { bytes, fileName } = await packDirToBytes(sourceDir);
  expect(fileName).toBe("stage-agent.axe");
  expect(bytes.byteLength).toBeGreaterThan(0);

  const { files } = await unpackBundle(bytes);
  expect(files.has("agent.json")).toBe(true);
  expect(files.has("SOUL.md")).toBe(true);
  expect(files.has(RESERVED_FILES.lockfile)).toBe(true);
  // Unsigned: no signature file.
  expect(files.has(RESERVED_FILES.signature)).toBe(false);
});

test("packDirToBytes applies the same files reference check as aex pack", async () => {
  // A source with icon.png on disk and an allowlist that drops it is refused
  // here exactly as `aex pack` refuses it; a local run must not stage a
  // bundle the pack would reject.
  await writeFile(join(sourceDir, "icon.png"), "png\n");
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"stage-agent","version":"0.3.0","manifestVersion":1,"entrypoint":"bun agent.js","visuals":{"icon":"icon.png"},"files":["SOUL.md"]}\n`,
  );
  await expect(packDirToBytes(sourceDir)).rejects.toThrow(
    /agent\.json: files excludes icon\.png/,
  );
});

test("packDirToBytes fails when agent.json is missing", async () => {
  await rm(join(sourceDir, "agent.json"));
  await expect(packDirToBytes(sourceDir)).rejects.toThrow(/agent\.json/);
});

test("stageBundle packs a source directory into a one-bundle temp dir", async () => {
  const staged = await stageBundle(sourceDir);
  try {
    expect(staged.fileName).toBe("stage-agent.axe");
    // The parsed manifest rides along for launch metadata.
    expect(staged.manifest.name).toBe("stage-agent");
    expect(staged.manifest.version).toBe("0.3.0");
    const stagedPath = join(staged.hostDir, staged.fileName);
    const info = await stat(stagedPath);
    expect(info.isFile()).toBe(true);

    // The staged file is a valid bundle.
    const { files } = await unpackBundle(await Bun.file(stagedPath).bytes());
    expect(files.has("agent.json")).toBe(true);
  } finally {
    await staged.cleanup();
  }
});

test("stageBundle copies an existing agent file in under its manifest name", async () => {
  // The file's own name and extension do not matter: the staged copy is
  // always `<manifest name>.axe`.
  const { bytes } = await packDirToBytes(sourceDir);
  for (const name of ["my-bundle.axe", "release-build.zip", "no-extension"]) {
    const filePath = join(workDir, name);
    await writeFile(filePath, bytes);

    const staged = await stageBundle(filePath);
    try {
      expect(staged.fileName).toBe("stage-agent.axe");
      expect(staged.manifest.name).toBe("stage-agent");
      const stagedPath = join(staged.hostDir, staged.fileName);
      expect((await stat(stagedPath)).isFile()).toBe(true);
    } finally {
      await staged.cleanup();
    }
  }
});

test("stageBundle accepts an existing agent file whose summary is over the cap", async () => {
  // The cap is a publish-time rule; a bundle published before it must run.
  const path = join(workDir, "old.axe");
  await writeFile(path, await overlongSummary());
  const staged = await stageBundle(path);
  try {
    expect(staged.manifest.about?.summary).toHaveLength(141);
  } finally {
    await staged.cleanup();
  }
});

test("stageBundle rejects an invalid .axe file at stage time", async () => {
  const badPath = join(workDir, "broken.axe");
  await writeFile(badPath, "not a bundle");
  await expect(stageBundle(badPath)).rejects.toThrow(/failed validation/);
});

test("stageBundle cleanup removes the temp directory", async () => {
  const staged = await stageBundle(sourceDir);
  const dir = staged.hostDir;
  expect((await stat(dir)).isDirectory()).toBe(true);
  await staged.cleanup();
  await expect(stat(dir)).rejects.toThrow();
});

test("stageBundle rejects a missing path", async () => {
  await expect(stageBundle(join(workDir, "nope"))).rejects.toThrow(
    /No such bundle or directory/,
  );
});

test("stageBundle rejects a remote URL", async () => {
  await expect(stageBundle("https://example.com/a.axe")).rejects.toThrow(
    /not a URL/,
  );
});

test("assertSafeBundleFileName accepts plain .axe names, rejects metacharacters", () => {
  expect(assertSafeBundleFileName("wiz.axe")).toBe("wiz.axe");
  expect(assertSafeBundleFileName("my-agent_2.0.axe")).toBe("my-agent_2.0.axe");
  for (const bad of [
    "o'malley.axe", // single quote — would break out of a quoted shell arg
    'a";b.axe',
    "a b.axe", // space
    "a;b.axe",
    "a$b.axe",
    "a`b.axe",
    "../escape.axe", // path traversal
    "noextension",
  ]) {
    expect(() => assertSafeBundleFileName(bad)).toThrow(
      /Unsafe bundle file name/,
    );
  }
});

test("stageBundle never puts a file's own name into the guest path", async () => {
  // A file name with shell metacharacters stages under the safe manifest
  // name, so the name never reaches the guest shell command or file:// URL.
  const { bytes } = await packDirToBytes(sourceDir);
  const evilPath = join(workDir, "ev'il;.axe");
  await writeFile(evilPath, bytes);
  const staged = await stageBundle(evilPath);
  try {
    expect(staged.fileName).toBe("stage-agent.axe");
  } finally {
    await staged.cleanup();
  }
});

test("stageBundle({ verified: true }) reads agent.json directly without full lockfile validation, and still rejects invalid archives", async () => {
  // Archive with a valid agent.json but no lockfile: full validation rejects it,
  // while verified staging succeeds by reading only agent.json from the zip.
  const manifestOnlyBytes = await packBundle([
    {
      path: RESERVED_FILES.manifest,
      bytes: await readFile(join(sourceDir, RESERVED_FILES.manifest)),
    },
  ]);
  const axePath = join(workDir, "manifest-only.axe");
  await writeFile(axePath, manifestOnlyBytes);

  await expect(stageBundle(axePath)).rejects.toThrow(/failed validation/);

  const staged = await stageBundle(axePath, { verified: true });
  try {
    expect(staged.fileName).toBe("stage-agent.axe");
    expect(staged.manifest.name).toBe("stage-agent");
  } finally {
    await staged.cleanup();
  }

  const badPath = join(workDir, "corrupt.axe");
  await writeFile(badPath, "not a zip");
  await expect(stageBundle(badPath, { verified: true })).rejects.toThrow(
    /failed validation/,
  );
});

test("a local build missing from the files allowlist fails before VM boot unless setup can build it", async () => {
  const manifest = {
    name: "stage-agent",
    version: "0.3.0",
    manifestVersion: 1,
    entrypoint: "bun dist/agent.js",
    files: ["dist/**"],
  };
  const path = join(sourceDir, "agent.json");
  await writeFile(path, JSON.stringify(manifest));
  await expect(packDirToBytes(sourceDir)).rejects.toThrow(
    /dist\/agent.js[\s\S]*bun run build/,
  );
  await writeFile(
    path,
    JSON.stringify({ ...manifest, setup: "bun run build" }),
  );
  await packDirToBytes(sourceDir);
  await writeFile(path, JSON.stringify(manifest));
  await mkdir(join(sourceDir, "dist"));
  await writeFile(join(sourceDir, "dist/agent.js"), "");
  await packDirToBytes(sourceDir);
});
