// Unit tests for the untrusted-JSON readers and the code-point cut.

import { expect, test } from "bun:test";
import { clip, isRecord, readNumber, readString } from "../src/json.ts";

test("each reader accepts only its own shape", () => {
  expect(isRecord({ a: 1 })).toBe(true);
  for (const other of [null, [], "x", 1, undefined])
    expect(isRecord(other)).toBe(false);
  expect(readString("x")).toBe("x");
  expect(readString(1)).toBeUndefined();
  expect(readNumber(2.5)).toBe(2.5);
  expect(readNumber(Number.NaN)).toBeUndefined();
  expect(readNumber("2")).toBeUndefined();
});

test("a cut never splits an emoji", () => {
  expect(clip(`${"a".repeat(3)}🐸🐸`, 4)).toBe("aaa🐸");
  expect(clip("short", 10)).toBe("short");
});
