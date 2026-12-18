// `aex pack` with a `files` allowlist: what ships, the
// reference checks that refuse an allowlist dropping a manifest-referenced
// file, the empty-list warning, reproducibility, and the case the allowlist
// was built for: `npx skills add` symlinks under `.claude/` next to a stray
// `.env`.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentManifestInput, unpackBundle } from "@axe-protocol/core";
import { runPack } from "../src/cli/pack";

let workDir: string;
let sourceDir: string;

/**
 * Writes the manifest with the given extra keys on top of the fixture identity.
 * The default entrypoint names no bundle file, so a pack that is not about the
 * entrypoint gets no unbuilt-entrypoint warning.
 */
async function writeManifest(
  extra: Partial<AgentManifestInput>,
): Promise<void> {
  await writeFile(
    join(sourceDir, "agent.json"),
    `${JSON.stringify({
      name: "test-agent",
      version: "0.1.0",
      manifestVersion: 1,
      entrypoint: "true",
      ...extra,
    })}\n`,
  );
}

/** Packs the fixture and returns the packed entry paths. */
async function packedPaths(): Promise<string[]> {
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const { files } = await unpackBundle(new Uint8Array(await readFile(out)));
  return [...files.keys()].sort();
}

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "aex-files-"));
  sourceDir = join(workDir, "src");
  await mkdir(sourceDir);
  await mkdir(join(sourceDir, "skills"));
  await writeManifest({});
  await writeFile(join(sourceDir, "SOUL.md"), "the soul\n");
  await writeFile(join(sourceDir, "SYSTEM.md"), "the system\n");
  await writeFile(join(sourceDir, "skills", "one.md"), "skill one\n");
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

test("no files: every path is included or reserved and the bundle is unchanged", async () => {
  const out = join(workDir, "agent.axe");
  const result = await runPack({ sourceDir, outputPath: out });
  expect(result.files).toBeUndefined();
  expect(result.warnings).toEqual([]);
  expect(result.fileCount).toBe(4);
  expect(result.decisions.map((d) => [d.path, d.kind])).toEqual([
    ["SOUL.md", "included"],
    ["SYSTEM.md", "included"],
    ["agent.json", "reserved"],
    ["skills/one.md", "included"],
  ]);
});

test("files ships the matches plus agent.json and drops the rest", async () => {
  await writeFile(join(sourceDir, "README.md"), "readme\n");
  await writeFile(join(sourceDir, "notes.tmp"), "tmp\n");
  await writeManifest({ files: ["SOUL.md", "SYSTEM.md", "skills/**"] });
  expect(await packedPaths()).toEqual([
    "SOUL.md",
    "SYSTEM.md",
    "agent.json",
    "ai.lock.json",
    "skills/one.md",
  ]);
});

test("the result carries the allowlist and a decision per visited path", async () => {
  await writeFile(join(sourceDir, "README.md"), "readme\n");
  await writeManifest({ files: ["SOUL.md", "SYSTEM.md", "skills"] });
  const result = await runPack({
    sourceDir,
    outputPath: join(workDir, "agent.axe"),
  });
  expect(result.files).toEqual(["SOUL.md", "SYSTEM.md", "skills"]);
  expect(result.decisions).toEqual([
    {
      path: "README.md",
      kind: "excluded",
      patternIndex: null,
      symlink: false,
      directory: false,
    },
    {
      path: "SOUL.md",
      kind: "included",
      patternIndex: 0,
      symlink: false,
      directory: false,
    },
    {
      path: "SYSTEM.md",
      kind: "included",
      patternIndex: 1,
      symlink: false,
      directory: false,
    },
    {
      path: "agent.json",
      kind: "reserved",
      patternIndex: null,
      symlink: false,
      directory: false,
    },
    {
      path: "skills/one.md",
      kind: "included",
      patternIndex: 2,
      symlink: false,
      directory: false,
    },
  ]);
});

test("pack is reproducible with files present", async () => {
  await writeFile(join(sourceDir, "README.md"), "readme\n");
  await writeManifest({ files: ["SOUL.md", "SYSTEM.md", "skills/**"] });
  const outA = join(workDir, "a.axe");
  const outB = join(workDir, "b.axe");
  await runPack({ sourceDir, outputPath: outA });
  await runPack({ sourceDir, outputPath: outB });
  expect((await readFile(outA)).equals(await readFile(outB))).toBe(true);
});

