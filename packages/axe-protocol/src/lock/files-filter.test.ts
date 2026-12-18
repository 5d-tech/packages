// Unit tests for the `files` allowlist matcher: ordered evaluation with last
// match wins, negation, directory-name expansion, the npm (not gitignore)
// depth rule, and the guarantee that `prunes` never changes which files ship.

import { describe, expect, test } from "bun:test";
import { compileFilesFilter } from "./files-filter";

/** An `isDirectory` backed by a fixed set of directory paths. */
function directories(...dirs: string[]): (relDir: string) => boolean {
  const set = new Set(dirs);
  return (relDir) => set.has(relDir);
}

/** No directory exists: every literal pattern names a file. */
const noDirectories = directories();

describe("compileFilesFilter — matching", () => {
  test("nothing matched is excluded", () => {
    const filter = compileFilesFilter(["SOUL.md"], noDirectories);
    expect(filter.match("README.md")).toEqual({
      included: false,
      patternIndex: null,
    });
    expect(filter.includes("README.md")).toBe(false);
  });

  test("a literal pattern matches exactly one path", () => {
    const filter = compileFilesFilter(["SOUL.md"], noDirectories);
    expect(filter.match("SOUL.md")).toEqual({
      included: true,
      patternIndex: 0,
    });
    expect(filter.includes("docs/SOUL.md")).toBe(false);
  });

  test("a pattern without a slash does NOT match at depth (npm, not gitignore)", () => {
    const filter = compileFilesFilter(["*.md", "*"], noDirectories);
    expect(filter.includes("SOUL.md")).toBe(true);
    expect(filter.includes("docs/SOUL.md")).toBe(false);
    expect(filter.includes(".env")).toBe(true);
    expect(filter.includes("a/b")).toBe(false);
  });

  test("** crosses directories and matches dotfiles", () => {
    const filter = compileFilesFilter(["**"], noDirectories);
    expect(filter.includes(".env")).toBe(true);
    expect(filter.includes(".claude/skills/x")).toBe(true);
    expect(filter.includes("a/b/c")).toBe(true);
  });

  test("! negates and the last match wins, in either direction", () => {
    const excludeLast = compileFilesFilter(["**", "!**/*.tmp"], noDirectories);
    expect(excludeLast.match("notes.tmp")).toEqual({
      included: false,
      patternIndex: 1,
    });
    expect(excludeLast.match("a/notes.tmp")).toEqual({
      included: false,
      patternIndex: 1,
    });
    expect(excludeLast.includes("a/notes.md")).toBe(true);

    const includeLast = compileFilesFilter(
      ["**", "!**/*.tmp", "keep.tmp"],
      noDirectories,
    );
    expect(includeLast.match("keep.tmp")).toEqual({
      included: true,
      patternIndex: 2,
    });
    expect(includeLast.includes("drop.tmp")).toBe(false);
  });

  test("a negation with nothing before it excludes and nothing else ships", () => {
    const filter = compileFilesFilter(["!secret.md"], noDirectories);
    expect(filter.match("secret.md")).toEqual({
      included: false,
      patternIndex: 0,
    });
    expect(filter.includes("SOUL.md")).toBe(false);
  });

  test("a literal pattern naming an existing directory expands to <dir>/**", () => {
    const filter = compileFilesFilter(
      [".agents", "!.agents/skills/private"],
      directories(".agents", ".agents/skills/private"),
    );
    expect(filter.patterns.map((p) => p.glob)).toEqual([
      ".agents/**",
      ".agents/skills/private/**",
    ]);
    expect(filter.includes(".agents/skills/x/SKILL.md")).toBe(true);
    expect(filter.includes(".agents/skills/private/SKILL.md")).toBe(false);
    // The directory itself is not a file and never matches.
    expect(filter.includes(".agents")).toBe(false);
  });

  test("a literal pattern naming a missing directory matches only that path", () => {
    const filter = compileFilesFilter(["skills"], noDirectories);
    expect(filter.patterns[0]?.glob).toBe("skills");
    expect(filter.includes("skills/one.md")).toBe(false);
    expect(filter.includes("skills")).toBe(true);
  });

  test("a pattern with glob characters is never expanded, even if a directory has that name", () => {
    const filter = compileFilesFilter(["s*"], directories("s*"));
    expect(filter.patterns[0]?.glob).toBe("s*");
  });

  test("a leading ./ and a trailing slash are ignored", () => {
    const filter = compileFilesFilter(
      ["./SOUL.md", "skills/", "!./skills/private/"],
      directories("skills", "skills/private"),
    );
    expect(filter.patterns.map((p) => p.glob)).toEqual([
      "SOUL.md",
      "skills/**",
      "skills/private/**",
    ]);
    expect(filter.includes("SOUL.md")).toBe(true);
    expect(filter.includes("skills/one.md")).toBe(true);
    expect(filter.includes("skills/private/one.md")).toBe(false);
  });

  test("keeps the author's text and index on every compiled pattern", () => {
    const filter = compileFilesFilter(["a", "!b"], noDirectories);
    expect(filter.patterns).toMatchObject([
      { index: 0, text: "a", negated: false, glob: "a" },
      { index: 1, text: "!b", negated: true, glob: "b" },
    ]);
  });
});

