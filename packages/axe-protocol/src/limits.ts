// Single source of truth for `.axe` bundle size/shape caps.
//
// These limits bound every surface that handles untrusted bundle bytes: the
// streaming validator (`bundle/reader.ts`), the publish pipeline (backend +
// bundle-validator container), and the CLI's local pre-publish verify. They are
// deliberately generous for legitimate agents (vendored JS/Python deps) while
// keeping worst-case resource use in the disposable validator container bounded.
//
// Changing a value here is a wire-visible policy change for `aex publish`:
// bundles that previously published may start failing (or vice versa). Update
// `axe/specs/file-format.md` §10 in the same commit.

/** Maximum size of a packed `.axe` file (compressed bytes). Fits a single presigned PUT (R2 caps single-request uploads well above this). */
export const MAX_COMPRESSED_BUNDLE_BYTES = 2 * 1024 ** 3; // 2 GiB

/** Maximum total decompressed size, summed over all entries, as declared by `ai.lock.json` and enforced during inflation. */
export const MAX_TOTAL_DECOMPRESSED_BYTES = 8 * 1024 ** 3; // 8 GiB

/** Maximum number of zip entries in a bundle. */
export const MAX_BUNDLE_ENTRIES = 150_000;

/** Maximum size of `agent.json` (uncompressed). */
export const MAX_MANIFEST_BYTES = 1 * 1024 ** 2; // 1 MiB

/**
 * Maximum size of `ai.lock.json` (uncompressed). Sized to hold a worst-case
 * legitimate bundle: MAX_BUNDLE_ENTRIES (150k) entries each at MAX_PATH_LENGTH
 * (512 B) plus a 64-hex-char SHA-256 and the pretty-printed JSON scaffolding
 * serialize to ~93 MiB. 64 MiB (the previous value) would have wrongly rejected
 * such a bundle even though the entry-count and path-length caps individually
 * allow it; 128 MiB clears the worst case with headroom.
 */
export const MAX_LOCKFILE_BYTES = 128 * 1024 ** 2; // 128 MiB

/** Maximum byte length of a single entry path (UTF-8 bytes). */
export const MAX_PATH_LENGTH = 512;

/** Grouped view of the caps, convenient for passing to validators and error messages. */
export const BUNDLE_LIMITS = {
  maxCompressedBundleBytes: MAX_COMPRESSED_BUNDLE_BYTES,
  maxTotalDecompressedBytes: MAX_TOTAL_DECOMPRESSED_BYTES,
  maxBundleEntries: MAX_BUNDLE_ENTRIES,
  maxManifestBytes: MAX_MANIFEST_BYTES,
  maxLockfileBytes: MAX_LOCKFILE_BYTES,
  maxPathLength: MAX_PATH_LENGTH,
} as const;

export type BundleLimits = typeof BUNDLE_LIMITS;
