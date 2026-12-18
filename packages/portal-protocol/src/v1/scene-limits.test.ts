// Checks finite scene JSON and UTF-8 bounds before application values reach serialization.
import { expect, test } from "bun:test";
import {
  SCENE_BUNDLE_MAX_BYTES,
  SCENE_ENTRY_FILE_MAX_BYTES,
  SCENE_EVENT_MAX_WIRE_BYTES,
  SCENE_FILES_MAX_WIRE_BYTES,
  SCENE_HTML_MAX_BYTES,
  SCENE_STORED_BUNDLE_MAX_BYTES,
  SCENE_STORED_EVENT_MAX_WIRE_BYTES,
  SCENE_STORED_FILES_MAX_WIRE_BYTES,
  SCENE_STORED_HTML_MAX_BYTES,
  validSceneHtml,
  validSceneIdentifier,
  validSceneJson,
  validSceneString,
} from "./scene-limits.ts";
import type { JsonValue } from "./types.ts";
import {
  parseAgentEvent,
  parseCommandRequest,
  parseHydrateSessionRequest,
} from "./wire.ts";

/** UTF-8 size of a value's JSON encoding, the form every transport carries. */
function bytesOf(value: JsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

test("scene JSON rejects executable and native values without invoking callbacks", () => {
  let calls = 0;
  const accessor = Object.defineProperty({}, "value", {
    enumerable: true,
    get() {
      calls += 1;
      return 1;
    },
  });
  const hidden = Object.defineProperty({}, "toJSON", {
    value() {
      calls += 1;
      return {};
    },
  });
  const tagged = Object.defineProperty({}, Symbol.toStringTag, {
    get() {
      calls += 1;
      return "Object";
    },
  });
  const array = Object.assign([], {
    toJSON() {
      calls += 1;
      return [];
    },
  });
  const sparse: JsonValue[] = [];
  sparse.length = 2;
  const cycle: JsonValue[] = [];
  cycle.push(cycle);
  for (const value of [
    new Date(),
    () => 1,
    NaN,
    Infinity,
    undefined,
    1n,
    Symbol(),
    accessor,
    hidden,
    tagged,
    array,
    cycle,
    sparse,
  ]) {
    // SAFETY: Deliberately violate the static API to test untyped callers at its runtime boundary.
    expect(validSceneJson(value as JsonValue)).toBe(false);
  }
  expect(calls).toBe(0);
});

test("scene JSON and text bounds count UTF-8 bytes and reject malformed Unicode", () => {
  expect(validSceneJson({ value: [null, true, false, 3, "🙂"] })).toBe(true);
  expect(validSceneJson("a".repeat(65_534))).toBe(true);
  expect(validSceneJson("a".repeat(65_535))).toBe(false);
  expect(validSceneIdentifier("🙂".repeat(32))).toBe(true);
  expect(validSceneIdentifier("🙂".repeat(33))).toBe(false);
  expect(validSceneIdentifier("\ud800")).toBe(false);
  expect(
    validSceneString("x".repeat(SCENE_HTML_MAX_BYTES), SCENE_HTML_MAX_BYTES),
  ).toBe(true);
  expect(
    validSceneString(
      "x".repeat(SCENE_HTML_MAX_BYTES + 1),
      SCENE_HTML_MAX_BYTES,
    ),
  ).toBe(false);
  let nested: JsonValue = null;
  for (let depth = 0; depth < 32; depth += 1) nested = [nested];
  expect(validSceneJson(nested)).toBe(true);
  expect(validSceneJson([nested])).toBe(false);
});

test("scene source is bounded by its JSON encoding, so escapes count", () => {
  expect(validSceneHtml("x".repeat(SCENE_HTML_MAX_BYTES))).toBe(true);
  expect(validSceneHtml("x".repeat(SCENE_HTML_MAX_BYTES + 1))).toBe(false);
  // A quote is one source byte and two encoded bytes.
  expect(validSceneHtml('"'.repeat(SCENE_HTML_MAX_BYTES / 2))).toBe(true);
  expect(validSceneHtml('"'.repeat(SCENE_HTML_MAX_BYTES / 2 + 1))).toBe(false);
  // U+0001 is one source byte and six encoded bytes.
  expect(
    validSceneHtml("\u0001".repeat(Math.floor(SCENE_HTML_MAX_BYTES / 6) + 1)),
  ).toBe(false);
  expect(validSceneHtml("")).toBe(false);
});

test("a scene event or command padded past the wire bound is refused, whatever field carries the padding", () => {
  const html = '"'.repeat(SCENE_HTML_MAX_BYTES / 2);
  const scene = {
    sessionId: "s",
    sequence: 1,
    payload: { type: "setScene", sceneId: "board", html },
  };
  const room = SCENE_EVENT_MAX_WIRE_BYTES - bytesOf(scene);
  expect(room).toBeGreaterThan(0);
  // Unknown fields are kept, so they count: on the envelope, on the payload,
  // or beside a command. Under the bound they pass; over it, nothing does.
  expect(
    parseAgentEvent({ ...scene, extension: "x".repeat(room - 20) }),
  ).toBeDefined();
  expect(
    parseAgentEvent({ ...scene, extension: "x".repeat(room + 1) }),
  ).toBeUndefined();
  expect(
    parseAgentEvent({
      ...scene,
      payload: { ...scene.payload, extension: "x".repeat(room + 1) },
    }),
  ).toBeUndefined();
  const echo = {
    sessionId: "s",
    sequence: 1,
    commandId: "c",
    payload: {
      type: "echoCommand",
      command: {
        type: "custom",
        sceneId: "board",
        turnId: "t",
        name: "move",
        data: null,
        pad: "x".repeat(SCENE_EVENT_MAX_WIRE_BYTES),
      },
    },
  };
  expect(parseAgentEvent(echo)).toBeUndefined();
  expect(
    parseCommandRequest({
      commandId: "c",
      pad: "x".repeat(SCENE_EVENT_MAX_WIRE_BYTES),
      payload: echo.payload.command,
    }),
  ).toBeUndefined();
  // The bound is a scene rule; other events keep their own limits.
  expect(
    parseAgentEvent({
      sessionId: "s",
      sequence: 1,
      extension: "x".repeat(SCENE_EVENT_MAX_WIRE_BYTES),
      payload: { type: "turnStart", turnId: "t" },
    }),
  ).toBeDefined();
});

test("the largest valid scene event serializes within the published wire bound", () => {
  // Worst-case escaping: every identifier byte encodes to six bytes.
  const identifier = "\u0001".repeat(128);
  const event = parseAgentEvent({
    sessionId: identifier,
    sequence: 2_147_483_647,
    createdAt: "2026-09-18T00:00:00.000Z",
    sender: { kind: "agent", handle: identifier },
    payload: {
      type: "setScene",
      sceneId: identifier,
      turnId: identifier,
      title: identifier,
      html: '"'.repeat(SCENE_HTML_MAX_BYTES / 2),
      initialState: "a".repeat(65_534),
    },
  });
  if (event === undefined) throw new Error("maximum scene was rejected");
  const bytes = new TextEncoder().encode(JSON.stringify(event)).byteLength;
  expect(bytes).toBeGreaterThan(SCENE_HTML_MAX_BYTES + 65_536);
  expect(bytes).toBeLessThanOrEqual(SCENE_EVENT_MAX_WIRE_BYTES);
});

test("the limits have the values of the spec, new and stored", () => {
  expect([
    SCENE_HTML_MAX_BYTES,
    SCENE_BUNDLE_MAX_BYTES,
    SCENE_FILES_MAX_WIRE_BYTES,
    SCENE_EVENT_MAX_WIRE_BYTES,
    SCENE_ENTRY_FILE_MAX_BYTES,
  ]).toEqual([1_048_576, 1_048_576, 1_572_864, 2_097_152, 33_554_432]);
  expect([
    SCENE_STORED_HTML_MAX_BYTES,
    SCENE_STORED_BUNDLE_MAX_BYTES,
    SCENE_STORED_FILES_MAX_WIRE_BYTES,
    SCENE_STORED_EVENT_MAX_WIRE_BYTES,
  ]).toEqual([10_485_760, 10_485_760, 14_680_064, 15_204_352]);
});

test("a stored log is read with the stored limits, a new event with the new ones", () => {
  expect(validSceneHtml("x".repeat(SCENE_HTML_MAX_BYTES + 1))).toBe(false);
  expect(
    validSceneHtml("x".repeat(SCENE_STORED_HTML_MAX_BYTES), { stored: true }),
  ).toBe(true);
  expect(
    validSceneHtml("x".repeat(SCENE_STORED_HTML_MAX_BYTES + 1), {
      stored: true,
    }),
  ).toBe(false);
  // A 5 MiB inline scene of an old log: refused as new, kept on replay and
  // hydration.
  const scene = {
    sessionId: "s",
    sequence: 1,
    payload: { type: "setScene", sceneId: "board", html: "x".repeat(5 << 20) },
  };
  expect(parseAgentEvent(scene)).toBeUndefined();
  expect(parseAgentEvent(scene, { stored: true })).toBeDefined();
  expect(parseHydrateSessionRequest({ events: [scene] })).toBeDefined();
  // The whole stored event is bounded by the stored wire bound.
  const room = SCENE_STORED_EVENT_MAX_WIRE_BYTES - bytesOf(scene);
  expect(
    parseAgentEvent(
      { ...scene, extension: "x".repeat(room - 20) },
      { stored: true },
    ),
  ).toBeDefined();
  expect(
    parseAgentEvent(
      { ...scene, extension: "x".repeat(room + 1) },
      { stored: true },
    ),
  ).toBeUndefined();
  // A command between the two bounds: its echo is kept from a stored log,
  // but a new command or echo is refused.
  const command = {
    type: "custom",
    sceneId: "board",
    turnId: "t",
    name: "move",
    data: null,
    pad: "x".repeat(SCENE_EVENT_MAX_WIRE_BYTES),
  };
  const echo = {
    sessionId: "s",
    sequence: 2,
    commandId: "c",
    payload: { type: "echoCommand", command },
  };
  expect(parseAgentEvent(echo)).toBeUndefined();
  expect(parseAgentEvent(echo, { stored: true })).toBeDefined();
  expect(parseCommandRequest({ commandId: "c", payload: command })).toBe(
    undefined,
  );
});

test("NUL is refused in every scene string, because a jsonb store cannot keep it", () => {
  expect(validSceneString("a\0b", 128)).toBe(false);
  expect(validSceneIdentifier("id\u0000")).toBe(false);
  expect(validSceneHtml("<p>\0</p>")).toBe(false);
  expect(validSceneJson({ text: "x\0y" })).toBe(false);
  expect(validSceneJson({ "k\0": 1 })).toBe(false);
  expect(
    validSceneJson({
      text: "fine",
      "\u0001": "control chars other than NUL are data",
    }),
  ).toBe(true);
});

test("prototype keys are refused inside custom data, wherever they sit", () => {
  const poisoned = JSON.parse('{"__proto__": {"polluted": true}}');
  expect(validSceneJson(poisoned)).toBe(false);
  expect(validSceneJson({ constructor: { prototype: {} } })).toBe(false);
  expect(validSceneJson({ nested: [{ prototype: 1 }] })).toBe(false);
  expect(validSceneJson({ proto: 1, construct: 2 })).toBe(true);
});

test("a prototype key beside a scene command's own fields is refused", () => {
  const custom = JSON.parse(
    '{"commandId":"c","payload":{"type":"custom","sceneId":"s","turnId":"t","name":"n","data":null,"__proto__":{"polluted":true}}}',
  );
  expect(parseCommandRequest(custom)).toBeUndefined();
  const rejected = JSON.parse(
    '{"commandId":"c","payload":{"type":"sceneRejected","sceneId":"s","reason":"user-declined","constructor":1}}',
  );
  expect(parseCommandRequest(rejected)).toBeUndefined();
  // An ordinary extension field beside the fields still passes.
  expect(
    parseCommandRequest({
      commandId: "c",
      payload: {
        type: "custom",
        sceneId: "s",
        turnId: "t",
        name: "n",
        data: null,
        extension: "kept",
      },
    })?.payload.type,
  ).toBe("custom");
});
