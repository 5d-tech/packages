// The agent-name rule, which every write boundary shares. These cases are the
// contract: a name that passes here must be packable as `<name>.axe`, storable
// as a namespace key, and addressable in a `@owner/name` ref.

import { describe, expect, test } from "bun:test";
import {
  AGENT_NAME_MAX_LENGTH,
  invalidAgentNameReason,
  isValidAgentName,
} from "./agentName";
import { AGENT_REF_NAME_PATTERN } from "./agentRef";

describe("isValidAgentName", () => {
  test("accepts the shapes real agents use", () => {
    for (const name of [
      "angie",
      "hallucination-chess",
      "remote-c99f19297bc8d59c7e50097babfd4d1b73598aa01e651dc08d2a28619b48e001",
      "agent_2",
      "v1.2-beta",
      "A",
    ]) {
      expect(isValidAgentName(name)).toBe(true);
    }
  });

  test("rejects what a filename, a URL, or a key cannot carry", () => {
    // Spaces were accepted by the old web rule; such a name could be created
    // and then never packed, because staging requires <name>.axe.
    expect(invalidAgentNameReason("My Agent")).toContain("no spaces");
    expect(invalidAgentNameReason("a/b")).toContain("letters, digits");
    expect(invalidAgentNameReason("a\\b")).toContain("letters, digits");
    expect(invalidAgentNameReason("agent@1")).toContain("letters, digits");
    expect(invalidAgentNameReason("\u00dcber")).toContain("letters, digits");
    expect(invalidAgentNameReason("emoji-\u{1f389}")).toContain(
      "letters, digits",
    );
    // A control character: legal in the old web rule only by accident.
    expect(invalidAgentNameReason("bel\u0007")).toContain("letters, digits");
  });

  test("rejects the path names the charset would otherwise admit", () => {
    // '.' and '..' pass /^[A-Za-z0-9._-]+$/ but name directories, and a
    // leading dot hides the staged bundle from an ordinary `ls`.
    expect(invalidAgentNameReason(".")).toContain("'.' or '..'");
    expect(invalidAgentNameReason("..")).toContain("'.' or '..'");
    expect(invalidAgentNameReason(".hidden")).toContain("start with '.'");
    expect(isValidAgentName("a.b")).toBe(true);
  });

  test("rejects empty and untrimmed names rather than repairing them", () => {
    // A trimmed name is a different name than the caller sent; reporting beats
    // silently storing something they did not type.
    expect(invalidAgentNameReason("")).toContain("empty");
    expect(invalidAgentNameReason(" angie")).toContain("whitespace");
    expect(invalidAgentNameReason("angie ")).toContain("whitespace");
    expect(invalidAgentNameReason("\tangie")).toContain("whitespace");
  });

  test("bounds the length", () => {
    expect(isValidAgentName("a".repeat(AGENT_NAME_MAX_LENGTH))).toBe(true);
    expect(
      invalidAgentNameReason("a".repeat(AGENT_NAME_MAX_LENGTH + 1)),
    ).toContain("at most");
  });

  test("every accepted name is ref-addressable", () => {
    // The write rule must never admit a name the read grammar rejects, or a
    // stored agent becomes unreachable by ref.
    for (const name of ["angie", "a.b", "a-b", "a_b", "A1", "x".repeat(100)]) {
      expect(isValidAgentName(name)).toBe(true);
      expect(AGENT_REF_NAME_PATTERN.test(name)).toBe(true);
    }
  });
});
