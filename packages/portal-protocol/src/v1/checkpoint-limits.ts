// Shared UTF-8 transport bounds for checkpoint summary and opaque harness state.
export const CHECKPOINT_SUMMARY_MAX_BYTES = 64 * 1024;
export const CHECKPOINT_DATA_MAX_BYTES = 1024 * 1024;
/** The bound on a checkpoint's engine-owned, opaque `sourceDigest`. */
export const CHECKPOINT_SOURCE_DIGEST_MAX_BYTES = 1024;

/** Returns whether UTF-16 encodes complete Unicode scalars without lone surrogates. */
export function isWellFormedUnicode(value: string): boolean {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    value,
  );
}

/**
 * Returns whether every character is Unicode `White_Space` or U+FEFF (the
 * BOM / zero width no-break space). This is the definition of a blank
 * checkpoint summary: `String.prototype.trim` alone keeps U+0085 (NEL), so it
 * is not used directly.
 */
export function isBlankText(value: string): boolean {
  return /^[\p{White_Space}\uFEFF]*$/u.test(value);
}
