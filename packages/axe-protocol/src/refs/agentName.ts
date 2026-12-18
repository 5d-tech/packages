// The agent name: one rule, enforced wherever a name enters the system.
//
// A name is an addressable identifier, not a title. It appears in a
// `@owner/name` ref, in the `<name>.axe` file the CLI packs and stages, and as
// the unique key of an agent within a namespace — so the charset is the
// intersection of what a URL, a filename, and a database key can all carry
// safely. `agentRef.ts` describes the same charset from the READ side (which
// refs parse); this module is the WRITE side (which names may exist), and both
// import one definition so the two can never drift.
//
// Before this module the surfaces disagreed: CreateAgent accepted anything
// without control characters or slashes (spaces, unicode, 100 chars), while
// bundle staging and ref resolution required the strict charset. A name could
// therefore be created that no ref could address and no bundle could be packed
// from — the failure surfacing much later as an unrelated-looking filename
// error.
//
// Casing is preserved rather than normalized: unlike handles, agent names are
// not a claimed global namespace, and `MyAgent` reads as the author intended.
// Uniqueness is per (namespace, name) exactly as stored.

import { AGENT_REF_NAME_PATTERN } from "./agentRef";

/** Minimum agent-name length, inclusive. */
export const AGENT_NAME_MIN_LENGTH = 1;

/** Maximum agent-name length, inclusive. Matches the previous web-form cap. */
export const AGENT_NAME_MAX_LENGTH = 100;

/**
 * Names that are legal in the charset but unusable as path segments. `.` and
 * `..` are the current directory and its parent in every filesystem the CLI
 * writes a staged bundle into, and a leading dot makes a hidden file whose
 * bundle a developer cannot see in `ls`.
 */
const PATH_UNSAFE_NAMES: ReadonlySet<string> = new Set([".", ".."]);

/**
 * Explains why an agent name is unacceptable, or returns null when it is fine.
 * The message is user-facing — it reaches CLI output and API errors — so it
 * says what to do rather than restating the pattern.
 *
 * Expects the exact string that would be stored: surrounding whitespace is a
 * failure, not something to trim, because a name that differs from what the
 * caller sent is a name they did not choose.
 */
export function invalidAgentNameReason(name: string): string | null {
  if (name !== name.trim()) {
    return "Cannot start or end with whitespace.";
  }
  if (name.length < AGENT_NAME_MIN_LENGTH) {
    return "Cannot be empty.";
  }
  if (name.length > AGENT_NAME_MAX_LENGTH) {
    return `Must be at most ${AGENT_NAME_MAX_LENGTH} characters.`;
  }
  if (!AGENT_REF_NAME_PATTERN.test(name)) {
    return "Use letters, digits, '.', '_', or '-' only — no spaces.";
  }
  if (PATH_UNSAFE_NAMES.has(name)) {
    return "Cannot be '.' or '..'.";
  }
  if (name.startsWith(".")) {
    return "Cannot start with '.'.";
  }
  return null;
}

/** True when the name passes every rule. */
export function isValidAgentName(name: string): boolean {
  return invalidAgentNameReason(name) === null;
}
