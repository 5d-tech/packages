// Holds the TypeScript reading of `blocked` events to the shared vectors in
// portal/specs/block-vectors.json: which `blocked` events it accepts, and the
// approval payload, with its card, it reads from each.
import { expect, test } from "bun:test";
import vectors from "../../../../vendor/protocols/portal/specs/block-vectors.json";
import { approvalBlockPayload } from "./blocks.ts";
import { parseAgentEvent, parseJsonText } from "./wire.ts";

interface Vector {
  name: string;
  event: unknown;
  valid: boolean;
  approval?: unknown;
}

for (const entry of vectors) {
  const vector: Vector = entry;
  test(`block vector: ${vector.name}`, () => {
    const value = parseJsonText(
      JSON.stringify({ sessionId: "s1", sequence: 1, payload: vector.event }),
    );
    const event = value === undefined ? undefined : parseAgentEvent(value);
    const blocked = event?.payload.type === "blocked" ? event : undefined;
    expect(blocked !== undefined).toBe(vector.valid);
    if (blocked === undefined) return;
    // The vector file is plain JSON, so the comparison is untyped.
    expect<unknown>(approvalBlockPayload(blocked.payload)).toEqual(
      vector.approval === null ? undefined : vector.approval,
    );
  });
}
