// Both generations of launchers feed the same broker and runtime clients.
import { expect, test } from "bun:test";
import {
  imageAccessFrom,
  isPicProfile,
  modelAccessFrom,
  picAccessFrom,
  runtimeAccessFrom,
  speechAccessFrom,
  systemOneAccessFrom,
} from "../src/index.ts";

const pic = {
  PIC_URL: "https://runtime.test/",
  PIC_TOKENS_URL: "https://broker.test/v1",
  PIC_AUTH_TOKEN: "private-pic-token",
};
const legacy = {
  RT_URL: pic.PIC_URL,
  TOKENS_URL: pic.PIC_TOKENS_URL,
  AGRT_AUTH_TOKEN: pic.PIC_AUTH_TOKEN,
};

test("PIC, legacy and paired launch settings produce identical access", () => {
  for (const env of [pic, legacy, { ...pic, ...legacy }]) {
    expect(runtimeAccessFrom(env)).toEqual({
      mcpUrl: "https://runtime.test/mcp",
      bearer: pic.PIC_AUTH_TOKEN,
    });
    expect(modelAccessFrom(env, "default")?.completionsUrl).toBe(
      "https://broker.test/v1/chat/completions",
    );
    for (const access of [
      imageAccessFrom,
      speechAccessFrom,
      systemOneAccessFrom,
    ]) {
      expect(access(env)).toEqual(access(legacy));
      expect(access(env)?.bearer).toBe(pic.PIC_AUTH_TOKEN);
    }
  }
});

test("a PIC broker without MCP grants no runtime access", () => {
  expect(runtimeAccessFrom({ ...pic, PIC_URL: undefined })).toBeUndefined();
});

test("conflicting aliases fail without including either value", () => {
  for (const key of Object.keys(legacy)) {
    expect(() =>
      picAccessFrom({ ...pic, ...legacy, [key]: "private-conflict" }),
    ).toThrow(/^Conflicting PIC_\w+ and \w+ settings$/);
  }
});

test("PIC recognizes both profile identifiers and leaves others alone", () => {
  expect(isPicProfile("pic/v1")).toBe(true);
  expect(isPicProfile("agrt/v1")).toBe(true);
  expect(isPicProfile("other/v1")).toBe(false);
});
