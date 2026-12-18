// Holds the TypeScript wire readers to the shared scene vectors in
// portal/specs/scene-wire-vectors.json: which scene events and scene commands
// a log or a request may carry. A vector with
// `stored: true` is invalid as a new event, but a reader of a stored log (a
// client on replay, an engine on hydration) keeps it.
import { expect, test } from "bun:test";
import vectors from "../../../../vendor/protocols/portal/specs/scene-wire-vectors.json";
import {
  parseAgentEvent,
  parseCommandRequest,
  parseHydrateSessionRequest,
  parseJsonText,
} from "./wire.ts";

for (const vector of vectors) {
  test(`scene wire vector: ${vector.name}`, () => {
    // Re-read through the wire JSON parser, as a transport would deliver it.
    const value = parseJsonText(JSON.stringify(vector.value));
    if (value === undefined) throw new Error("invalid scene wire fixture");
    if (vector.kind !== "event") {
      expect(parseCommandRequest(value) !== undefined).toBe(vector.valid);
      return;
    }
    expect(parseAgentEvent(value) !== undefined).toBe(vector.valid);
    const stored =
      vector.valid || ("stored" in vector && vector.stored === true);
    expect(parseAgentEvent(value, { stored: true }) !== undefined).toBe(stored);
    expect(parseHydrateSessionRequest({ events: [value] }) !== undefined).toBe(
      stored,
    );
  });
}
