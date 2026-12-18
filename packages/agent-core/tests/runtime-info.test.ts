// Unit tests for reading `rt://info`: the request on the wire, how aliases
// and their limits are read, and what a malformed document does. No
// network: the fetcher is a function.

import { expect, test } from "bun:test";
import {
  type JsonObject,
  type JsonValue,
  parseJsonObjectText,
} from "@portal-protocol/core/v1";
import vectors from "../../../vendor/protocols/axe/specs/pic-info-vectors.json";
import { isRecord } from "../src/json.ts";
import {
  readPicInfo,
  readRuntimeInfo,
  runtimeInfoFrom,
} from "../src/runtime-info.ts";

const signal = new AbortController().signal;
const ACCESS = { mcpUrl: "http://rt.test/api/v1/rt/mcp", bearer: "tok-1" };

/** One request as the fake runtime saw it. */
interface Seen {
  headers: Record<string, string>;
  body: JsonObject;
}

/** A fetcher that serves `document` as the `rt://info` text. */
function serving(document: string, seen: Seen[] = []) {
  return async (_url: string, init: RequestInit) => {
    const parsed: JsonValue = JSON.parse(String(init.body));
    const body = isRecord(parsed) ? parsed : {};
    seen.push({
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body,
    });
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: {
        contents: [
          { uri: "rt://info", mimeType: "application/json", text: document },
        ],
      },
    });
  };
}

/** Echo the id even for errors from earlier providers. */
function reply(init: RequestInit, body: JsonObject) {
  return Response.json({
    jsonrpc: "2.0",
    id: parseJsonObjectText(String(init.body))?.id,
    ...body,
  });
}

test("pinned PIC facts and actions, with no discovery or legacy read", async () => {
  const names: string[] = [];
  const info = await readPicInfo(ACCESS, signal, async (_, init) => {
    const uri = new Headers(init.headers).get("mcp-name");
    names.push(uri ?? "");
    return reply(init, {
      result: { contents: [{ uri, text: JSON.stringify(vectors.v3) }] },
    });
  });
  expect(names).toEqual(["pic://info/v3"]);
  expect(info.models.default?.reasoning).toEqual({ effort: "low" });
  expect(info.network).toEqual({ internet: false });
  expect(info.actions).toEqual(vectors.v3.requestable);
  expect(info.userId).toBe(vectors.userId);
  expect(info.requestable).toContain("userSummary:read");
  expect(info.document).toEqual(vectors.v3);
});

test("only a missing pinned resource permits a legacy read", async () => {
  const failures: JsonObject[] = [
    { error: { code: -32002 } },
    { error: { code: -32600 } },
    { result: { resultType: "input_required" } },
    {
      result: {
        contents: [
          {
            uri: "pic://info/v3",
            text: JSON.stringify({ ...vectors.v3, schemaVersion: 4 }),
          },
        ],
      },
    },
  ];
  for (const failure of failures) {
    const seen: Seen[] = [];
    const read = readPicInfo(ACCESS, signal, async (url, init) => {
      if (new Headers(init.headers).get("mcp-name") === "pic://info/v3")
        return reply(init, failure);
      return serving(JSON.stringify(vectors.legacy), seen)(url, init);
    });
    if (isRecord(failure.error) && failure.error.code === -32002) {
      expect((await read).version).toBe(2);
      expect(seen[0]?.headers["mcp-name"]).toBe("rt://info");
    } else {
      await expect(read).rejects.toThrow();
      expect(seen).toHaveLength(0);
    }
  }
});

test("old local providers must advertise v2 alone before InvalidParams can fall back", async () => {
  for (const pinned of [true, false]) {
    const seen: Seen[] = [];
    const result = readPicInfo(ACCESS, signal, async (url, init) => {
      const headers = new Headers(init.headers);
      if (headers.get("mcp-method") === "resources/list") {
        const resources = [{ uri: "rt://info" }];
        if (pinned) resources.push({ uri: "pic://info/v3" });
        return reply(init, { result: { resources } });
      }
      if (headers.get("mcp-name") === "pic://info/v3")
        return reply(init, { error: { code: -32602 } });
      return serving(JSON.stringify(vectors.legacy), seen)(url, init);
    });
    if (pinned) {
      await expect(result).rejects.toThrow();
      expect(seen).toHaveLength(0);
    } else expect((await result).version).toBe(2);
  }
});

