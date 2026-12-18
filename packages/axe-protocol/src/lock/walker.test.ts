// Unit tests for the bundle walker: deterministic ordering, exclusion of
// generated/reserved files, recursion, symlink rejection, the built-in
// directory skips, and the `files` allowlist with its per-path decisions.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RESERVED_FILES } from "../layout";
import { sortByPath, walkBundle, walkBundleWithDecisions } from "./walker";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "axe-walker-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("sortByPath orders bytewise and does not mutate its input", () => {
  const input = [{ path: "b" }, { path: "a" }, { path: "a/b" }];
  const sorted = sortByPath(input);
  expect(sorted.map((e) => e.path)).toEqual(["a", "a/b", "b"]);
  // Original array order is preserved (slice, not in-place sort).
  expect(input.map((e) => e.path)).toEqual(["b", "a", "a/b"]);
});

test("walks recursively, sorted, excluding the lockfile and signature", async () => {
  await writeFile(join(dir, "agent.json"), "{}\n");
  await writeFile(join(dir, "b.md"), "b");
  await writeFile(join(dir, "a.md"), "a");
  await mkdir(join(dir, "skills"));
  await writeFile(join(dir, "skills", "two.md"), "two");
  await writeFile(join(dir, "skills", "one.md"), "one");
  await writeFile(join(dir, RESERVED_FILES.lockfile), "excluded");
  await writeFile(join(dir, RESERVED_FILES.signature), "excluded");

  const paths = (await walkBundle(dir)).map((e) => e.path);
  expect(paths).toEqual([
    "a.md",
    "agent.json",
    "b.md",
    "skills/one.md",
    "skills/two.md",
  ]);
});

test("records byte sizes and absolute paths", async () => {
  await writeFile(join(dir, "a.md"), "hello");
  const [entry] = await walkBundle(dir);
  expect(entry?.path).toBe("a.md");
  expect(entry?.size).toBe(5);
  expect(entry?.absPath).toBe(join(dir, "a.md"));
});

test("rejects symlinks anywhere in the tree", async () => {
  await writeFile(join(dir, "real.md"), "real");
  await symlink(join(dir, "real.md"), join(dir, "link.md"));
  await expect(walkBundle(dir)).rejects.toThrow(/Symlinks/);
});

test("skips local node_modules directories", async () => {
  await mkdir(join(dir, "node_modules", "fake-package"), { recursive: true });
  await writeFile(join(dir, "node_modules", "fake-package", "index.js"), "x");
  await writeFile(join(dir, "agent.json"), "{}\n");

  expect((await walkBundle(dir)).map((entry) => entry.path)).toEqual([
    "agent.json",
  ]);
});