describe("compileFilesFilter — prunes", () => {
  test("prunes a directory no pattern can reach", () => {
    const filter = compileFilesFilter(
      ["SOUL.md", ".agents/**"],
      directories(".agents"),
    );
    expect(filter.prunes(".claude")).toBe(true);
    expect(filter.prunes(".claude/skills")).toBe(true);
    expect(filter.prunes(".agents")).toBe(false);
    expect(filter.prunes(".agents/skills")).toBe(false);
  });

  test("a negative pattern that can match below keeps the directory readable", () => {
    const filter = compileFilesFilter(["!.claude/**"], noDirectories);
    expect(filter.prunes(".claude")).toBe(false);
    expect(filter.prunes("docs")).toBe(true);
  });

  test("** and a leading **/ reach every directory", () => {
    expect(compileFilesFilter(["**"], noDirectories).prunes("any/where")).toBe(
      false,
    );
    expect(
      compileFilesFilter(["**/*.md"], noDirectories).prunes("deep/er"),
    ).toBe(false);
  });

  test("a literal file pattern prunes its own directory's siblings but not its parents", () => {
    const filter = compileFilesFilter(["docs/guide/intro.md"], noDirectories);
    expect(filter.prunes("docs")).toBe(false);
    expect(filter.prunes("docs/guide")).toBe(false);
    expect(filter.prunes("docs/guide/intro.md")).toBe(true);
    expect(filter.prunes("docs/other")).toBe(true);
    expect(filter.prunes("src")).toBe(true);
  });

  test("a single-segment wildcard is matched against the directory name", () => {
    const filter = compileFilesFilter(["skill*/*.md"], noDirectories);
    expect(filter.prunes("skills")).toBe(false);
    expect(filter.prunes("docs")).toBe(true);
  });

  test("a brace group is never pruned (it may span a slash)", () => {
    const filter = compileFilesFilter(["{a/b,c}/x"], noDirectories);
    expect(filter.prunes("z")).toBe(false);
  });

  test("a class, an escape, or a negated glob is never pruned (each can match across a slash)", () => {
    // `a[/]c` matches `a/c`: splitting the raw text on `/` would prune `a`.
    const slashInClass = compileFilesFilter(["a[/]c"], noDirectories);
    expect(slashInClass.includes("a/c")).toBe(true);
    expect(slashInClass.prunes("a")).toBe(false);

    // A negated class matches `/` too.
    const negatedClass = compileFilesFilter(["a[!x]c"], noDirectories);
    expect(negatedClass.includes("a/c")).toBe(true);
    expect(negatedClass.prunes("a")).toBe(false);

    const escapedSlash = compileFilesFilter(["a\\/c"], noDirectories);
    expect(escapedSlash.includes("a/c")).toBe(true);
    expect(escapedSlash.prunes("a")).toBe(false);

    // `!!x` leaves the glob `!x`, which matches every path but `x`.
    const negatedGlob = compileFilesFilter(["!!x"], noDirectories);
    expect(negatedGlob.includes("deep/file")).toBe(false);
    expect(negatedGlob.prunes("deep")).toBe(false);
  });

  test("pruning never changes the result: no path under a pruned directory ships", () => {
    const paths = [
      "SOUL.md",
      "README.md",
      ".env",
      ".agents/skills/x/SKILL.md",
      ".agents/skills/x/scripts/run.sh",
      ".claude/skills/x",
      "docs/guide/intro.md",
      "docs/guide/notes.tmp",
      "docs/other/a.md",
      "skills/one.md",
      "src/a/b/c.ts",
    ];
    const dirs = directories(
      ".agents",
      ".agents/skills",
      ".agents/skills/x",
      ".agents/skills/x/scripts",
      ".claude",
      ".claude/skills",
      "docs",
      "docs/guide",
      "docs/other",
      "skills",
      "src",
      "src/a",
      "src/a/b",
    );
    const allDirs = [
      ".agents",
      ".agents/skills",
      ".agents/skills/x",
      ".agents/skills/x/scripts",
      ".claude",
      ".claude/skills",
      "docs",
      "docs/guide",
      "docs/other",
      "skills",
      "src",
      "src/a",
      "src/a/b",
    ];
    const patternLists = [
      ["SOUL.md", "AGENTS.md", "SYSTEM.md", ".agents/**"],
      ["**", "!.claude/**"],
      ["**", "!**/*.tmp", "docs/guide/notes.tmp"],
      ["docs", "!docs/other"],
      ["skill*/*.md", "src/**/c.ts"],
      ["!.env"],
      ["docs[/]guide/*.md"],
      ["docs/[!x]uide/**"],
      [],
    ];
    for (const patterns of patternLists) {
      const filter = compileFilesFilter(patterns, dirs);
      for (const dir of allDirs) {
        if (!filter.prunes(dir)) continue;
        for (const path of paths) {
          if (!path.startsWith(`${dir}/`)) continue;
          expect({
            patterns,
            dir,
            path,
            included: filter.includes(path),
          }).toEqual({ patterns, dir, path, included: false });
        }
      }
    }
  });
});
