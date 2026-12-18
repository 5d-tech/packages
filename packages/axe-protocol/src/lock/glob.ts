// Glob matcher for the `files` allowlist (axe/specs/file-format.md §5.1).
//
// The allowlist matcher used `Bun.Glob` until the CLI moved to standard Node
// APIs; this module is the drop-in replacement, with Bun.Glob's rules
// verified case by case in glob.test.ts so an existing manifest keeps packing
// the same files:
//   - `*` matches any run of characters except `/`; `?` matches one
//     character (one code point) except `/`. Dotfiles get no special
//     treatment and there is no case folding.
//   - `**` crosses directories only when it is a whole path segment: it
//     follows the pattern start, a `/`, a `{`, or a `,` inside a group, and
//     is followed by a `/` or the pattern end. `a/**` matches `a/` and
//     everything below it but not `a`; `**/b` matches `b` at any depth.
//     Anywhere else (`a**`, `**a`, `***`) it is just `*`.
//   - `[abc]`, `[a-z]`, and the negated `[!abc]` / `[^abc]` are character
//     classes; a `]` right after the opening bracket is literal. A negated
//     class matches `/`.
//   - `{a,b}` matches either alternative; groups nest and may contain `/`.
//   - `\` escapes the next character. A leading `!` negates the whole
//     pattern (two leading `!` cancel out).
//   - A malformed pattern (unterminated class or group, trailing `\`,
//     inverted range) matches nothing rather than throwing, as Bun.Glob does.
//
// The pattern is compiled to a small nondeterministic automaton (NFA) over
// code points, and a path is matched by stepping the set of live states one
// code point at a time. The work is bounded by (pattern length) x (path
// length). An earlier version compiled to a `RegExp`, whose backtracking made
// a pattern such as `*a*a*a*a*b` take exponential time on a long run of `a`;
// `glob.test.ts` compares this matcher with that one over generated input. A
// `?` and a class consume one code point, not one UTF-16 unit, and `**` also
// spans a line terminator: `\n`, `\r`, U+2028 and U+2029 are ordinary
// characters in a POSIX file name, and Bun.Glob matches them.

/** A compiled glob; the shape `Bun.Glob` exposes, so callers read the same. */
export interface GlobMatcher {
  /** True when the whole of `path` matches the pattern. */
  match(path: string): boolean;
}

/** A test that one code point passes or fails. */
type CharTest = (char: string) => boolean;

/** The parsed pattern: a tree of sequences, alternatives and repeats. */
type GlobNode =
  | { kind: "char"; test: CharTest }
  | { kind: "repeat"; test: CharTest }
  | { kind: "optional"; item: GlobNode }
  | { kind: "seq"; items: GlobNode[] }
  | { kind: "alt"; options: GlobNode[] };

/** One NFA state: consume a code point, branch without input, or accept. */
type NfaState =
  | { kind: "char"; test: CharTest; out: number }
  | { kind: "split"; outs: number[] }
  | { kind: "match" };

/** Index of the accepting state in every compiled NFA. */
const MATCH_STATE = 0;

/** Matches any code point, `/` and line terminators included. */
const ANY_CHAR: CharTest = () => true;
/** Matches any code point except `/`. */
const NOT_SLASH: CharTest = (char) => char !== "/";

/**
 * Compiles a glob pattern. Never throws: a pattern the syntax cannot express
 * compiles to a matcher that matches nothing.
 */
export function compileGlob(pattern: string): GlobMatcher {
  let negated = false;
  let body = pattern;
  while (body.startsWith("!")) {
    negated = !negated;
    body = body.slice(1);
  }
  const tree = parseGlob(body);
  if (tree === null) {
    return { match: () => false };
  }
  const states: NfaState[] = [{ kind: "match" }];
  const start = compileNode(tree, MATCH_STATE, states);
  return { match: (path) => runNfa(states, start, path) !== negated };
}

/**
 * Adds the states for `node` to `states`, wired so that a match of `node`
 * continues at state `next`. Returns the entry state. Compiling back to
 * front this way needs no patch lists.
 */