test("skips .git directories like node_modules", async () => {
  await mkdir(join(dir, ".git", "objects"), { recursive: true });
  await writeFile(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  await mkdir(join(dir, "vendor", ".git"), { recursive: true });
  await writeFile(join(dir, "vendor", ".git", "config"), "x");
  await writeFile(join(dir, "vendor", "lib.js"), "x");
  await writeFile(join(dir, "agent.json"), "{}\n");

  const { entries, decisions } = await walkBundleWithDecisions(dir);
  expect(entries.map((entry) => entry.path)).toEqual([
    "agent.json",
    "vendor/lib.js",
  ]);
  expect(decisions.filter((d) => d.kind === "skipped")).toEqual([
    {
      path: ".git",
      kind: "skipped",
      patternIndex: null,
      symlink: false,
      directory: true,
    },
    {
      path: "vendor/.git",
      kind: "skipped",
      patternIndex: null,
      symlink: false,
      directory: true,
    },
  ]);
});

test("without an allowlist every file is included with no deciding pattern", async () => {
  await writeFile(join(dir, "agent.json"), "{}\n");
  await writeFile(join(dir, "agentist.json"), "{}\n");
  await writeFile(join(dir, "SOUL.md"), "soul");
  await writeFile(join(dir, RESERVED_FILES.lockfile), "generated");

  const { entries, decisions } = await walkBundleWithDecisions(dir);
  expect(entries.map((entry) => entry.path)).toEqual([
    "SOUL.md",
    "agent.json",
    "agentist.json",
  ]);
  expect(decisions).toEqual([
    {
      path: "SOUL.md",
      kind: "included",
      patternIndex: null,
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
      path: "agentist.json",
      kind: "included",
      patternIndex: null,
      symlink: false,
      directory: false,
    },
    {
      path: "ai.lock.json",
      kind: "skipped",
      patternIndex: null,
      symlink: false,
      directory: false,
    },
  ]);
});

test("an allowlist keeps the matches plus agent.json, and records why", async () => {
  await writeFile(join(dir, "agent.json"), "{}\n");
  await writeFile(join(dir, "agentist.json"), "{}\n");
  await writeFile(join(dir, "SOUL.md"), "soul");
  await writeFile(join(dir, "README.md"), "readme");
  await writeFile(join(dir, "notes.tmp"), "tmp");
  await mkdir(join(dir, ".agents", "skills", "x"), { recursive: true });
  await writeFile(join(dir, ".agents", "skills", "x", "SKILL.md"), "skill");
  await writeFile(join(dir, ".agents", "skills", "x", "draft.tmp"), "tmp");
  await mkdir(join(dir, "docs"));
  await writeFile(join(dir, "docs", "a.md"), "a");

  const { entries, decisions } = await walkBundleWithDecisions(dir, {
    files: ["SOUL.md", ".agents", "!**/*.tmp"],
  });
  expect(entries.map((entry) => entry.path)).toEqual([
    ".agents/skills/x/SKILL.md",
    "SOUL.md",
    "agent.json",
  ]);
  const byPath = new Map(decisions.map((d) => [d.path, d]));
  expect(byPath.get("SOUL.md")).toMatchObject({
    kind: "included",
    patternIndex: 0,
  });
  // The bare directory name expanded to `.agents/**`.
  expect(byPath.get(".agents/skills/x/SKILL.md")).toMatchObject({
    kind: "included",
    patternIndex: 1,
  });
  expect(byPath.get(".agents/skills/x/draft.tmp")).toMatchObject({
    kind: "excluded",
    patternIndex: 2,
  });
  expect(byPath.get("notes.tmp")).toMatchObject({
    kind: "excluded",
    patternIndex: 2,
  });
  expect(byPath.get("README.md")).toMatchObject({
    kind: "excluded",
    patternIndex: null,
  });
  expect(byPath.get("agent.json")).toMatchObject({ kind: "reserved" });
  // A harness config file such as `agentist.json` is an ordinary file: the
  // allowlist decides whether it ships.
  expect(byPath.get("agentist.json")).toMatchObject({
    kind: "excluded",
    patternIndex: null,
  });
  // `!**/*.tmp` could match below docs/, so the directory is read (pruning
  // is conservative) and its file is excluded as not matched.
  expect(byPath.has("docs")).toBe(false);
  expect(byPath.get("docs/a.md")).toMatchObject({
    kind: "excluded",
    patternIndex: null,
  });
});

test("a directory no pattern can reach is pruned without being read", async () => {
  await writeFile(join(dir, "agent.json"), "{}\n");
  await writeFile(join(dir, "SOUL.md"), "soul");
  await mkdir(join(dir, "docs", "deep"), { recursive: true });
  await writeFile(join(dir, "docs", "deep", "a.md"), "a");

  const { decisions } = await walkBundleWithDecisions(dir, {
    files: ["SOUL.md", "!docs/README.md"],
  });
  // The negation names one file directly under docs/, so docs/ is read, but
  // nothing can reach docs/deep/.
  expect(decisions.filter((d) => d.path.startsWith("docs"))).toEqual([
    {
      path: "docs/deep",
      kind: "pruned",
      patternIndex: null,
      symlink: false,
      directory: true,
    },
  ]);
});

test("an empty allowlist packs only the reserved files", async () => {
  await writeFile(join(dir, "agent.json"), "{}\n");
  await writeFile(join(dir, "SOUL.md"), "soul");
  expect((await walkBundle(dir, { files: [] })).map((e) => e.path)).toEqual([
    "agent.json",
  ]);
});

test("an excluded symlink is recorded and ignored, never followed", async () => {
  await writeFile(join(dir, "agent.json"), "{}\n");
  await writeFile(join(dir, "SOUL.md"), "soul");
  await mkdir(join(dir, ".agents", "skills", "x"), { recursive: true });
  await writeFile(join(dir, ".agents", "skills", "x", "SKILL.md"), "skill");
  await mkdir(join(dir, ".claude", "skills"), { recursive: true });
  await symlink(
    join("..", "..", ".agents", "skills", "x"),
    join(dir, ".claude", "skills", "x"),
  );
  // A dangling link must not break the walk either.
  await symlink(join(dir, "missing"), join(dir, "dangling.md"));

  const { entries, decisions } = await walkBundleWithDecisions(dir, {
    files: ["SOUL.md", ".agents/**"],
  });
  expect(entries.map((e) => e.path)).toEqual([
    ".agents/skills/x/SKILL.md",
    "SOUL.md",
    "agent.json",
  ]);
  expect(decisions.filter((d) => d.symlink)).toEqual([
    {
      path: "dangling.md",
      kind: "excluded",
      patternIndex: null,
      symlink: true,
      directory: false,
    },
  ]);
  // `.claude/` was pruned, so the link inside it was never even listed.
  expect(decisions.find((d) => d.path === ".claude")).toMatchObject({
    kind: "pruned",
  });
});

test("an excluded symlink under a directory the allowlist reads is recorded as a symlink", async () => {
  await writeFile(join(dir, "agent.json"), "{}\n");
  await mkdir(join(dir, ".claude", "skills"), { recursive: true });
  await writeFile(join(dir, ".claude", "settings.json"), "{}");
  await symlink(join(dir, "nowhere"), join(dir, ".claude", "skills", "x"));

  const { entries, decisions } = await walkBundleWithDecisions(dir, {
    files: ["**", "!.claude/**"],
  });
  expect(entries.map((e) => e.path)).toEqual(["agent.json"]);
  expect(decisions.filter((d) => d.path.startsWith(".claude/"))).toEqual([
    {
      path: ".claude/settings.json",
      kind: "excluded",
      patternIndex: 1,
      symlink: false,
      directory: false,
    },
    {
      path: ".claude/skills/x",
      kind: "excluded",
      patternIndex: 1,
      symlink: true,
      directory: false,
    },
  ]);
});

test("an included symlink is still rejected", async () => {
  await writeFile(join(dir, "agent.json"), "{}\n");
  await writeFile(join(dir, "real.md"), "real");
  await symlink(join(dir, "real.md"), join(dir, "link.md"));
  await expect(walkBundle(dir, { files: ["**"] })).rejects.toThrow(
    /Symlinks are not allowed in bundles: link\.md/,
  );
  await expect(walkBundle(dir, { files: ["link.md"] })).rejects.toThrow(
    /Symlinks/,
  );
});

test("a symlink where agent.json should be is rejected even with an allowlist", async () => {
  await writeFile(join(dir, "real.json"), "{}");
  await symlink(join(dir, "real.json"), join(dir, "agent.json"));
  await expect(walkBundle(dir, { files: [] })).rejects.toThrow(/Symlinks/);
});
