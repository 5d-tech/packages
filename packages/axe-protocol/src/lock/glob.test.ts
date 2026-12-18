// Unit tests for the glob compiler behind the `files` allowlist matcher.
//
// The expected values are Bun.Glob's, recorded when the matcher moved off it,
// so the table is the contract an existing manifest relies on. The
// last test re-checks every row against Bun.Glob itself while the suite still
// runs under Bun, so a drift in either direction is caught.

import { describe, expect, test } from "bun:test";
import { compileGlobRegExp } from "../../fixtures/glob-regexp-oracle";
import { compileGlob } from "./glob";

/** `[pattern, path, matches]` rows, grouped by the rule they pin down. */
const CASES: ReadonlyArray<readonly [string, string, boolean]> = [
  // `*` stops at a slash, matches the empty string, and matches dotfiles.
  ["*", "", true],
  ["*", "a", true],
  ["*", ".env", true],
  ["*", "a/b", false],
  ["*.md", "x.md", true],
  ["*.md", ".md", true],
  ["*.MD", "x.md", false],
  // `?` is one code point, never a slash.
  ["?", "a", true],
  ["?", "/", false],
  ["?", "", false],
  ["?", "😀", true],
  ["??", "😀", false],
  ["a?c", "abc", true],
  ["a?c", "a/c", false],
  // A whole-segment `**` crosses directories; `a/**` needs the slash.
  ["**", "", true],
  ["**", "a/b/c", true],
  ["**", ".a/.b", true],
  ["a/**", "a", false],
  ["a/**", "a/", true],
  ["a/**", "a/b/c", true],
  ["a/**", "ab", false],
  ["**/b", "b", true],
  ["**/b", "a/c/b", true],
  ["**/b", "ab", false],
  ["a/**/b", "a/b", true],
  ["a/**/b", "a/x/y/b", true],
  ["a/**/b", "ab", false],
  ["a/**/**/b", "a/b", true],
  ["**/**", "a/b", true],
  ["**/", "a/", true],
  ["**/", "a", false],
  ["**/", "", true],
  ["**/*.md", "a.md", true],
  ["**/*.md", "x/y/a.md", true],
  ["**/*.md", "x/y/a.mdx", false],
  ["**/.*", "a/.env", true],
  // Line terminators are ordinary path characters for every wildcard.
  ["**", "a\nb", true],
  ["**", "a\rb", true],
  ["**", "a\u2028b", true],
  ["**", "a\u2029b", true],
  ["**/b", "x\ny/b", true],
  ["a/**", "a/x\ny", true],
  ["*", "a\nb", true],
  ["?", "\n", true],
  ["[!a]", "\n", true],
  // A `**` that is not a whole segment is just `*`.
  ["a**", "abc", true],
  ["a**", "a/b", false],
  ["**a", "x/a", false],
  ["x**y", "x/y", false],
  ["***", "a/b", false],
  ["***", "ab", true],
  ["a/***", "a/b/c", false],
  ["?**", "a/b", false],
  ["**?", "ab", true],
  ["**a/b", "x/a/b", false],
  ["a/**b", "a/x/b", false],
  // Character classes.
  ["[ab]", "a", true],
  ["[ab]", "c", false],
  ["[a-c]", "b", true],
  ["[a-c]", "B", false],
  ["[!ab]", "c", true],
  ["[!ab]", "a", false],
  ["[!ab]", "/", true],
  ["[^ab]", "a", false],
  ["[]a]", "]", true],
  ["[!]a]", "b", true],
  ["[!]a]", "]", false],
  ["[a-]", "-", true],
  ["[a-c-e]", "-", true],
  ["[a-c-e]", "d", false],
  ["[--0]", ".", true],
  ["[\\]]", "]", true],
  ["[\\]]", "\\", false],
  ["[[]", "[", true],
  ["[a\\-c]", "-", true],
  ["[a\\-c]", "b", false],
  ["[é]", "é", true],
  ["[😀]", "😀", true],
  ["a[/]b", "a/b", true],
  ["[{]", "{", true],
  // Groups: nested, may hold a slash, empty alternatives allowed.
  ["{a,b}", "a", true],
  ["{a,b}", "c", false],
  ["{a,b}", "a,b", false],
  ["x{a,b}y", "xay", true],
  ["{a/b,c}/x", "a/b/x", true],
  ["{a/b,c}/x", "c/x", true],
  ["{a,{b,c}}", "c", true],
  ["{}", "", true],
  ["{}", "{}", false],
  ["{a,}", "", true],
  ["{a,}", "a", true],
  ["{,}", "", true],
  ["{*.md,*.txt}", "x.txt", true],
  ["{a,b}*", "bz", true],
  ["a{b,c}{d,e}", "ace", true],
  ["{a\\,b,c}", "a,b", true],
  ["{a\\}b}", "a}b", true],
  ["{[,],x}", ",", true],
  ["a}", "a}", true],
  // `**` inside a group follows the same segment rule.
  ["**/{a,b}", "x/b", true],
  ["{**/a,b}", "x/y/a", true],
  ["{**/a,b}", "b", true],
  ["{x,**/a}", "p/q/a", true],
  ["a/{**/b,c}", "a/x/y/b", true],
  ["{**,x}/y", "a/b/y", false],
  ["{**,x}/y", "x/y", true],
  ["{a,**}", "a/b", false],
  ["{a,**}", "ab", true],
  ["{a/**}", "a/b/c", false],
  ["{a/**}", "a/", true],
  ["a/{**,c}", "a/x/y", false],
  ["{a,b}/**", "a/z", true],
  ["{a,b}**", "ab/c", false],
  ["**{a,b}", "x/a", false],
  // Escapes and literals.
  ["\\*", "*", true],
  ["\\*", "a", false],
  ["a\\/b", "a/b", true],
  ["a.b", "axb", false],
  ["a+b", "a+b", true],
  ["(a)", "(a)", true],
  ["a|b", "a|b", true],
  ["$", "$", true],
  ["^", "^", true],
  ["a/", "a/", true],
  ["a/", "a", false],
  ["", "", true],
  ["", "a", false],
  ["./a", "a", false],
  ["../a", "../a", true],
  ["é*", "éa", true],
  // A leading `!` negates; two cancel; elsewhere it is literal.
  ["!a", "a", false],
  ["!a", "b", true],
  ["!!a", "a", true],
  ["!!a", "!a", false],
  ["a!b", "a!b", true],
  // Malformed patterns match nothing.
  ["[", "[", false],
  ["[]", "[]", false],
  ["[a", "[a", false],
  ["[!]", "!", false],
  ["[z-a]", "z", false],
  ["{", "{", false],
  ["{a", "{a", false],
  ["\\", "\\", false],
  ["a\\", "a\\", false],
  ["a\\", "a", false],
];

