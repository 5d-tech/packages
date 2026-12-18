// Grammar tests for remote references accepted by `aex run`.
//
// Parsing is deliberately strict and local so malformed handles, names, IDs,
// and opaque version pins never reach the backend as raw strings.

import { expect, test } from "bun:test";
import { parseRemoteRef } from "../src/cli/remoteRef";

const AGENT_ID = "018f9f4c-1b2c-7d3e-8f4a-123456789abc";

test("parses handle refs with normalized owners and optional versions", () => {
  expect(parseRemoteRef("@Erik/wiz")).toEqual({
    kind: "handle",
    owner: "erik",
    name: "wiz",
    version: undefined,
    display: "@Erik/wiz",
  });
  expect(parseRemoteRef("@erik/wiz@1.2.3+cpu")).toEqual({
    kind: "handle",
    owner: "erik",
    name: "wiz",
    version: "1.2.3+cpu",
    display: "@erik/wiz@1.2.3+cpu",
  });
});

test("parses stable agent id refs with optional versions", () => {
  expect(parseRemoteRef(`agency://agents/${AGENT_ID}`)).toEqual({
    kind: "agent-id",
    agentId: AGENT_ID,
    version: undefined,
    display: `agency://agents/${AGENT_ID}`,
  });
  expect(parseRemoteRef(`agency://agents/${AGENT_ID}@release_1`)).toEqual({
    kind: "agent-id",
    agentId: AGENT_ID,
    version: "release_1",
    display: `agency://agents/${AGENT_ID}@release_1`,
  });
});

test("uses the last at-sign as the version delimiter", () => {
  expect(() => parseRemoteRef("@erik/has@an@at")).toThrow(
    /invalid agent name "has@an"/,
  );
});

test("leaves local paths alone, including the documented at-sign escape", () => {
  expect(parseRemoteRef("bundle.axe")).toBeNull();
  expect(parseRemoteRef("./@weird.axe")).toBeNull();
  expect(parseRemoteRef("/tmp/@weird.axe")).toBeNull();
});

test("rejects malformed remote-looking refs locally", () => {
  expect(() => parseRemoteRef("@ab/wiz")).toThrow(/at least 3 characters/);
  expect(() => parseRemoteRef("@admin/wiz")).toThrow(/reserved/);
  expect(() => parseRemoteRef("@erik/bad/name")).toThrow(/cannot contain "\/"/);
  expect(() => parseRemoteRef("@erik/wiz@bad version")).toThrow(/versions use/);
  expect(() => parseRemoteRef("@erik/wiz@")).toThrow(/versions use/);
  expect(() => parseRemoteRef("agency://other/id")).toThrow(
    /expected agency:\/\/agents/,
  );
  expect(() => parseRemoteRef("agency://agents/not-a-uuid")).toThrow(/UUID/);
  expect(() => parseRemoteRef(`agency://agents/${AGENT_ID}?x=1`)).toThrow(
    /expected agency:\/\/agents/,
  );
});
