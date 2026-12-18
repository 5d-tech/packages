// Runs the shared `runtime.model` conformance vectors in
// axe/specs/model-block-vectors.json against the TypeScript manifest parser.
// Any other manifest parser (none is in this repository yet) should run the
// same file, so parsers cannot drift on which model blocks are valid or what
// they normalize to.

import { describe, expect, test } from "bun:test";
import vectors from "../../../vendor/protocols/axe/specs/model-block-vectors.json";
import { type ModelAliases, parseManifest } from "./manifest";

/** One vector's raw `model` value, as the JSON file holds it. */
type VectorModel =
  | (typeof vectors.valid)[number]["model"]
  | (typeof vectors.invalid)[number]["model"];

/** Parses a minimal current-shape manifest whose `runtime.model` is `model`. */
function parseModel(model: VectorModel): ModelAliases | undefined {
  return parseManifest(
    JSON.stringify({
      name: "vectors",
      version: "0.1.0",
      manifestVersion: 1,
      entrypoint: "bun agent.js",
      runtime: { model },
    }),
  ).runtime?.model;
}

/** The vectors' comparison form: every slot lists `recommended`, as [] when absent. */
function comparable(model: ModelAliases | undefined) {
  return Object.fromEntries(
    Object.entries(model ?? {}).map(([alias, slot]) => [
      alias,
      { ...slot, recommended: slot.recommended ?? [] },
    ]),
  );
}

describe("runtime.model shared vectors", () => {
  for (const vector of vectors.valid) {
    test(`valid: ${vector.name}`, () => {
      // Compared as plain JSON: the vector file types `type` as a string.
      const actual: object = comparable(parseModel(vector.model));
      expect(actual).toEqual(vector.normalized);
    });
  }

  for (const vector of vectors.invalid) {
    test(`invalid: ${vector.name}`, () => {
      expect(() => parseModel(vector.model)).toThrow(/agent\.json/);
    });
  }
});
