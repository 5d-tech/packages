// Unit tests for the UUIDv7 helpers that every protocol writer uses.
import { expect, test } from "bun:test";
import {
  idTimestampMs,
  newCommandId,
  newSceneId,
  newTimeOrderedId,
  newTurnId,
} from "./ids.ts";

const UUID_V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("a new ID is a canonical UUIDv7 stamped with the given time", () => {
  const id = newTimeOrderedId(1_727_000_000_123);
  expect(id).toMatch(UUID_V7);
  expect(idTimestampMs(id)).toBe(1_727_000_000_123);
});

test("IDs from the same millisecond differ", () => {
  expect(newTimeOrderedId(5)).not.toBe(newTimeOrderedId(5));
});

test("the helpers stamp the current time", () => {
  const before = Date.now();
  const ids = [newTurnId(), newCommandId()];
  const sceneId = newSceneId();
  const after = Date.now();
  for (const id of ids) expect(id).toMatch(UUID_V7);
  expect(sceneId).toMatch(/^scene-[0-9a-f-]{36}$/);
  // The scene ID's stamp counts toward the floor, so it must round-trip too.
  for (const id of [...ids, sceneId]) {
    const stamp = idTimestampMs(id) ?? 0;
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(after);
  }
});

test("a derived ID takes the time of the last UUIDv7 it contains", () => {
  expect(idTimestampMs(`turn-cap-${newTimeOrderedId(42)}`)).toBe(42);
  expect(idTimestampMs(`${newTimeOrderedId(1)}:${newTimeOrderedId(2)}`)).toBe(
    2,
  );
});

test("an ID with no UUIDv7 has no timestamp", () => {
  expect(idTimestampMs(crypto.randomUUID())).toBeUndefined();
  expect(idTimestampMs("opening")).toBeUndefined();
  expect(idTimestampMs("")).toBeUndefined();
});
