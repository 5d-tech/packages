// The Agency handle: the single namespace of human-readable identifiers.
//
// Today a handle is a username (`user.username`); the organizations phase
// makes `organization.slug` the arbiter of the same namespace (a user's
// personal org slug IS their username). Every surface that accepts, stores,
// or displays a handle — Agency's signup and web forms, `aex publish`, future
// org-slug claims — must agree on one charset and one reserved list, so both
// live here and nowhere else.
//
// Charset decisions:
// - 3–30 chars, strictly ASCII: lowercase a-z, digits, and `_` in the
//   interior only. One separator, not two — supporting both `-` and `_` is
//   confusing and doubles the lookalike space. No dots: ambiguous in URLs and
//   fatal if handles ever become subdomains. No unicode: confusable scripts
//   are a phishing vector, and the allowlist pattern rejects them wholesale.
// - No consecutive separators (`a__b`): the base charset would permit them,
//   but lookalike separator runs read as one (GitHub/npm reject them too).
// - Handles are stored lowercase; validate the lowercased form and keep any
//   display casing separately (`display_username`).

/** Minimum handle length, inclusive. */
export const HANDLE_MIN_LENGTH = 3;

/** Maximum handle length, inclusive. */
export const HANDLE_MAX_LENGTH = 30;

// Alphanumeric ends, `_` allowed only in the interior. The interior
// quantifier is derived from the length constants (bounds minus the two
// mandatory end characters) so the pattern can never drift from the explicit
// length checks in `invalidHandleReason`.
const HANDLE_PATTERN = new RegExp(
  `^[a-z0-9](?:[a-z0-9_]{${HANDLE_MIN_LENGTH - 2},${HANDLE_MAX_LENGTH - 2}})[a-z0-9]$`,
);

// Consecutive-separator guard; the base pattern alone would admit these.
const CONSECUTIVE_SEPARATORS = /__/;

/**
 * Handles nobody may claim. Route/product words that would collide with app
 * URLs or read as official ("admin", "silver"), the platform's remote-agent
 * owner sentinel ("remote" — also the future system catalog namespace), tombstone /
 * attribution displays ("ghost", "deleted", "anonymous"), and OAuth device-flow
 * surfaces ("device", "authorize-cli"). "me" is unreachable at the 3-char
 * minimum but kept as defense-in-depth should the minimum ever drop.
 */
export const RESERVED_HANDLES: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "agents",
  "agent",
  "explore",
  "create",
  "connectors",
  "login",
  "logout",
  "settings",
  "org",
  "orgs",
  "team",
  "teams",
  "silver",
  "system",
  "support",
  "remote",
  "ghost",
  "deleted",
  "anonymous",
  "device",
  "authorize-cli",
  "me",
]);

/**
 * Lowercases a handle to its canonical stored form. Handles are compared and
 * persisted in this form; display casing travels separately.
 */
export function normalizeHandle(handle: string): string {
  return handle.toLowerCase();
}

/**
 * Explains why a handle is invalid, or returns null when it is acceptable.
 * The message is user-facing (login form hints, API error messages). Expects
 * the canonical lowercase form — callers normalize first (or accept that any
 * uppercase letter fails the charset check).
 */
export function invalidHandleReason(handle: string): string | null {
  if (handle.length < HANDLE_MIN_LENGTH) {
    return `Must be at least ${HANDLE_MIN_LENGTH} characters.`;
  }
  if (handle.length > HANDLE_MAX_LENGTH) {
    return `Must be at most ${HANDLE_MAX_LENGTH} characters.`;
  }
  if (CONSECUTIVE_SEPARATORS.test(handle)) {
    return "Cannot contain consecutive '_' characters.";
  }
  if (!HANDLE_PATTERN.test(handle)) {
    return "Use lowercase letters and digits, with '_' between them.";
  }
  if (RESERVED_HANDLES.has(handle)) {
    return "This name is reserved.";
  }
  return null;
}

/** True when the (already lowercase) handle passes every rule. */
export function isValidHandle(handle: string): boolean {
  return invalidHandleReason(handle) === null;
}
