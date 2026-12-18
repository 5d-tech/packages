// Shared schedule vectors keep additive manifest parsing and consent requests portable.

import { expect, test } from "bun:test";
import vectors from "../../../vendor/protocols/axe/specs/schedule-vectors.json";
import { parseManifest } from "./manifest";

for (const vector of vectors.valid) {
  test(`schedule valid: ${vector.name}`, () => {
    expect(
      parseManifest(
        JSON.stringify({
          name: "schedule",
          version: "1.0.0",
          manifestVersion: 1,
          entrypoint: "bun agent.js",
          schedule: vector.schedule,
          runtime: { schedule: ["resume"] },
        }),
      ).schedule,
    ).toEqual(vector.schedule);
  });
}
for (const vector of vectors.invalid) {
  test(`schedule invalid: ${vector.name}`, () => {
    expect(() =>
      parseManifest(
        JSON.stringify({
          name: "schedule",
          version: "1.0.0",
          manifestVersion: 1,
          entrypoint: "bun agent.js",
          schedule: vector.schedule,
        }),
      ),
    ).toThrow();
  });
}
test("schedule grants and inline prompt limits are explicit", () => {
  for (const runtime of [{ schedule: ["cron"] }, { schedule: ["unknown"] }]) {
    expect(() =>
      parseManifest(
        JSON.stringify({
          name: "schedule",
          version: "1.0.0",
          manifestVersion: 1,
          entrypoint: "bun agent.js",
          runtime,
        }),
      ),
    ).toThrow();
  }
  expect(() =>
    parseManifest(
      JSON.stringify({
        name: "schedule",
        version: "1.0.0",
        manifestVersion: 1,
        entrypoint: "bun agent.js",
        schedule: { cron: "0 9 * * *", prompt: "x".repeat(4001) },
      }),
    ),
  ).toThrow();
});