const DOCUMENT = {
  version: 2,
  runtimeVersion: "2026-12-11",
  run: { runtimeSessionId: "rs-1" },
  config: {
    model: {
      type: "llm",
      available: true,
      id: "acme/model-1",
      capabilities: ["tool_use"],
      contextWindow: 200_000,
      maxTokens: 8_000,
    },
    models: {
      default: {
        type: "llm",
        available: true,
        id: "acme/model-1",
        capabilities: ["tool_use", "vision"],
        contextWindow: 200_000,
        maxTokens: 8_000,
      },
      fast: { type: "llm", available: false, capabilities: [] },
      triage: { type: "systemone", available: true, id: "typesafe/jev" },
    },
  },
  grants: { web: { search: false, fetch: true } },
  requestable: ["web:search", "memory:shared"],
  network: { internet: false, source: "manifest", fetch: "web_fetch" },
};

test("reads rt://info with one resources/read carrying the envelope", async () => {
  const seen: Seen[] = [];
  const info = await readRuntimeInfo(
    ACCESS,
    signal,
    serving(JSON.stringify(DOCUMENT), seen),
  );

  expect(seen).toHaveLength(1);
  expect(seen[0]?.headers["mcp-method"]).toBe("resources/read");
  expect(seen[0]?.headers["mcp-name"]).toBe("rt://info");
  expect(seen[0]?.headers.authorization).toBe("Bearer tok-1");
  const params = isRecord(seen[0]?.body.params) ? seen[0]?.body.params : {};
  expect(params?.uri).toBe("rt://info");
  expect(isRecord(params?._meta)).toBe(true);

  expect(info.version).toBe(2);
  expect(info.runtimeVersion).toBe("2026-12-11");
  expect(info.requestable).toEqual(["web:search", "memory:shared"]);
  expect(info.web).toEqual({ search: false, fetch: true });
  expect(info.models.default).toEqual({
    type: "llm",
    available: true,
    id: "acme/model-1",
    description: undefined,
    capabilities: ["tool_use", "vision"],
    contextWindow: 200_000,
    maxTokens: 8_000,
    temperature: undefined,
    reasoning: undefined,
    requestSchemas: {},
    languages: undefined,
    voices: undefined,
  });
  expect(info.models.fast?.available).toBe(false);
  expect(info.models.fast?.id).toBeUndefined();
  expect(info.models.triage?.type).toBe("systemone");
  expect(info.network).toEqual({
    internet: false,
    source: "manifest",
    fetch: "web_fetch",
  });
});

test("an image alias is read with its capabilities and its request schemas", () => {
  const generations = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    required: ["model", "prompt"],
    additionalProperties: false,
    properties: { model: { const: "art" }, prompt: { type: "string" } },
  };
  const info = runtimeInfoFrom({
    version: 2,
    config: {
      models: {
        default: { type: "llm", available: true, id: "acme/model-1" },
        art: {
          type: "image",
          available: true,
          id: "acme/image-1",
          description: "Illustrations.",
          capabilities: ["edit"],
          // An entry that is not an object is dropped; the others are kept
          // as they are, for whichever routes the host names.
          requestSchemas: {
            "images/generations": generations,
            "images/edits": "not a schema",
          },
        },
        sketch: { type: "image", available: false, capabilities: [] },
        clip: { type: "video", available: true, id: "acme/video-1" },
      },
    },
  });

  expect(info.models.art).toEqual({
    type: "image",
    available: true,
    id: "acme/image-1",
    description: "Illustrations.",
    capabilities: ["edit"],
    contextWindow: undefined,
    maxTokens: undefined,
    temperature: undefined,
    reasoning: undefined,
    requestSchemas: { "images/generations": generations },
    languages: undefined,
    voices: undefined,
  });
  expect(info.models.sketch?.available).toBe(false);
  expect(info.models.sketch?.requestSchemas).toEqual({});
  // A type this client does not know is ignored (RuntimeMCP.md).
  expect(info.models.clip).toBeUndefined();
  expect(info.models.default?.requestSchemas).toEqual({});
});

test("grants.web reads as not granted when absent, and fetch is optional", () => {
  expect(runtimeInfoFrom({ version: 2 }).web).toEqual({
    search: false,
    fetch: false,
  });
  // A host from before web_fetch sends only search.
  expect(runtimeInfoFrom({ grants: { web: { search: true } } }).web).toEqual({
    search: true,
    fetch: false,
  });
  const malformed: JsonValue[] = [
    "web",
    { web: "on" },
    { web: { search: "yes", fetch: 1 } },
  ];
  for (const grants of malformed) {
    expect(runtimeInfoFrom({ grants }).web).toEqual({
      search: false,
      fetch: false,
    });
  }
});

