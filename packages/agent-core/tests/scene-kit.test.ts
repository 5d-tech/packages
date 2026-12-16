// The scene's side of the kit against a fake scene host: replies, the
// outbox, slots, cues, parts, jobs and the delayed busy sign. Also the
// schema checker both sides share, and the built script being up to date.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { JsonObject, JsonValue } from "@portal-protocol/core/v1";
import { sceneKitBundle } from "../scripts/scene-kit-bundle.ts";
import { isRecord } from "../src/json.ts";
import {
  createKit,
  type SceneEvent,
  type SceneHost,
  type SceneStatus,
  schemaError,
} from "../src/scene/index.ts";
import { splitUtf8, utf8Bytes } from "../src/scene/wire.ts";

/** A scene host the test drives: it records sends and refuses on cue. */
function fakeHost() {
  const sent: { name: string; data: JsonValue }[] = [];
  let onEvent: (event: SceneEvent, replay: boolean) => void = () => {};
  let onStatus: (status: SceneStatus) => void = () => {};
  const refusals: string[] = [];
  const readies: JsonValue[] = [];
  const host: SceneHost = {
    onEvent: (fn) => {
      onEvent = fn;
    },
    onStatus: (fn) => {
      onStatus = fn;
    },
    send: async (name, data) => {
      // The kit says it is ready once live; the tests look at other sends.
      if (name === "kit.ready") {
        readies.push(data);
        return { sequence: 0 };
      }
      const refusal = refusals.shift();
      if (refusal) throw new Error(refusal);
      sent.push({ name, data });
      return { sequence: sent.length };
    },
  };
  let sequence = 0;
  return {
    host,
    sent,
    refusals,
    readies,
    status: (status: SceneStatus) => onStatus(status),
    push(name: string, data: JsonValue, replay = false) {
      sequence += 1;
      const payload: JsonObject = { type: "custom", sceneId: "s", name, data };
      onEvent({ sequence, payload }, replay);
    },
  };
}

const live: SceneStatus = { mode: "live", busy: false, visible: true };
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const idOf = (data: JsonValue | undefined) =>
  isRecord(data) ? String(data.id) : "";

test("a call resolves with the agent's reply, checked against the contract", async () => {
  const fake = fakeHost();
  const kit = createKit(fake.host, {
    calls: {
      add: {
        args: {
          type: "object",
          required: ["by"],
          properties: { by: { type: "integer" } },
        },
        result: { type: "number" },
      },
    },
  });
  fake.status(live);
  await expect(kit.call("add", { by: "two" })).rejects.toThrow(
    "add: by must be integer",
  );
  const answer = kit.call("add", { by: 2 });
  await tick();
  fake.push("kit.reply", { id: idOf(fake.sent[0]?.data), ok: true, value: 2 });
  expect(await answer).toBe(2);

  const wrong = kit.call("add", { by: 1 });
  await tick();
  fake.push("kit.reply", {
    id: idOf(fake.sent[1]?.data),
    ok: true,
    value: "two",
  });
  await expect(wrong).rejects.toThrow("not as agreed");

  const refused = kit.call("add", { by: 1 });
  await tick();
  fake.push("kit.reply", {
    id: idOf(fake.sent[2]?.data),
    ok: false,
    error: "no",
  });
  await expect(refused).rejects.toThrow("no");
});

test("a send the host refuses while busy waits and goes again, and only the newest of a kind waits", async () => {
  const fake = fakeHost();
  const kit = createKit(fake.host);
  fake.status({ ...live, busy: true });
  fake.refusals.push("not-ready-or-busy");
  const first = kit.ask("ask", { q: 1 }, { latest: true });
  await tick();
  const second = kit.ask("ask", { q: 2 }, { latest: true });
  await expect(first).rejects.toThrow("superseded");
  expect(fake.sent).toHaveLength(0);
  fake.status(live);
  await second;
  expect(fake.sent).toEqual([{ name: "ask", data: { q: 2 } }]);
});

test("a call whose delivery is uncertain is sent again; other refusals reject", async () => {
  const fake = fakeHost();
  const kit = createKit(fake.host);
  fake.status(live);
  fake.refusals.push("delivery-indeterminate");
  void kit.call("add", null);
  await tick(600);
  expect(fake.sent).toHaveLength(1);
  fake.refusals.push("scene-not-active");
  await expect(kit.ask("ask", null)).rejects.toThrow("scene-not-active");
});

