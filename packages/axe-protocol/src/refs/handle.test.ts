// Unit tests for the shared handle charset, separator guard, and reserved
// list. These rules gate signup and (later) org-slug claims, so every accepted
// and rejected shape is pinned here.

import { describe, expect, test } from "bun:test";
import {
  HANDLE_MAX_LENGTH,
  HANDLE_MIN_LENGTH,
  invalidHandleReason,
  isValidHandle,
  normalizeHandle,
  RESERVED_HANDLES,
} from "./handle";

describe("isValidHandle", () => {
  test.each([
    "abc",
    "erik",
    "a1b",
    "erik_reppel",
    "a_b_c",
    "user123",
    "123",
    "a".repeat(HANDLE_MAX_LENGTH),
  ])("accepts %s", (handle) => {
    expect(isValidHandle(handle)).toBe(true);
  });

  test.each([
    ["", "empty"],
    ["ab", "below the minimum length"],
    ["a".repeat(HANDLE_MAX_LENGTH + 1), "above the maximum length"],
    ["Erik", "uppercase (validation expects the normalized form)"],
    ["erik.reppel", "dots"],
    ["erik-reppel", "hyphens (underscore is the only separator)"],
    ["a-b-c", "hyphens between segments"],
    ["_erik", "leading underscore"],
    ["erik_", "trailing underscore"],
    ["a__b", "consecutive underscores"],
    ["a_-b", "hyphen next to underscore"],
    ["er ik", "whitespace"],
    ["érik", "accented latin"],
    ["эрик", "cyrillic"],
    ["ｅｒｉｋ", "fullwidth lookalikes"],
    ["erik​s", "zero-width character"],
    ["erik@example.com", "email-shaped input"],
  ])("rejects %s (%s)", (handle) => {
    expect(isValidHandle(handle)).toBe(false);
  });

  test("rejects every reserved handle", () => {
    for (const reserved of RESERVED_HANDLES) {
      expect(isValidHandle(reserved)).toBe(false);
    }
  });
});

describe("invalidHandleReason", () => {
  test("returns null for a valid handle", () => {
    expect(invalidHandleReason("erik")).toBeNull();
  });

  test("mentions the minimum length for short handles", () => {
    expect(invalidHandleReason("ab")).toContain(`${HANDLE_MIN_LENGTH}`);
  });

  test("mentions the maximum length for long handles", () => {
    expect(invalidHandleReason("a".repeat(HANDLE_MAX_LENGTH + 1))).toContain(
      `${HANDLE_MAX_LENGTH}`,
    );
  });

  test("flags consecutive separators specifically", () => {
    expect(invalidHandleReason("a__b")).toContain("consecutive");
  });

  test("flags reserved words specifically", () => {
    expect(invalidHandleReason("admin")).toContain("reserved");
  });
});

describe("normalizeHandle", () => {
  test("lowercases mixed-case input", () => {
    expect(normalizeHandle("Erik")).toBe("erik");
  });

  test("normalized mixed-case input validates", () => {
    expect(isValidHandle(normalizeHandle("Erik"))).toBe(true);
  });
});