test("the network section is optional, and fetch may be absent", () => {
  expect(runtimeInfoFrom({ version: 2 }).network).toBeUndefined();
  expect(
    runtimeInfoFrom({ network: { internet: true, source: "owner" } }).network,
  ).toEqual({ internet: true, source: "owner", fetch: undefined });
});

test("a malformed network section reads as absent", () => {
  const malformed: JsonValue[] = [
    "on",
    { internet: "yes", source: "manifest" },
    { internet: true },
    { internet: true, source: "admin" },
  ];
  for (const network of malformed) {
    expect(runtimeInfoFrom({ network }).network).toBeUndefined();
  }
});

test("the default alias takes its sampling, and config.model's reasoning", () => {
  const info = runtimeInfoFrom({
    config: {
      model: {
        type: "llm",
        id: "acme/model-1",
        capabilities: [],
        reasoning: { effort: "low" },
      },
      models: {
        default: {
          type: "llm",
          id: "acme/model-1",
          capabilities: [],
          temperature: 0.3,
        },
      },
    },
  });
  expect(info.models.default?.temperature).toBe(0.3);
  expect(info.models.default?.reasoning).toEqual({ effort: "low" });
});

test("config.model stands in for a default alias the models map lacks", () => {
  const info = runtimeInfoFrom({
    config: { model: { type: "llm", id: "acme/model-1", contextWindow: 64 } },
  });
  expect(info.models.default?.id).toBe("acme/model-1");
  expect(info.models.default?.contextWindow).toBe(64);
});

test("a missing window stays unknown instead of a guess", () => {
  const info = runtimeInfoFrom({
    config: { models: { default: { type: "llm", id: "acme/model-1" } } },
  });
  expect(info.models.default?.contextWindow).toBeUndefined();
});

test("entries of an unknown type and fields of the wrong type are left out", () => {
  const info = runtimeInfoFrom({
    version: "two",
    config: {
      models: {
        default: {
          type: "llm",
          contextWindow: "big",
          capabilities: [1, "vision"],
        },
        odd: { type: "hologram" },
        broken: "not an object",
      },
    },
    requestable: "web:search",
  });
  expect(info.version).toBeUndefined();
  expect(Object.keys(info.models)).toEqual(["default"]);
  expect(info.models.default?.contextWindow).toBeUndefined();
  expect(info.models.default?.capabilities).toEqual(["vision"]);
  expect(info.requestable).toEqual([]);
});

test("a document that is not a JSON object rejects", async () => {
  await expect(
    readRuntimeInfo(ACCESS, signal, serving("not json")),
  ).rejects.toThrow("rt://info is not a JSON object");
});

test("a speech alias is read with its languages, its voices and its request schema", () => {
  const speech = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    required: ["model", "input"],
    additionalProperties: false,
    properties: {
      model: { const: "narrator" },
      input: { type: "string", minLength: 1, maxLength: 2000 },
      voice: { enum: ["george", "aria"], default: "george" },
    },
  };
  const info = runtimeInfoFrom({
    version: 2,
    config: {
      models: {
        // An alias of another type that has the speech keys does not get
        // them.
        default: {
          type: "llm",
          available: true,
          id: "acme/model-1",
          languages: ["en"],
          voices: [{ id: "george" }],
        },
        narrator: {
          type: "speech",
          available: true,
          id: "acme/speech-1",
          capabilities: ["timestamps"],
          languages: ["en", "pt-BR", 7],
          // An entry with no id is dropped; a name or languages that are not
          // text are left out of their entry.
          voices: [
            { id: "george", name: "George", languages: ["en-GB"] },
            { id: "aria", name: 3 },
            { name: "No id" },
            "not a voice",
          ],
          requestSchemas: { "audio/speech": speech },
        },
        plain: { type: "speech", available: true, id: "acme/speech-2" },
      },
    },
  });

  expect(info.models.narrator).toEqual({
    type: "speech",
    available: true,
    id: "acme/speech-1",
    description: undefined,
    capabilities: ["timestamps"],
    contextWindow: undefined,
    maxTokens: undefined,
    temperature: undefined,
    reasoning: undefined,
    requestSchemas: { "audio/speech": speech },
    languages: ["en", "pt-BR"],
    voices: [
      { id: "george", name: "George", languages: ["en-GB"] },
      { id: "aria", name: undefined, languages: undefined },
    ],
  });
  // A host that knows no languages and lists no voices sends neither.
  expect(info.models.plain?.languages).toBeUndefined();
  expect(info.models.plain?.voices).toBeUndefined();
  // The speech facts belong to speech aliases only.
  expect(info.models.default?.voices).toBeUndefined();
  expect(info.models.default?.languages).toBeUndefined();
});
