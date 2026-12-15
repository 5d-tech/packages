// Guards the internal consistency of the publish caps.
//
// The lockfile (`ai.lock.json`) holds one JSON record per bundled file, so its
// worst-case size is a function of the entry count and the per-entry path
// length. If MAX_LOCKFILE_BYTES ever drifts below that worst case, a bundle at
// the entry/path limits would produce a lockfile that its own validator rejects
// — a valid bundle made unpublishable. This test pins the invariant so the caps
// can't silently diverge again.

import { describe, expect, test } from "bun:test";
import {
  MAX_BUNDLE_ENTRIES,
  MAX_LOCKFILE_BYTES,
  MAX_PATH_LENGTH,
} from "./limits";

describe("bundle limits consistency", () => {
  test("the lockfile cap fits the worst-case entry/path caps", () => {
    // A serialized lockfile entry is roughly:
    //   { "path": "<= MAX_PATH_LENGTH bytes>",
    //     "sha256": "<64 hex>", "size": <up to ~16 digits> }
    // plus JSON punctuation/indentation. Budget the fixed parts generously.
    const SHA256_LEN = 64;
    const SIZE_DIGITS = 16; // 8 GiB fits in well under 16 digits
    const PER_ENTRY_STRUCTURAL_OVERHEAD = 80; // keys, quotes, commas, indent, newlines
    const worstCasePerEntry =
      MAX_PATH_LENGTH +
      SHA256_LEN +
      SIZE_DIGITS +
      PER_ENTRY_STRUCTURAL_OVERHEAD;

    const worstCaseLockfileBytes = MAX_BUNDLE_ENTRIES * worstCasePerEntry;
    expect(worstCaseLockfileBytes).toBeLessThanOrEqual(MAX_LOCKFILE_BYTES);
  });
});
