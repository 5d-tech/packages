// The regex-based glob compiler that `src/lock/glob.ts` used before it moved
// to a bounded NFA matcher (CodeRabbit security scan, finding #69). It is
// kept only as a test oracle: `glob.test.ts` compares the new matcher with it
// over a generated set of patterns and paths, so the move changes no answer.
// Do not import it from product code: `RegExp.test` backtracks, and a
// pattern such as `*a*a*a*a*b` against a long run of `a` takes exponential
// time.

import type { GlobMatcher } from "../src/lock/glob";

/** Regex syntax characters that may be escaped outside a class under the `u` flag. */
const REGEXP_SYNTAX = /[\\^$.*+?()[\]{}|/]/;
/** Characters to escape inside a class under the `u` flag: the syntax set plus `-`. */
const CLASS_SYNTAX = /[\\^$.*+?()[\]{}|/-]/;

/**
 * Compiles a glob pattern. Never throws: a pattern the syntax cannot express
 * compiles to a matcher that matches nothing.
 */
export function compileGlobRegExp(pattern: string): GlobMatcher {
  let negated = false;
  let body = pattern;
  while (body.startsWith("!")) {
    negated = !negated;
    body = body.slice(1);
  }
  const regex = compileRegExp(body);
  if (regex === null) {
    return { match: () => false };
  }
  return { match: (path) => regex.test(path) !== negated };
}

/** Builds the anchored RegExp for a pattern body, or null when it is malformed. */
function compileRegExp(body: string): RegExp | null {
  const source = globToRegExpSource(body);
  if (source === null) return null;
  try {
    return new RegExp(`^(?:${source})$`, "su");
  } catch {
    // An inverted range such as `[z-a]` reaches here.
    return null;
  }
}

/** Escapes one code point for use outside a character class. */
function escapeLiteral(char: string): string {
  return REGEXP_SYNTAX.test(char) ? `\\${char}` : char;
}

/** Escapes one code point for use inside a character class. */
function escapeClassLiteral(char: string): string {
  return CLASS_SYNTAX.test(char) ? `\\${char}` : char;
}

/** One translated token: its RegExp source, where to resume, and the group depth after it. */
interface GlobStep {
  source: string;
  next: number;
  depth: number;
}

/**
 * Translates the glob body to RegExp source, code point by code point.
 * Returns null for an unterminated class, an unbalanced `{`, or a trailing
 * backslash.
 */
function globToRegExpSource(body: string): string | null {
  const chars = Array.from(body);
  let out = "";
  let depth = 0;
  let i = 0;
  while (i < chars.length) {
    const step = translateAt(chars, i, depth);
    if (step === null) return null;
    out += step.source;
    i = step.next;
    depth = step.depth;
  }
  return depth === 0 ? out : null;
}

/** Translates the token that starts at `i`; null when the pattern is malformed there. */
function translateAt(
  chars: readonly string[],
  i: number,
  depth: number,
): GlobStep | null {
  const char = chars[i] ?? "";
  switch (char) {
    case "\\":
      return translateEscape(chars, i, depth);
    case "*":
      return translateStars(chars, i, depth);
    case "[":
      return translateClass(chars, i, depth);
    case "?":
      return { source: "[^/]", next: i + 1, depth };
    case "{":
      return { source: "(?:", next: i + 1, depth: depth + 1 };
    case "}":
      // A `}` with no open group is an ordinary character.
      return depth > 0
        ? { source: ")", next: i + 1, depth: depth - 1 }
        : { source: "\\}", next: i + 1, depth };
    case ",":
      return { source: depth > 0 ? "|" : ",", next: i + 1, depth };
    default:
      return { source: escapeLiteral(char), next: i + 1, depth };
  }
}

/** `\x` is the literal `x`; a trailing backslash is malformed. */
function translateEscape(
  chars: readonly string[],
  i: number,
  depth: number,
): GlobStep | null {
  const escaped = chars[i + 1];
  if (escaped === undefined) return null;
  return { source: escapeLiteral(escaped), next: i + 2, depth };
}

/**
 * Translates a run of `*`. Exactly two stars that fill a whole segment are a
 * globstar: `**` + `/` is zero or more whole segments (the slash is consumed
 * with it), a final `**` is the rest of the path. Every other run is `*`.
 * The RegExp carries the `s` flag, so `.` also matches a line terminator,
 * which is an ordinary character in a POSIX file name.
 */
function translateStars(
  chars: readonly string[],
  i: number,
  depth: number,
): GlobStep {
  let run = 1;
  while (chars[i + run] === "*") run += 1;
  const next = chars[i + run];
  const isGlobstar =
    run === 2 &&
    opensSegment(chars, i, depth) &&
    (next === undefined || next === "/");
  if (!isGlobstar) return { source: "[^/]*", next: i + run, depth };
  if (next === "/") return { source: "(?:.*/)?", next: i + run + 1, depth };
  return { source: ".*", next: i + run, depth };
}

/** True when position `i` starts a path segment: pattern start, after `/`, `{`, or a group's `,`. */
function opensSegment(
  chars: readonly string[],
  i: number,
  depth: number,
): boolean {
  if (i === 0) return true;
  const prev = chars[i - 1];
  return prev === "/" || prev === "{" || (prev === "," && depth > 0);
}

/** Translates the character class at `i`; null when it never closes. */
function translateClass(
  chars: readonly string[],
  i: number,
  depth: number,
): GlobStep | null {
  const parsed = parseClass(chars, i);
  if (parsed === null) return null;
  return { source: parsed.source, next: parsed.end + 1, depth };
}

/**
 * Parses a character class starting at the `[` at `start`. Returns the RegExp
 * source for it and the index of its closing `]`, or null when it never
 * closes. Handles `!`/`^` negation and a leading literal `]`; members come
 * from {@link readClassMember}.
 */
function parseClass(
  chars: readonly string[],
  start: number,
): { source: string; end: number } | null {
  const negated = chars[start + 1] === "!" || chars[start + 1] === "^";
  const firstMember = start + (negated ? 2 : 1);
  let i = firstMember;
  let members = "";
  while (chars[i] !== undefined) {
    if (chars[i] === "]" && i > firstMember) {
      return { source: `[${negated ? "^" : ""}${members}]`, end: i };
    }
    const member = readClassMember(chars, i);
    if (member === null) return null;
    members += member.source;
    i = member.next;
  }
  return null;
}

/**
 * Reads one class member at `i`: a range `a-z` when a `-` and a range end
 * follow, otherwise one character. A `-` right before the closing `]` is a
 * literal, so `[a-]` is the two characters `a` and `-`.
 */
function readClassMember(
  chars: readonly string[],
  i: number,
): { source: string; next: number } | null {
  const low = readClassChar(chars, i);
  if (low === null) return null;
  const rangeEnd = chars[low.next + 1];
  if (chars[low.next] !== "-" || rangeEnd === undefined || rangeEnd === "]") {
    return { source: escapeClassLiteral(low.char), next: low.next };
  }
  const high = readClassChar(chars, low.next + 1);
  if (high === null) return null;
  return {
    source: `${escapeClassLiteral(low.char)}-${escapeClassLiteral(high.char)}`,
    next: high.next,
  };
}

/** Reads one class character at `i`, honoring a backslash escape. */
function readClassChar(
  chars: readonly string[],
  i: number,
): { char: string; next: number } | null {
  const char = chars[i];
  if (char === undefined) return null;
  if (char !== "\\") return { char, next: i + 1 };
  const escaped = chars[i + 1];
  if (escaped === undefined) return null;
  return { char: escaped, next: i + 2 };
}
