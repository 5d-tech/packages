// Checkpoint engine regression cases for snapshot safety and the constant-size
// ID floor state.
import { expect, test } from "bun:test";
import {
  captureEngineCheckpointState,
  type EngineCheckpointState,
  parseEngineCheckpointState,
} from "./engine-checkpoint.ts";
import { idTimestampMs, newTimeOrderedId } from "./ids.ts";
import type { AgentEvent, JsonValue } from "./types.ts";
import { parseJsonText } from "./wire.ts";

const commandId = newTimeOrderedId(1_000_000);
const turnId = newTimeOrderedId(2_000_000);

const promptEcho: AgentEvent = {
  sessionId: "s",
  sequence: 1,
  commandId,
  payload: {
    type: "echoCommand",
    command: {
      type: "prompt",
      turnId,
      content: [{ type: "text", text: "work" }],
    },
  },
};

/** The turnEnd that settles the prompt, at `sequence`. */
function turnEndAt(sequence: number): AgentEvent {
  return {
    sessionId: "s",
    sequence,
    payload: { type: "turnEnd", turnId, stopReason: "endTurn" },
  };
}

const settled: AgentEvent[] = [promptEcho, turnEndAt(2)];

/** Parses state the way a restore does: through JSON text. */
function roundTrip(
  value: EngineCheckpointState | JsonValue,
  throughSequence: number,
) {
  return parseEngineCheckpointState(
    parseJsonText(JSON.stringify(value)) ?? null,
    throughSequence,
  );
}

test("settled checkpoint state keeps only the ID floor, never the IDs", () => {
  const state = captureEngineCheckpointState(settled);
  expect(state).toEqual({ idFloor: 2_000_000, pendingRejections: [] });
  expect(roundTrip(state, 2)).toEqual(state);
});

test("the floor is the highest covered timestamp, whatever the event order", () => {
  const late = newTimeOrderedId(9_000_000);
  const early = newTimeOrderedId(5_000_000);
  const events: AgentEvent[] = [
    { ...promptEcho, commandId: late },
    {
      sessionId: "s",
      sequence: 2,
      commandId: early,
      payload: {
        type: "echoCommand",
        command: {
          type: "steer",
          turnId,
          content: [{ type: "text", text: "more" }],
        },
      },
    },
    turnEndAt(3),
  ];
  expect(captureEngineCheckpointState(events).idFloor).toBe(9_000_000);
});

test("the floor never falls below the baseline", () => {
  const state = captureEngineCheckpointState(settled, {
    idFloor: 50_000_000,
    pendingRejections: [],
  });
  expect(state.idFloor).toBe(50_000_000);
});

test("the current scene and pending rejections are carried", () => {
  const sceneId = `scene-${newTimeOrderedId(3_000_000)}`;
  const events: AgentEvent[] = [
    promptEcho,
    {
      sessionId: "s",
      sequence: 2,
      payload: { type: "setScene", sceneId, html: "<p>hi</p>", turnId },
    },
    {
      sessionId: "s",
      sequence: 3,
      commandId: "pending",
      payload: {
        type: "echoCommand",
        command: { type: "sceneRejected", sceneId, reason: "user-declined" },
      },
    },
    {
      sessionId: "s",
      sequence: 4,
      commandId: "finished",
      payload: {
        type: "echoCommand",
        command: { type: "sceneRejected", sceneId, reason: "user-declined" },
      },
    },
    turnEndAt(5),
  ];
  const earlier = {
    commandId: "earlier",
    sceneId,
    reason: "bundle-unsupported" as const,
  };
  const state = captureEngineCheckpointState(
    events,
    { idFloor: 0, pendingRejections: [earlier] },
    (commandId) => commandId !== "finished",
  );
  expect(state).toEqual({
    idFloor: 3_000_000,
    currentSceneId: sceneId,
    pendingRejections: [
      earlier,
      { commandId: "pending", sceneId, reason: "user-declined" },
    ],
  });
  expect(roundTrip(state, 5)).toEqual(state);
});

test("a removed scene is not current at the boundary", () => {
  const sceneId = `scene-${newTimeOrderedId(3_000_000)}`;
  const state = captureEngineCheckpointState(
    [
      promptEcho,
      {
        sessionId: "s",
        sequence: 2,
        payload: { type: "removeScene", sceneId, turnId },
      },
      turnEndAt(3),
    ],
    { idFloor: 0, currentSceneId: sceneId, pendingRejections: [] },
  );
  expect(state.currentSceneId).toBeUndefined();
});

test("a pre-floor state still restores, with the floor of its own IDs", () => {
  const legacy = {
    commands: [
      {
        commandId,
        digest: `sha256:${"a".repeat(64)}`,
        ack: { commandId, sequence: 1 },
      },
    ],
    usedTurnIds: [turnId, "v4-or-fixed"],
  };
  const parsed = roundTrip(legacy, 2);
  expect(parsed?.idFloor).toBe(2_000_000);
  expect(parsed?.commands?.[0]?.ack).toEqual({ commandId, sequence: 1 });
  expect(parsed?.usedTurnIds).toEqual([turnId, "v4-or-fixed"]);
  expect(roundTrip(legacy, 0)).toBeUndefined();
});

test("a floor state with an unknown field or a bad floor is refused", () => {
  expect(
    roundTrip({ idFloor: 1, pendingRejections: [], extra: 1 }, 2),
  ).toBeUndefined();
  expect(roundTrip({ idFloor: -1, pendingRejections: [] }, 2)).toBeUndefined();
  expect(roundTrip({ idFloor: 1.5, pendingRejections: [] }, 2)).toBeUndefined();
  expect(
    roundTrip({ idFloor: 1, pendingRejections: ["a"] }, 2),
  ).toBeUndefined();
  expect(
    roundTrip({ idFloor: 1, currentSceneId: "", pendingRejections: [] }, 2),
  ).toBeUndefined();
});

test("UUIDv7 IDs round-trip their millisecond timestamp", () => {
  expect(idTimestampMs(newTimeOrderedId(1_727_000_000_123))).toBe(
    1_727_000_000_123,
  );
  expect(idTimestampMs(`turn-cap-${newTimeOrderedId(42)}`)).toBe(42);
  expect(idTimestampMs(crypto.randomUUID())).toBeUndefined();
  expect(idTimestampMs("opening")).toBeUndefined();
});

test("unanswered request below turnEnd prevents checkpoint capture", () => {
  const request: AgentEvent = {
    sessionId: "s",
    sequence: 2,
    correlationId: "approval",
    payload: { type: "request", turnId, kind: "permission" },
  };
  expect(() =>
    captureEngineCheckpointState([
      ...settled.slice(0, 1),
      request,
      ...settled.slice(1),
    ]),
  ).toThrow("settled");
});
