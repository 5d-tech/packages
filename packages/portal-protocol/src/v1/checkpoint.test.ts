// Regression tests for portable checkpoints, echo conversion, and command identity.
import { expect, test } from "bun:test";
import {
  canonicalDigest,
  canonicalJson,
  commandDigest,
  convertLegacyAgentEvent,
} from "./checkpoint.ts";
import type { CheckpointEvent, JsonObject } from "./types.ts";
import { parseAgentEvent, parseJsonText } from "./wire.ts";

const legacy = {
  sessionId: "s",
  sequence: 2,
  commandId: "c",
  extra: true,
  payload: { type: "cancel", turnId: "t", extra: { z: 1 } },
};

test("legacy conversion preserves extras and wraps exactly once", () => {
  const converted = convertLegacyAgentEvent(legacy);
  expect(converted).toEqual({
    ...legacy,
    payload: { type: "echoCommand", command: legacy.payload },
  });
  expect(convertLegacyAgentEvent(converted ?? null)).toEqual(converted);
  expect(convertLegacyAgentEvent({ ...legacy, sequence: "2" })).toBeUndefined();
  expect(
    convertLegacyAgentEvent({ ...legacy, payload: { type: "cancel" } }),
  ).toBeUndefined();
});

test("checkpoint strings round trip exactly and distinguish absent from empty", () => {
  for (const data of [undefined, "", '{"z": 1, "a":2}', "é\\n\n😀"]) {
    const payload: CheckpointEvent & JsonObject = {
      type: "checkpoint" as const,
      checkpointId: "cp",
      throughSequence: 1,
      summary: "done",
    };
    if (data !== undefined) payload.data = data;
    expect(
      parseAgentEvent({ sessionId: "s", sequence: 2, payload })?.payload,
    ).toEqual(payload);
  }
});

test("checkpoint rejects bad bounds and malformed known fields", () => {
  const payload = {
    type: "checkpoint",
    checkpointId: "cp",
    throughSequence: 1,
    summary: "done",
  };
  const patches: JsonObject[] = [
    { summary: "" },
    // Blank means Unicode White_Space or U+FEFF (NEL is not JS `\s`; the BOM
    // is not Unicode White_Space).
    { summary: "\u0085" },
    { summary: "\uFEFF" },
    { summary: " \t\n\u00A0\u2028\uFEFF" },
    { summary: "é".repeat(32769) },
    { data: "\0" },
    { data: null },
    { data: "x".repeat(1048577) },
    { throughSequence: 0 },
    { throughSequence: 2 },
    { checkpointId: "" },
  ];
  for (const patch of patches) {
    expect(
      parseAgentEvent({
        sessionId: "s",
        sequence: 2,
        payload: { ...payload, ...patch },
      }),
    ).toBeUndefined();
  }
  expect(
    parseAgentEvent({
      sessionId: "s",
      sequence: 2,
      payload: { type: "echoCommand", command: { type: "unknown" } },
    }),
  ).toBeUndefined();
});

test("command identity sorts keys recursively and retains meaningful distinctions", () => {
  expect(commandDigest({ type: "cancel", turnId: "t" })).toBe(
    commandDigest({ turnId: "t", type: "cancel" }),
  );
  expect(
    canonicalJson({
      "2": 2,
      "10": 10,
      z: { b: 1, a: -0 },
      a: [1e-7, 1e21, "😀", "é"],
    }),
  ).toBe('{"10":10,"2":2,"a":[1e-7,1e+21,"😀","é"],"z":{"a":0,"b":1}}');
  expect(canonicalJson({ a: null })).not.toBe(canonicalJson({}));
  // @ts-expect-error Exercise malformed runtime input at the JSON boundary.
  expect(() => canonicalJson({ a: undefined })).toThrow();
  expect(() => canonicalJson(Number.NaN)).toThrow();
  // @ts-expect-error Exercise malformed runtime input at the JSON boundary.
  expect(() => canonicalJson(new Date())).toThrow();
});

test("canonical echo preserves nested command extensions after validation", () => {
  const command = {
    type: "prompt" as const,
    turnId: "t",
    content: [
      { type: "text" as const, text: "hi", extension: { preserved: true } },
    ],
    continuation: true,
  };
  expect(
    parseAgentEvent({
      sessionId: "s",
      sequence: 1,
      commandId: "c",
      payload: { type: "echoCommand", command },
    })?.payload,
  ).toEqual({ type: "echoCommand", command });
  expect(
    parseAgentEvent({
      sessionId: "s",
      sequence: 2,
      payload: {
        type: "checkpoint",
        checkpointId: "bad\0id",
        throughSequence: 1,
        summary: "valid",
      },
    }),
  ).toBeUndefined();
});

test("canonical JSON handles object keys that shadow coercion methods", () => {
  expect(canonicalJson({ toString: null, valueOf: false })).toBe(
    '{"toString":null,"valueOf":false}',
  );
});

test("canonical JSON matches shared cross-language vectors", async () => {
  const vectors = await import(
    "../../../../vendor/protocols/portal/specs/canonical-json-vectors.json"
  );
  for (const vector of vectors.default) {
    const value = parseJsonText(JSON.stringify(vector.value));
    if (value === undefined) throw new Error("invalid canonical JSON fixture");
    expect(canonicalJson(value)).toBe(vector.canonical);
    expect(canonicalDigest(value)).toBe(vector.digest);
  }
});

test("portable JSON and checkpoints reject lone Unicode surrogates", async () => {
  const vectors = await import(
    "../../../../vendor/protocols/portal/specs/canonical-json-rejections.json"
  );
  for (const vector of vectors.default) {
    const value = parseJsonText(vector.json);
    if (value !== undefined)
      expect(() => canonicalJson(value)).toThrow("Unicode");
  }
  for (const field of ["checkpointId", "summary", "data"]) {
    expect(
      parseAgentEvent({
        sessionId: "s",
        sequence: 2,
        payload: {
          type: "checkpoint",
          checkpointId: "cp",
          throughSequence: 1,
          summary: "done",
          [field]: "\ud800",
        },
      }),
    ).toBeUndefined();
  }
});
