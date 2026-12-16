// The scene's side of the kit against a fake scene host: replies, the
// outbox, slots, cues, parts, jobs and the delayed busy sign. Also the
// schema checker both sides share, and the built script being up to date.

import { expect, jest, test } from "bun:test";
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
  let transientSubscribed = false;
  let onStatus: (status: SceneStatus) => void = () => {};
  const attempts: { name: string; data: JsonValue; at: number }[] = [];
  const refusals: string[] = [];
  const readies: JsonValue[] = [];
  const host: SceneHost = {
    onEvent: (fn, options) => {
      onEvent = fn;
      transientSubscribed = options?.transient === true;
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
      attempts.push({ name, data, at: Date.now() });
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
    attempts,
    refusals,
    readies,
    status: (status: SceneStatus) => onStatus(status),
    /** A live event with no sequence, as the bootstrap gives it to a
     * subscription that asked for transient events (else it is dropped). */
    pushTransient(payload: JsonObject) {
      if (transientSubscribed) onEvent({ payload }, false);
    },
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

test("a call reaches an already live host without another status update", async () => {
  const fake = fakeHost();
  // The host posted its live status before the kit subscribed.
  fake.status(live);
  const kit = createKit(fake.host);

  // Guard, not a regression test: the kit before 5D-1127 also sends the
  // first call here. The late subscriber's refused first send is the test
  // after this one.
  const answer = kit.call("add", { by: 2 });
  expect(fake.sent.map(({ name }) => name)).toEqual(["add"]);
  fake.push("kit.reply", { id: idOf(fake.sent[0]?.data), ok: true, value: 2 });
  expect(await answer).toBe(2);
});

test("a late kit whose first send is refused sends again after the pause", async () => {
  jest.useFakeTimers();
  try {
    const fake = fakeHost();
    // The host posted its live status before the kit subscribed, so the kit
    // never receives a status. Regression (5D-1127): the retry used to wait
    // for a status the kit never got, so the refused call never went again.
    fake.status(live);
    const kit = createKit(fake.host);
    fake.refusals.push("not-ready-or-busy");

    const answer = kit.call("add", { by: 2 });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(fake.attempts).toHaveLength(1);
    expect(fake.sent).toHaveLength(0);

    jest.advanceTimersByTime(499);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(fake.attempts).toHaveLength(1);

    jest.advanceTimersByTime(1);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(fake.attempts).toHaveLength(2);
    expect(idOf(fake.attempts[1]?.data)).toBe(idOf(fake.attempts[0]?.data));
    expect(fake.sent).toHaveLength(1);

    fake.push("kit.reply", {
      id: idOf(fake.sent[0]?.data),
      ok: true,
      value: 2,
    });
    expect(await answer).toBe(2);
  } finally {
    jest.useRealTimers();
  }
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

test("healthy sends wait for the preceding acknowledgement and need no retry timer", async () => {
  const fake = fakeHost();
  const ack = Promise.withResolvers<{ sequence: number }>();
  const host: SceneHost = {
    ...fake.host,
    send(name, data) {
      if (name === "first") return ack.promise;
      return fake.host.send(name, data);
    },
  };
  const kit = createKit(host);
  fake.status(live);
  await Promise.resolve();

  const first = kit.ask("first");
  const second = kit.ask("second");
  expect(fake.attempts).toHaveLength(0);
  ack.resolve({ sequence: 1 });
  await first;
  expect(fake.sent.map(({ name }) => name)).toEqual(["second"]);
  await second;
});

test("a synchronous host throw rejects the send and releases the queue", async () => {
  const fake = fakeHost();
  const host: SceneHost = {
    ...fake.host,
    send(name, data) {
      if (name === "first") throw new Error("scene-not-active");
      return fake.host.send(name, data);
    },
  };
  const kit = createKit(host);

  // Guard, not a regression test: the kit before 5D-1127 also passes. It
  // guards that a throw from the host's send rejects this send and lets the
  // next one go.
  await expect(kit.ask("first")).rejects.toThrow("scene-not-active");
  const second = kit.ask("second", { valid: true });
  expect(fake.sent).toEqual([{ name: "second", data: { valid: true } }]);
  await second;
});

test("a refusal does not put an older send back ahead of its replacement", async () => {
  jest.useFakeTimers();
  try {
    const fake = fakeHost();
    const ack = Promise.withResolvers<{ sequence: number }>();
    const host: SceneHost = {
      ...fake.host,
      send(name, data) {
        if (data === 1) return ack.promise;
        return fake.host.send(name, data);
      },
    };
    const kit = createKit(host);
    fake.status(live);
    await Promise.resolve();

    const refusals: string[] = [];
    const first = kit.ask("save", 1, { latest: true }).catch((error: Error) => {
      refusals.push(error.message);
    });
    const second = kit.ask("save", 2, { latest: true });
    ack.reject(new Error("not-ready-or-busy"));
    await Promise.resolve();
    await Promise.resolve();
    expect(refusals).toEqual(["superseded"]);
    await first;
    jest.advanceTimersByTime(500);
    await second;
    expect(fake.sent.map(({ data }) => data)).toEqual([2]);
  } finally {
    jest.useRealTimers();
  }
});

test("a busy host gets spaced retries and queued sends finish in order", async () => {
  jest.useFakeTimers();
  try {
    const fake = fakeHost();
    const kit = createKit(fake.host);
    fake.status(live);
    await Promise.resolve();

    // 5D-1127: five concurrent requests used to retry in bursts on status.
    fake.refusals.push("not-ready-or-busy", "not-ready-or-busy");
    const requests = [1, 2, 3, 4, 5].map((photo) =>
      kit.ask("race.photo", photo),
    );
    await Promise.resolve();
    for (let i = 0; i < 5; i++) {
      fake.status({ ...live, busy: true });
      fake.status(live);
      await Promise.resolve();
    }
    expect(fake.attempts.map(({ data }) => data)).toEqual([1]);

    jest.advanceTimersByTime(499);
    expect(fake.attempts).toHaveLength(1);
    jest.advanceTimersByTime(1);
    await Promise.resolve();
    expect(fake.attempts.map(({ data }) => data)).toEqual([1, 1]);

    fake.status({ ...live, visible: false });
    jest.advanceTimersByTime(500);
    expect(fake.attempts).toHaveLength(2);
    fake.status({ ...live, mode: "readOnly" });
    expect(fake.attempts).toHaveLength(2);
    fake.status({ ...live, busy: true });

    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
      jest.advanceTimersByTime(100);
    }
    expect(fake.attempts.map(({ data }) => data)).toEqual([
      1, 1, 1, 2, 3, 4, 5,
    ]);
    expect(fake.sent.map(({ data }) => data)).toEqual([1, 2, 3, 4, 5]);
    const times = fake.attempts.map(({ at }) => at);
    for (const [index, at] of times.entries())
      expect(at - (times[index - 1] ?? at - 100)).toBeGreaterThanOrEqual(100);
    await Promise.all(requests);
  } finally {
    jest.useRealTimers();
  }
});

test("a call whose delivery is uncertain is sent again; other refusals reject", async () => {
  const fake = fakeHost();
  const kit = createKit(fake.host);
  fake.status(live);
  fake.refusals.push("delivery-indeterminate");
  const answer = kit.call("add", null);
  await tick(600);
  expect(fake.sent).toHaveLength(1);
  expect(fake.attempts).toHaveLength(2);
  const data = fake.sent[0]?.data;
  expect(data).toEqual({ id: expect.any(String), args: null });
  const id = idOf(data);
  expect(idOf(fake.attempts[0]?.data)).toBe(id);
  fake.push("kit.reply", { id, ok: true, value: 2 });
  expect(await answer).toBe(2);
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

// Portal "Live text deltas": a transient event has no sequence.
test("a plain kit.onEvent gets durable events and no transient one", () => {
  const fake = fakeHost();
  const kit = createKit(fake.host, {});
  const seen: string[] = [];
  kit.onEvent((event) => seen.push(String(event.payload.type)));
  fake.pushTransient({ type: "textDelta", text: "he" });
  fake.push("a", 1);
  expect(seen).toEqual(["custom"]);
});

test("kit.onEvent with transient true gets both kinds, in order", () => {
  const fake = fakeHost();
  const kit = createKit(fake.host, {});
  const seen: string[] = [];
  kit.onEvent((event) => seen.push(String(event.payload.type)), {
    transient: true,
  });
  fake.push("a", 1);
  fake.pushTransient({ type: "textDelta", text: "he" });
  fake.push("b", 2);
  expect(seen).toEqual(["custom", "textDelta", "custom"]);
});

test("a transient event never reaches a pending call or a push handler", async () => {
  const fake = fakeHost();
  const kit = createKit(fake.host, {
    calls: { add: { result: { type: "number" } } },
  });
  const pushes: JsonValue[] = [];
  kit.on("kit.reply", (data) => pushes.push(data));
  fake.status(live);
  let settled = false;
  const answer = kit.call("add", null).finally(() => {
    settled = true;
  });
  await tick();
  // Even shaped like a reply, with a sequence missing, it is not one.
  fake.pushTransient({
    type: "custom",
    sceneId: "s",
    name: "kit.reply",
    data: { id: idOf(fake.sent[0]?.data), ok: true, value: 1 },
  });
  await tick();
  expect(settled).toBe(false);
  expect(pushes).toEqual([]);
  fake.push("kit.reply", { id: idOf(fake.sent[0]?.data), ok: true, value: 2 });
  expect(await answer).toBe(2);
});

test("a transient custom event reaches no push listener", () => {
  const fake = fakeHost();
  const kit = createKit(fake.host, {});
  const pushes: JsonValue[] = [];
  kit.on("tick", (data) => pushes.push(data));
  fake.pushTransient({ type: "custom", sceneId: "s", name: "tick", data: 1 });
  expect(pushes).toEqual([]);
  fake.push("tick", 2);
  expect(pushes).toEqual([2]);
});

test("unsubscribing stops both kinds of kit.onEvent", () => {
  const fake = fakeHost();
  const kit = createKit(fake.host, {});
  const plain: number[] = [];
  const transient: number[] = [];
  const offPlain = kit.onEvent(() => plain.push(1));
  const offTransient = kit.onEvent(() => transient.push(1), {
    transient: true,
  });
  offPlain();
  offTransient();
  fake.push("a", 1);
  fake.pushTransient({ type: "textDelta", text: "x" });
  expect([plain, transient]).toEqual([[], []]);
});

test("the same function registered twice with the same option runs once", () => {
  const fake = fakeHost();
  const kit = createKit(fake.host, {});
  let plain = 0;
  let transient = 0;
  const countPlain = () => {
    plain += 1;
  };
  const countTransient = () => {
    transient += 1;
  };
  kit.onEvent(countPlain);
  kit.onEvent(countPlain);
  kit.onEvent(countTransient, { transient: true });
  kit.onEvent(countTransient, { transient: true });
  fake.push("a", 1);
  fake.pushTransient({ type: "textDelta", text: "x" });
  expect([plain, transient]).toEqual([1, 2]);
});

test("a durable event reaches plain handlers before transient ones", () => {
  const fake = fakeHost();
  const kit = createKit(fake.host, {});
  const seen: string[] = [];
  kit.onEvent(() => seen.push("transient"), { transient: true });
  kit.onEvent(() => seen.push("plain"));
  fake.push("a", 1);
  expect(seen).toEqual(["plain", "transient"]);
});