function compileNode(node: GlobNode, next: number, states: NfaState[]): number {
  switch (node.kind) {
    case "char":
      return states.push({ kind: "char", test: node.test, out: next }) - 1;
    case "repeat": {
      const split: NfaState = { kind: "split", outs: [] };
      const splitIndex = states.push(split) - 1;
      const charIndex =
        states.push({ kind: "char", test: node.test, out: splitIndex }) - 1;
      split.outs = [charIndex, next];
      return splitIndex;
    }
    case "optional":
      return (
        states.push({
          kind: "split",
          outs: [compileNode(node.item, next, states), next],
        }) - 1
      );
    case "seq": {
      let entry = next;
      for (let i = node.items.length - 1; i >= 0; i -= 1) {
        const item = node.items[i];
        if (item !== undefined) entry = compileNode(item, entry, states);
      }
      return entry;
    }
    case "alt":
      return (
        states.push({
          kind: "split",
          outs: node.options.map((option) => compileNode(option, next, states)),
        }) - 1
      );
  }
}

/**
 * Runs the NFA over the code points of `path`. Each step visits each state
 * at most once, so the work is O(states x code points) for any input.
 */
function runNfa(
  states: readonly NfaState[],
  start: number,
  path: string,
): boolean {
  const seen = new Uint32Array(states.length);
  let generation = 1;
  let current: number[] = [];
  addWithClosure(states, start, current, seen, generation);
  for (const char of path) {
    generation += 1;
    const following: number[] = [];
    for (const index of current) {
      const state = states[index];
      if (state?.kind === "char" && state.test(char)) {
        addWithClosure(states, state.out, following, seen, generation);
      }
    }
    if (following.length === 0) return false;
    current = following;
  }
  return current.includes(MATCH_STATE);
}

/**
 * Adds state `index` and every state reachable from it without input to
 * `into`. A split state is followed, not added. `seen` marks the states
 * already visited in this step (`generation`), so each is visited once.
 */
function addWithClosure(
  states: readonly NfaState[],
  index: number,
  into: number[],
  seen: Uint32Array,
  generation: number,
): void {
  const pending = [index];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (seen[next] === generation) continue;
    seen[next] = generation;
    const state = states[next];
    if (state?.kind === "split") {
      pending.push(...state.outs);
    } else {
      into.push(next);
    }
  }
}

/**
 * Deepest `{` nesting a pattern may have. Compiling recurses once per level,
 * so an unbounded depth would overflow the stack; a deeper pattern matches
 * nothing, like any other pattern the syntax cannot express.
 */
const MAX_GROUP_DEPTH = 64;

/** An open `{` group while parsing: the alternatives closed so far and the current one. */
interface OpenGroup {
  options: GlobNode[];
  items: GlobNode[];
}

/**
 * Parses the glob body into a tree, code point by code point. Returns null
 * for an unterminated class, an unbalanced `{`, a trailing backslash, an
 * inverted class range, or groups nested deeper than {@link MAX_GROUP_DEPTH}.
 */
function parseGlob(body: string): GlobNode | null {
  const chars = Array.from(body);
  const groups: OpenGroup[] = [];
  let items: GlobNode[] = [];
  let i = 0;
  while (i < chars.length) {
    const char = chars[i] ?? "";
    const group = groups.at(-1);
    if (char === "{") {
      if (groups.length >= MAX_GROUP_DEPTH) return null;
      groups.push({ options: [], items });
      items = [];
      i += 1;
    } else if (char === "," && group) {
      group.options.push({ kind: "seq", items });
      items = [];
      i += 1;
    } else if (char === "}" && group) {
      // A `}` with no open group is an ordinary character (handled below).
      groups.pop();
      group.options.push({ kind: "seq", items });
      items = group.items;
      items.push({ kind: "alt", options: group.options });
      i += 1;
    } else {
      const step = parseTokenAt(chars, i, groups.length);
      if (step === null) return null;
      items.push(...step.nodes);
      i = step.next;
    }
  }
  return groups.length === 0 ? { kind: "seq", items } : null;
}

