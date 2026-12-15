// The transcript rebuild must produce each case's `transcript` from its
// `events` in portal/specs/transcript-vectors.json, the vectors every
// implementation of the rebuild shares.
import { expect, test } from "bun:test";
import vectors from "../../../../vendor/protocols/portal/specs/transcript-vectors.json";
import { eventsBeforeTurn, transcriptFromEvents } from "./transcript.ts";
import type { AgentEvent } from "./types.ts";
import { parseAgentEvent, parseJsonText } from "./wire.ts";

/** Re-reads fixture events through the wire parser, as a transport would. */
function eventsOf(raw: readonly object[]): AgentEvent[] {
  return raw.map((entry) => {
    const value = parseJsonText(JSON.stringify(entry));
    const event = value === undefined ? undefined : parseAgentEvent(value);
    if (event === undefined)
      throw new Error("invalid transcript fixture event");
    return event;
  });
}

for (const vector of vectors.cases) {
  test(`transcript vector: ${vector.name}`, () => {
    const rebuilt = transcriptFromEvents(eventsOf(vector.events), []);
    expect(parseJsonText(JSON.stringify(rebuilt))).toEqual(
      parseJsonText(JSON.stringify(vector.transcript)),
    );
  });
}

test("eventsBeforeTurn drops the resumed turn's own events", () => {
  const first = vectors.cases[0];
  expect(first).toBeDefined();
  expect(eventsBeforeTurn(eventsOf(first?.events ?? []), "t1")).toEqual([]);
});
