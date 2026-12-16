// Runs axe/specs/approval-result-vectors.json: the approval wait that the
// kit reads from a `tools/call` result (`approvalWaitOf`, which reads both
// `_meta` key names), and the Portal block payload made from it
// (`approvalBlockBody`).

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type JsonValue, parseJsonText } from "@portal-protocol/core/v1";
import { isRecord } from "../src/json.ts";
import { approvalBlockBody, approvalWaitOf } from "../src/runtime-tools.ts";

const file = parseJsonText(
  readFileSync(
    join(
      import.meta.dir,
      "../../../vendor/protocols/axe/specs/approval-result-vectors.json",
    ),
    "utf8",
  ),
);
const vectors =
  isRecord(file) && Array.isArray(file.vectors) ? file.vectors : [];

/** The block payload that a client makes for a result, or null. */
function blockOf(result: JsonValue): JsonValue {
  const wait = approvalWaitOf(result);
  if (wait?.requestState === undefined) return null;
  return approvalBlockBody(wait.requestState, wait.card);
}

test("the vectors file has cases", () => {
  expect(vectors.length).toBeGreaterThan(5);
});

for (const vector of vectors) {
  if (!isRecord(vector)) continue;
  test(`approval result: ${String(vector.name)}`, () => {
    expect(blockOf(vector.result ?? null)).toEqual(vector.block ?? null);
  });
}