/** One parsed token: its nodes and where to resume. */
interface GlobStep {
  nodes: GlobNode[];
  next: number;
}

/** Parses the non-group token at `i`; null when the pattern is malformed there. */
function parseTokenAt(
  chars: readonly string[],
  i: number,
  depth: number,
): GlobStep | null {
  const char = chars[i] ?? "";
  switch (char) {
    case "\\": {
      const escaped = chars[i + 1];
      if (escaped === undefined) return null;
      return { nodes: [literal(escaped)], next: i + 2 };
    }
    case "*":
      return parseStars(chars, i, depth);
    case "[":
      return parseClass(chars, i);
    case "?":
      return { nodes: [{ kind: "char", test: NOT_SLASH }], next: i + 1 };
    default:
      return { nodes: [literal(char)], next: i + 1 };
  }
}

/** A node that matches exactly the code point `expected`. */
function literal(expected: string): GlobNode {
  return { kind: "char", test: (char) => char === expected };
}

/**
 * Parses a run of `*`. Exactly two stars that fill a whole segment are a
 * globstar: `**` + `/` is zero or more whole segments (the slash is consumed
 * with it), a final `**` is the rest of the path. Every other run is `*`.
 */
function parseStars(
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
  if (!isGlobstar) {
    return { nodes: [{ kind: "repeat", test: NOT_SLASH }], next: i + run };
  }
  const rest: GlobNode = { kind: "repeat", test: ANY_CHAR };
  if (next !== "/") return { nodes: [rest], next: i + run };
  return {
    nodes: [
      { kind: "optional", item: { kind: "seq", items: [rest, literal("/")] } },
    ],
    next: i + run + 1,
  };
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

/** An inclusive range of code points inside a class. */
interface ClassRange {
  low: number;
  high: number;
}

/**
 * Parses a character class starting at the `[` at `start`. Handles `!`/`^`
 * negation and a leading literal `]`; members come from
 * {@link readClassMember}. Returns null when the class never closes or holds
 * an inverted range. A negated class matches `/`.
 */
function parseClass(chars: readonly string[], start: number): GlobStep | null {
  const negated = chars[start + 1] === "!" || chars[start + 1] === "^";
  const firstMember = start + (negated ? 2 : 1);
  let i = firstMember;
  const ranges: ClassRange[] = [];
  while (chars[i] !== undefined) {
    if (chars[i] === "]" && i > firstMember) {
      const test: CharTest = (char) => {
        const code = char.codePointAt(0) ?? -1;
        const inClass = ranges.some(
          (range) => code >= range.low && code <= range.high,
        );
        return inClass !== negated;
      };
      return { nodes: [{ kind: "char", test }], next: i + 1 };
    }
    const member = readClassMember(chars, i);
    if (member === null) return null;
    ranges.push(member.range);
    i = member.next;
  }
  return null;
}

/**
 * Reads one class member at `i`: a range `a-z` when a `-` and a range end
 * follow, otherwise one character. A `-` right before the closing `]` is a
 * literal, so `[a-]` is the two characters `a` and `-`. An inverted range
 * such as `z-a` is malformed (null).
 */
function readClassMember(
  chars: readonly string[],
  i: number,
): { range: ClassRange; next: number } | null {
  const low = readClassChar(chars, i);
  if (low === null) return null;
  const lowCode = low.char.codePointAt(0) ?? 0;
  const rangeEnd = chars[low.next + 1];
  if (chars[low.next] !== "-" || rangeEnd === undefined || rangeEnd === "]") {
    return { range: { low: lowCode, high: lowCode }, next: low.next };
  }
  const high = readClassChar(chars, low.next + 1);
  if (high === null) return null;
  const highCode = high.char.codePointAt(0) ?? 0;
  if (highCode < lowCode) return null;
  return { range: { low: lowCode, high: highCode }, next: high.next };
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