test("refuses an allowlist that drops a local visuals.icon", async () => {
  await writeFile(join(sourceDir, "icon.png"), "png\n");
  await writeManifest({
    visuals: { icon: "./icon.png" },
    files: ["SOUL.md", "SYSTEM.md", "skills/**"],
  });
  await expect(
    runPack({ sourceDir, outputPath: join(workDir, "agent.axe") }),
  ).rejects.toThrow(/agent\.json: files excludes icon\.png \(visuals\.icon\)/);
});

test("a remote visuals.icon is not a file and is not checked", async () => {
  await writeManifest({
    visuals: { icon: "https://example.com/icon.png" },
    files: ["SOUL.md", "SYSTEM.md", "skills/**"],
  });
  expect(await packedPaths()).toContain("SOUL.md");
});

test("an allowlist may drop prompts and skills: only manifest references are checked", async () => {
  await writeFile(join(sourceDir, "run.sh"), "#!/bin/sh\n");
  await writeFile(join(sourceDir, "agentist.json"), '{"configVersion":1}\n');
  await writeManifest({ entrypoint: "./run.sh", files: ["run.sh"] });
  expect(await packedPaths()).toEqual(["agent.json", "ai.lock.json", "run.sh"]);
});

test("an empty files list warns and packs only agent.json", async () => {
  await writeManifest({ files: [] });
  const result = await runPack({
    sourceDir,
    outputPath: join(workDir, "agent.axe"),
  });
  expect(result.fileCount).toBe(1);
  expect(result.warnings).toEqual([
    "agent.json: files is an empty list; only agent.json is packed",
  ]);
});

test("npx skills add links and a stray .env: both excluded, links never followed", async () => {
  await rm(join(sourceDir, "skills"), { recursive: true });
  await writeFile(join(sourceDir, "AGENTS.md"), "agents\n");
  await writeFile(join(sourceDir, ".env"), "SECRET=1\n");
  await mkdir(join(sourceDir, ".agents", "skills", "x"), { recursive: true });
  await writeFile(join(sourceDir, ".agents", "skills", "x", "SKILL.md"), "s\n");
  await mkdir(join(sourceDir, ".claude", "skills"), { recursive: true });
  await symlink(
    join("..", "..", ".agents", "skills", "x"),
    join(sourceDir, ".claude", "skills", "x"),
  );
  await writeManifest({
    files: ["SOUL.md", "AGENTS.md", "SYSTEM.md", ".agents/**"],
  });

  const out = join(workDir, "agent.axe");
  const result = await runPack({ sourceDir, outputPath: out });
  expect(result.warnings).toEqual([]);
  const byPath = new Map(result.decisions.map((d) => [d.path, d]));
  expect(byPath.get(".env")).toMatchObject({
    kind: "excluded",
    patternIndex: null,
  });
  // No pattern can reach .claude/, so it is pruned; the link is never read.
  expect(byPath.get(".claude")).toMatchObject({
    kind: "pruned",
    directory: true,
  });

  const { files } = await unpackBundle(new Uint8Array(await readFile(out)));
  const paths = [...files.keys()].sort();
  expect(paths).toEqual([
    ".agents/skills/x/SKILL.md",
    "AGENTS.md",
    "SOUL.md",
    "SYSTEM.md",
    "agent.json",
    "ai.lock.json",
  ]);
  expect(paths.some((p) => p.startsWith(".claude/") || p === ".env")).toBe(
    false,
  );
});

test("the broad opt-out idiom reads .claude/ and drops its link without following it", async () => {
  await rm(join(sourceDir, "skills"), { recursive: true });
  await mkdir(join(sourceDir, ".claude", "skills"), { recursive: true });
  await symlink(
    join(sourceDir, "nowhere"),
    join(sourceDir, ".claude", "skills", "x"),
  );
  await writeManifest({ files: ["**", "!.claude/**"] });

  const result = await runPack({
    sourceDir,
    outputPath: join(workDir, "agent.axe"),
  });
  expect(result.decisions.find((d) => d.path === ".claude/skills/x")).toEqual({
    path: ".claude/skills/x",
    kind: "excluded",
    patternIndex: 1,
    symlink: true,
    directory: false,
  });
  expect(result.fileCount).toBe(3);
});

test("an included symlink still fails the pack", async () => {
  await symlink(join(sourceDir, "SOUL.md"), join(sourceDir, "link.md"));
  await writeManifest({ files: ["**"] });
  await expect(
    runPack({ sourceDir, outputPath: join(workDir, "agent.axe") }),
  ).rejects.toThrow(/Symlinks are not allowed in bundles: link\.md/);
});
