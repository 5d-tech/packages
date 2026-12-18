// The `files` allowlist matcher for `pack` (axe/specs/file-format.md §5.1).
//
// `agent.json` may carry `files`, an ORDERED list of patterns that says what
// ships. The schema validates the strings; this module gives them meaning.
// The rules are npm's, not gitignore's: a pattern is a glob matched against
// the root-relative POSIX path of a file, `**` crosses directories, a
// pattern with no glob characters that names an existing directory means
// everything under it, `!` negates, and the LAST matching pattern wins. A
// file no pattern matches is excluded. Deliberately absent is gitignore's
// "a pattern without a slash matches at any depth" rule: under it `*` would
// mean everything, which surprises authors.
//
// Matching uses the glob compiler in `./glob`, whose rules are Bun.Glob's
// (the matcher's original engine), so the walker needs no dependency and no
// Bun API. Browser consumers never import this file.
//
// `prunes(relDir)` lets the walker skip a directory without reading it. It is
// deliberately conservative: it returns true only when NO pattern, positive
// or negative, can match any path below the directory, so pruning can never
// change which files ship, it only avoids I/O (and avoids stat'ing symlinks
// the author excluded, which is the point of decision 4 in the plan).

import { compileGlob, type GlobMatcher } from "./glob";

/** Glob metacharacters the matcher interprets. A pattern without any is a literal path. */
const GLOB_METACHARACTERS = /[*?[\]{}]/;

/** One pattern from `files`, as the matcher applies it. */
export interface CompiledFilesPattern {
  /** Position in the `files` array; error and report output cite it. */
  index: number;
  /** The pattern as the author wrote it, `!` included. */
  text: string;
  /** True when the pattern starts with `!`. */
  negated: boolean;
  /** The glob actually matched: the body after `!`, with a directory name expanded to `<dir>/**`. */
  glob: string;
  /** The compiled glob for `glob`. */
  matcher: GlobMatcher;
}

/** The outcome of matching one file path against the allowlist. */
export interface FilesMatch {
  /** True when the file ships. */
  included: boolean;
  /**
   * Index of the LAST pattern that matched, which is the one that decided;
   * null when no pattern matched (the file is excluded as "not matched").
   */
  patternIndex: number | null;
}

/** The compiled allowlist. */
export interface FilesFilter {
  /** The patterns in `files` order, after directory expansion. */
  patterns: readonly CompiledFilesPattern[];
  /** Decides one root-relative POSIX file path. */
  match(relPath: string): FilesMatch;
  /** True when `relPath` ships. */
  includes(relPath: string): boolean;
  /**
   * True when no pattern can match any path below the root-relative
   * directory `relDir`, so the walker may skip it without changing the
   * result. False whenever in doubt.
   */
  prunes(relDir: string): boolean;
}

/**
 * Normalizes a pattern body the way an author writes paths by hand: a leading
 * `./` and trailing slashes carry no meaning, so `./skills/` is `skills`.
 */
function normalizePatternBody(body: string): string {
  let normalized = body;
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized.replace(/\/+$/, "");
}

/**
 * Compiles a validated `files` list. `isDirectory` answers whether a
 * root-relative path names an existing directory in the source tree; a
 * literal pattern (no glob characters) that does expands to `<dir>/**`, the
 * npm reading of a bare directory name. The predicate is injected so the
 * matcher itself never touches the disk and tests can drive it directly.
 */
export function compileFilesFilter(
  files: readonly string[],
  isDirectory: (relDir: string) => boolean,
): FilesFilter {
  const patterns: CompiledFilesPattern[] = files.map((text, index) => {
    const negated = text.startsWith("!");
    const body = normalizePatternBody(negated ? text.slice(1) : text);
    const glob =
      !GLOB_METACHARACTERS.test(body) && body !== "" && isDirectory(body)
        ? `${body}/**`
        : body;
    return { index, text, negated, glob, matcher: compileGlob(glob) };
  });

  const match = (relPath: string): FilesMatch => {
    let decided: CompiledFilesPattern | undefined;
    for (const pattern of patterns) {
      if (pattern.matcher.match(relPath)) decided = pattern;
    }
    if (decided === undefined) return { included: false, patternIndex: null };
    return { included: !decided.negated, patternIndex: decided.index };
  };

  return {
    patterns,
    match,
    includes: (relPath) => match(relPath).included,
    prunes: (relDir) =>
      patterns.every((pattern) => !canMatchBelow(pattern.glob, relDir)),
  };
}

/**
 * Syntax whose match can contain a `/` that the raw pattern text does not
 * show as a segment boundary: a brace group may span one, a character class
 * may hold one (`a[/]c`) or, when negated, match one, and a backslash may
 * escape one. Splitting such a pattern on `/` misreads it, so
 * {@link canMatchBelow} answers "maybe" for all of them.
 */
const SPANS_SEGMENTS = /[{[\\]/;

/**
 * Whether `glob` could match SOME path strictly below the directory `relDir`.
 * Segment by segment: `**` anywhere before the directory runs out means yes;
 * a literal segment must equal the directory's; a segment with wildcards is
 * matched as a one-segment glob. A glob that runs out of segments before the
 * directory does can only name things at or above it. A pattern with a group,
 * a class, or an escape cannot be split on `/` (see {@link SPANS_SEGMENTS}),
 * and a glob that is itself negated (`!!x` in `files`) matches almost every
 * path; both answer "maybe" (true), which only costs a directory read.
 */
function canMatchBelow(glob: string, relDir: string): boolean {
  if (SPANS_SEGMENTS.test(glob) || glob.startsWith("!")) return true;
  const globSegments = glob.split("/");
  const dirSegments = relDir.split("/");
  for (const [depth, dirSegment] of dirSegments.entries()) {
    const globSegment = globSegments[depth];
    if (globSegment === undefined) return false;
    if (globSegment.includes("**")) return true;
    if (!segmentMatches(globSegment, dirSegment)) return false;
  }
  // Every directory segment matched; the glob must still have something
  // left to name a path below the directory.
  return globSegments.length > dirSegments.length;
}

/** Whether one glob segment (no `/`, no `**`) matches one directory name. */
function segmentMatches(globSegment: string, dirSegment: string): boolean {
  return GLOB_METACHARACTERS.test(globSegment)
    ? compileGlob(globSegment).match(dirSegment)
    : globSegment === dirSegment;
}

/**
 * Whether the manifest's `files` allowlist admits `relPath`, the rule a
 * manifest reference (such as `schedule.promptPath`) must meet. No `files`
 * admits every path. A bare directory pattern is read against `paths`, the
 * bundle's entry paths. The reserved files that ship regardless of `files`
 * are not admitted by that alone, so pack and validate, which both call this,
 * accept the same references.
 */
export function filesAllowlistAdmits(
  files: readonly string[] | undefined,
  relPath: string,
  paths: readonly string[],
): boolean {
  if (files === undefined) return true;
  return compileFilesFilter(files, (dir) =>
    paths.some((path) => path.startsWith(`${dir}/`)),
  ).includes(relPath);
}
