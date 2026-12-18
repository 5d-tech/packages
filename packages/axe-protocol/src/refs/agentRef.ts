// Shared grammar for agent-bundle references (`@owner/name[@version]`).
//
// The owner half of a ref is a handle (see handle.ts); these patterns cover
// the other two fields. The CLI validates them before sending a resolve
// request and the platform re-validates the structured fields at the trust
// boundary, so both sides must import the same definitions — a private copy
// on either side would let the wire grammar drift.

/**
 * Agent names addressable in a `@owner/name` ref. Matches the charset the CLI
 * bundle-staging path already enforces for `.axe` filenames; names outside it
 * (spaces, `/`, `@`, unicode) remain reachable through the id-based
 * `agency://agents/<id>` form only.
 */
export const AGENT_REF_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Version keys addressable after the last `@` of a ref. Versions are opaque
 * exact-match strings (no semver semantics); because `@` is the ref delimiter,
 * a published version outside this charset is not ref-addressable and only the
 * unpinned form resolves it.
 */
export const AGENT_REF_VERSION_PATTERN = /^[A-Za-z0-9._+-]+$/;
