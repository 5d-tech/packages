// The two declarations and inclusive minimum checks from agent-process.md.

import { expect, test } from "bun:test";
import vectors from "../../../vendor/protocols/axe/specs/runtime-version-vectors.json";
import {
  runtimeInfoFrom,
  runtimeVersionAtLeast,
  runtimeVersionFrom,
} from "../src/index.ts";

for (const vector of vectors) {
  test(vector.name, () => {
    const env = {
      PIC_VERSION: vector.PIC_VERSION ?? undefined,
      AGRT_VERSION: vector.AGRT_VERSION ?? undefined,
    };
    const info = runtimeInfoFrom(
      vector.runtimeVersion === null
        ? { version: 2 }
        : { version: 2, runtimeVersion: vector.runtimeVersion },
    );
    const version = runtimeVersionFrom(env, info);
    expect(version).toBe(vector.version ?? undefined);
    expect(runtimeVersionAtLeast(version, vector.minimum)).toBe(
      vector.compatible,
    );
  });
}

test("a non-string runtimeVersion leaves the schema version intact", () => {
  const info = runtimeInfoFrom({ version: 2, runtimeVersion: 20261211 });
  expect(info.version).toBe(2);
  expect(info.runtimeVersion).toBeUndefined();
});
