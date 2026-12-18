// Exercise the shared resource projection and the actual local MCP dispatch.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { infoResource, infoResources } from "@axe-protocol/core/pic-info";
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import vectors from "../../../vendor/protocols/axe/specs/pic-info-vectors.json";
import { createRuntime } from "../src/runtime";
import { ephemeralRuntimeStore, fileRuntimeStore } from "../src/state";
import { identity, rtRequest } from "./adapter-support";

const profile = vectors.legacy;
test("a local user UUID survives a restart and is scoped to the person and agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "pic-id-"));
  async function read(
    ownerId: string,
    agentId: string,
    conversationId: string,
    uri: string,
  ) {
    const runtime = createRuntime({
      runtimeVersion: "2026-12-11",
      store: fileRuntimeStore(root),
    });
    const run = await runtime.control.launch({
      ownerId,
      agentId,
      conversationId,
      grants: [],
    });
    const reply = await (
      await runtime.fetch(rtRequest(run.token, "resources/read", { uri }))
    ).json();
    return JSON.parse(reply.result.contents[0].text).session.userId;
  }
  try {
    const first = await read("person", "agent", "one", "pic://info");
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    );
    expect(await read("person", "agent", "two", "pic://info/v3")).toBe(first);
    expect(await read("person", "other", "one", "pic://info/v3")).not.toBe(
      first,
    );
    expect(await read("other", "agent", "one", "pic://info/v3")).not.toBe(
      first,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const validator = addFormats(new Ajv({ strictRequired: false }));

/** Compare serialized data, excluding optional fields omitted by JSON. */
async function project(uri: string) {
  return JSON.parse(
    JSON.stringify(
      await infoResource(uri, () => profile, { userId: () => vectors.userId }),
    ),
  );
}

test("v3 projection and schema agree with the cross-SDK examples", async () => {
  const schema = await infoResource("pic://info/v3/schema", () => {
    throw new Error("static resource read the session");
  });
  const validate = validator.compile(schema);
  expect(await project("rt://info")).toEqual(profile);
  expect(await project("pic://info/v3")).toEqual(vectors.v3);
  expect(await project("pic://info?include=schema")).toEqual({
    ...vectors.v3,
    schema,
  });
  expect(validate(vectors.v3)).toBe(true);
  for (const patch of vectors.invalidPatches)
    expect(validate({ ...vectors.v3, ...patch })).toBe(false);
  const quotas = {
    fileBytes: 1,
    stateBytes: 2,
    stateFiles: 3,
    depth: 4,
    sessionFileBytes: 5,
    sessionFilesBytes: 6,
  };
  const files = {
    state: { scope: "chat", revision: null },
    quotas: { ...quotas, artifactFileBytes: 5, artifactBytes: 6 },
  };
  const hosted = await infoResource("pic://info", () => ({
    ...profile,
    config: { ...profile.config, files },
  }));
  expect(hosted).toMatchObject({
    storage: { enabled: true, schemaVersion: 3, quotas },
  });
  expect(JSON.stringify(hosted)).not.toContain("artifactBytes");
  expect(validate(hosted)).toBe(true);
});

test("all advertised views are private, echo the full URI and agree on latest", async () => {
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
  });
  const run = await runtime.control.launch({ ...identity, grants: [] });
  const listing = await (
    await runtime.fetch(rtRequest(run.token, "resources/list"))
  ).json();
  const docs = new Map();
  for (const uri of infoResources.keys()) {
    expect(listing.result.resources).toContainEqual(
      expect.objectContaining({ uri }),
    );
    const response = await runtime.fetch(
      rtRequest(run.token, "resources/read", { uri }),
    );
    const { result } = await response.json();
    expect(result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
    expect(result.contents[0].uri).toBe(uri);
    docs.set(uri, JSON.parse(result.contents[0].text));
  }
  expect(docs.get("rt://info").version).toBe(2);
  expect(docs.get("pic://info").schemaVersion).toBe(3);
  const latest = docs.get("pic://info/versions").latest;
  expect(latest).toBe("pic://info/v3");
  expect(docs.get(latest)).toEqual(docs.get("pic://info"));
  expect(docs.get(`${latest}/schema`)).toEqual(docs.get("pic://info/schema"));
  expect(docs.get("pic://info?include=schema")).toEqual({
    ...docs.get(latest),
    schema: docs.get(`${latest}/schema`),
  });
});
