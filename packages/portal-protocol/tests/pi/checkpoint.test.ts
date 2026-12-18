// Counting turns toward the next checkpoint: only turns that ran the model.

import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "@portal-protocol/core/v1";
import { turnsSinceCheckpoint } from "../../src/pi/checkpoint.ts";

let sequence = 0;
function event(payload: AgentEvent["payload"]): AgentEvent {
  sequence += 1;
  return { sessionId: "s", sequence, payload };
}

describe("turnsSinceCheckpoint", () => {
  test("leaves out the opening turn and the agent's own scene input", () => {
    const history: AgentEvent[] = [
      event({ type: "turnEnd", turnId: "opening", stopReason: "endTurn" }),
      event({
        type: "echoCommand",
        command: {
          type: "prompt",
          turnId: "t1",
          content: [{ type: "text", text: "hi" }],
        },
      }),
      event({ type: "turnEnd", turnId: "t1", stopReason: "endTurn" }),
      event({
        type: "echoCommand",
        command: {
          type: "custom",
          turnId: "t2",
          sceneId: "c",
          name: "state",
          data: {},
        },
      }),
      event({ type: "turnEnd", turnId: "t2", stopReason: "endTurn" }),
    ];
    expect(turnsSinceCheckpoint(history)).toBe(2);
    expect(
      turnsSinceCheckpoint(history, (input) => input.name === "state"),
    ).toBe(1);
  });
});