// Rows where Bun.Glob changed in Bun 1.4.4 and compileGlob keeps the Bun 1.4.2
// answer, so an existing manifest keeps packing the same files. Bun 1.4.4
// treats a `**` that a `,` or `}` follows inside a group as a globstar, and
// matches a malformed pattern as literal text instead of matching nothing.
const BUN_GLOB_DRIFT = new Set(
  [
    ["{**,x}/y", "a/b/y"],
    ["{a,**}", "a/b"],
    ["{a/**}", "a/b/c"],
    ["a/{**,c}", "a/x/y"],
    ["[", "["],
    ["[]", "[]"],
    ["[a", "[a"],
    ["{", "{"],
    ["{a", "{a"],
    ["\\", "\\"],
    ["a\\", "a\\"],
  ].map(([pattern, path]) => `${pattern}\u0000${path}`),
);

describe("compileGlob", () => {
  test.each(CASES)("%j against %j is %j", (pattern, path, matches) => {
    expect(compileGlob(pattern).match(path)).toBe(matches);
  });

  test("agrees with Bun.Glob on every row outside BUN_GLOB_DRIFT", () => {
    for (const [pattern, path] of CASES) {
      if (BUN_GLOB_DRIFT.has(`${pattern}\u0000${path}`)) continue;
      expect({
        pattern,
        path,
        matches: compileGlob(pattern).match(path),
      }).toEqual({ pattern, path, matches: new Bun.Glob(pattern).match(path) });
    }
  });

  test("never throws on a malformed pattern", () => {
    for (const pattern of ["[", "{", "\\", "[z-a]", "{a,[}"]) {
      expect(() => compileGlob(pattern).match("x")).not.toThrow();
    }
  });

  test("agrees with the old RegExp compiler on generated patterns and paths", () => {
    // A seeded generator, so a failure reproduces. The alphabets hold every
    // glob syntax character plus a few code points that stress the rules:
    // `/`, a line terminator, a non-BMP code point, and class range ends.
    let seed = 0x5eed;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return (seed >>> 8) % limit;
    };
    const draw = (alphabet: readonly string[], maxLength: number) =>
      Array.from(
        { length: random(maxLength + 1) },
        () => alphabet[random(alphabet.length)],
      ).join("");
    // The wide alphabets reach every syntax rule; the narrow ones make more
    // paths match, so both answers get exercised.
    const alphabets = [
      {
        pattern: Array.from("ab/*?[]!^-{},\\.\n😀"),
        path: Array.from("ab/.-!,\n😀{}[]*"),
      },
      { pattern: Array.from("a*?/{},[]-"), path: Array.from("aa/b") },
    ];
    const disagreements: Array<{ pattern: string; path: string }> = [];
    let matched = 0;
    for (const alphabet of alphabets) {
      for (let p = 0; p < 4000; p += 1) {
        const pattern = draw(alphabet.pattern, 9);
        const next = compileGlob(pattern);
        const old = compileGlobRegExp(pattern);
        for (let q = 0; q < 25; q += 1) {
          const path = draw(alphabet.path, 8);
          const answer = next.match(path);
          if (answer) matched += 1;
          if (answer !== old.match(path)) {
            disagreements.push({ pattern, path });
          }
        }
      }
    }
    for (const [pattern, path] of CASES) {
      if (
        compileGlob(pattern).match(path) !==
        compileGlobRegExp(pattern).match(path)
      ) {
        disagreements.push({ pattern, path });
      }
    }
    expect(disagreements).toEqual([]);
    // The generated set holds many matches, not only misses.
    expect(matched).toBeGreaterThan(3_000);
  });

  test("matches a backtracking-prone pattern in bounded time", () => {
    // `*a` repeated makes a backtracking RegExp try every way to split the
    // run of `a` between the stars: exponential in the star count. The NFA
    // does (pattern length) x (path length) work.
    const pattern = `${"*a".repeat(30)}b`;
    const path = "a".repeat(5000);
    const started = performance.now();
    expect(compileGlob(pattern).match(path)).toBe(false);
    expect(compileGlob(`{${"*a".repeat(30)},**}`).match(path)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("never throws on thousands of nested groups", () => {
    // Compiling recurses once per nesting level: unbounded, this overflowed
    // the stack (a RangeError). Too deep is a pattern that matches nothing.
    const deep = `${"{".repeat(5000)}a${"}".repeat(5000)}`;
    expect(() => compileGlob(deep)).not.toThrow();
    expect(compileGlob(deep).match("a")).toBe(false);
    // A sensible depth still works.
    const ok = `${"{".repeat(10)}a,b${"}".repeat(10)}`;
    expect(compileGlob(ok).match("b")).toBe(true);
  });

  test("the group depth limit in file-format.md is 64 levels", () => {
    // Spec: a `{` nested deeper than 64 levels matches nothing.
    const nest = (n: number) => `${"{".repeat(n)}a,b${"}".repeat(n)}`;
    expect(compileGlob(nest(64)).match("b")).toBe(true);
    expect(compileGlob(nest(65)).match("b")).toBe(false);
  });
});