test("slots keep the newest seq; cues play once and never on replay", () => {
  const fake = fakeHost();
  const kit = createKit(fake.host);
  const seen: JsonValue[] = [];
  kit.slot("count", (value) => seen.push(value));
  const any: string[] = [];
  kit.onSlot((name) => any.push(name));
  fake.push("kit.slot", { slot: "count", seq: 2, value: 2 });
  fake.push("kit.slot", { slot: "count", seq: 1, value: 1 });
  fake.push("kit.slot", { slot: "count", seq: 3, value: 3 });
  expect(seen).toEqual([2, 3]);
  expect(kit.get("count")).toBe(3);
  expect(any).toEqual(["count", "count"]);
  expect(kit.slots().get("count")).toBe(3);

  const played: JsonValue[] = [];
  kit.onCue("ding", (data) => played.push(data));
  fake.push("kit.cue", { id: "a", name: "ding", data: 1 }, true);
  fake.push("kit.cue", { id: "b", name: "ding", data: 2 });
  fake.push("kit.cue", { id: "b", name: "ding", data: 2 });
  expect(played).toEqual([2]);
});

test("pushes in parts arrive whole; jobs are tracked; notes are not pushes", () => {
  const fake = fakeHost();
  const kit = createKit(fake.host);
  const got: JsonValue[] = [];
  kit.on("big", (data) => got.push(data));
  kit.on("kit.note", (data) => got.push(data));
  const json = JSON.stringify({ name: "big", data: "é".repeat(50_000) });
  const parts = splitUtf8(json, 30_000);
  expect(parts.every((part) => utf8Bytes(part) <= 30_000)).toBe(true);
  for (const [index, part] of parts.entries())
    fake.push("kit.chunk", { key: "k", index, count: parts.length, part });
  fake.push("kit.note", { text: "for the model" });
  expect(got).toEqual(["é".repeat(50_000)]);

  fake.push("kit.job", { id: "j", label: "work", status: "running" });
  fake.push("kit.job", {
    id: "j",
    label: "work",
    status: "failed",
    error: "x",
  });
  expect(kit.jobs().get("j")).toEqual({
    id: "j",
    label: "work",
    status: "failed",
    error: "x",
  });
});

test("a call too large for one command goes in parts", async () => {
  const fake = fakeHost();
  const kit = createKit(fake.host);
  fake.status(live);
  void kit.call("save", { body: "x".repeat(150_000) });
  await tick();
  expect(fake.sent.length).toBeGreaterThan(2);
  expect(fake.sent.every((send) => send.name === "kit.part")).toBe(true);
});

test("the busy sign shows only after the delay", async () => {
  const fake = fakeHost();
  const kit = createKit(fake.host);
  const signs: boolean[] = [];
  kit.onBusy((busy) => signs.push(busy), 30);
  fake.status(live);
  fake.status({ ...live, busy: true });
  fake.status(live);
  await tick(50);
  expect(signs).toEqual([]);
  fake.status({ ...live, busy: true });
  await tick(50);
  fake.status(live);
  expect(signs).toEqual([true, false]);
});

test("the schema checker covers what TypeBox builds", () => {
  const schema = {
    type: "object",
    required: ["kind"],
    properties: {
      kind: { anyOf: [{ const: "a" }, { const: "b" }] },
      tags: { type: "array", items: { type: "string", maxLength: 3 } },
      note: { type: ["string", "null"] },
    },
    additionalProperties: false,
  };
  expect(schemaError(schema, { kind: "a", tags: ["x"], note: null })).toBe(
    undefined,
  );
  expect(schemaError(schema, { kind: "c" })).toBe('kind must be "a"');
  expect(schemaError(schema, { kind: "a", tags: ["long"] })).toBe(
    "tags[0] must have at most 3 characters",
  );
  expect(schemaError(schema, { kind: "a", extra: 1 })).toBe(
    "extra is not expected",
  );
});

test("the built kit script is up to date", async () => {
  expect(
    readFileSync(
      new URL("../src/scene/scene-kit-source.ts", import.meta.url),
      "utf8",
    ),
  ).toBe(await sceneKitBundle());
});
