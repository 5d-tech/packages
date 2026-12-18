// Shared `about.summary` vectors: the 140-code-point cap on a manifest's Summary.
//
// Covers axe/specs/file-format.md section 5.1. Real: `summaryLengthError`,
// `parseManifest`, `AgentManifestSchema`, `summaryLength` and the vectors in
// `axe/specs/about-summary-vectors.json`; nothing is faked. The bundle
// validator's refusal (`ABOUT_SUMMARY_TOO_LONG`) is pinned in
// `bundle/validate.test.ts` and `bundle/pack-directory.test.ts`.
//
// Accept/reject matrix:
// - `summaryLengthError` (the publish-time rule) accepts a Summary of at most
//   140 code points after trim and rejects 141, whatever the encoding width.
// - `parseManifest` and `AgentManifestSchema` accept every length, so a
//   manifest published before the cap still loads.

import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import vectors from "../../../vendor/protocols/axe/specs/about-summary-vectors.json";
import {
  AgentManifestSchema,
  MANIFEST_LIMITS,
  parseManifest,
  summaryLength,
  summaryLengthError,
} from "./manifest";

/** A minimal manifest JSON text whose `about.summary` is `summary`. */
function manifestWith(summary: string): string {
  return JSON.stringify({
    name: "summary-vector",
    version: "1.0.0",
    manifestVersion: 1,
    entrypoint: "bun agent.js",
    about: { summary },
  });
}

describe("about.summary vectors", () => {
  test("the vector limit is the schema limit", () => {
    expect(vectors.limit).toBe(MANIFEST_LIMITS.maxSummaryLength);
  });

  for (const vector of vectors.valid) {
    test(`valid: ${vector.name}`, () => {
      expect(summaryLength(vector.summary)).toBe(vector.length);
      expect(summaryLengthError(vector.summary)).toBeUndefined();
    });
  }

  for (const vector of vectors.invalid) {
    test(`invalid: ${vector.name}`, () => {
      expect(summaryLength(vector.summary)).toBe(vector.length);
      expect(summaryLengthError(vector.summary)).toBe(
        `about.summary must be 140 characters or fewer (yours is ${vector.length})`,
      );
    });
  }
});

describe("a stored manifest from before the cap", () => {
  const long = "a".repeat(252);

  test("the schema still accepts a 252-character summary", () => {
    const parsed = AgentManifestSchema.parse(JSON.parse(manifestWith(long)));
    expect(parsed.about?.summary).toBe(long);
  });

  test("parseManifest still loads every invalid vector", () => {
    for (const vector of vectors.invalid) {
      expect(parseManifest(manifestWith(vector.summary)).about?.summary).toBe(
        vector.summary,
      );
    }
  });

  test("a manifest with no about block has no summary to measure", () => {
    expect(summaryLengthError(undefined)).toBeUndefined();
  });
});

describe("the reference manifest", () => {
  // The example agents run this check against their own agent.json files in
  // 5d-tech/agents.
  test("passes the cap", async () => {
    const path = join(
      import.meta.dir,
      "../../../vendor/protocols/axe/specs/reference-agent.json",
    );
    const manifest = parseManifest(await readFile(path, "utf8"));
    expect(summaryLengthError(manifest.about?.summary)).toBeUndefined();
  });
});
