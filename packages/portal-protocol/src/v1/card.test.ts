// Tests of the agent card (Portal.md, "Agent card"): the reader against the
// shared vectors in portal/specs/card-vectors.json, the server's writer (both
// shapes, which agree), the intermediary rules, the card's ETag, and the icon
// route.
import { afterEach, expect, test } from "bun:test";
import vectors from "../../../../vendor/protocols/portal/specs/card-vectors.json";
import {
  ICON_MAX_BYTES,
  intermediaryCard,
  legacyCardFields,
  parseAgentCard,
  withLegacyCardFields,
} from "./card.ts";
import { MemoryFileStore } from "./file-store.ts";
import {
  type AgentServer,
  type AgentServerOptions,
  createAgentServer,
  ifNoneMatchHits,
} from "./server.ts";
import type {
  AgentCard,
  CardEndpoint,
  JsonObject,
  JsonValue,
} from "./types.ts";
import { isJsonObject, parseJsonText } from "./wire.ts";

interface Vector {
  name: string;
  kind: string;
  value: unknown;
  valid: boolean;
  read?: unknown;
}

/** JSON text read through the wire JSON parser. */
function reread(text: string | undefined): JsonValue {
  return parseJsonText(text ?? "null") ?? null;
}

/** The JSON value at `path` in `value`, or undefined. */
function at(value: JsonValue, path: readonly string[]): JsonValue | undefined {
  let here: JsonValue | undefined = value;
  for (const key of path) {
    if (!isJsonObject(here)) return undefined;
    here = here[key];
  }
  return here;
}

for (const entry of vectors) {
  const vector: Vector = entry;
  test(`card vector: ${vector.name}`, () => {
    const card = parseAgentCard(reread(JSON.stringify(vector.value)));
    expect(card !== undefined).toBe(vector.valid);
    if (vector.valid)
      expect(reread(JSON.stringify(card))).toEqual(
        reread(JSON.stringify(vector.read)),
      );
  });
}

const PRM = "https://agent.test/.well-known/oauth-protected-resource/portal.v1";

/** A server with every card option set. */
function fullServer(extra: Partial<AgentServerOptions> = {}) {
  return createAgentServer({
    name: "coder",
    displayName: "Coder",
    description: "Pairs on code.",
    version: "1.4.0",
    features: ["scene.v1", "blocks"],
    capabilities: ["steering", "blocks"],
    requires: {
      profile: "agrt/v1",
      connectors: [
        { key: "linear", url: "https://l.test/mcp", required: true },
      ],
      grants: ["memory:owned"],
    },
    identifier: "urn:air:agent.test:coder",
    publisher: { name: "Test", url: "https://agent.test" },
    links: {
      repo: "https://src.test/coder",
      documentation: "https://doc.test",
    },
    bundle: {
      url: "https://agent.test/bundle",
      sha256: "a".repeat(64),
      version: "9",
    },
    otherInterfaces: [{ protocol: "a2a", url: "https://agent.test/a2a" }],
    auth: { required: false, resourceMetadata: PRM },
    bearerToken: "secret",
    files: {
      store: new MemoryFileStore(),
      maxFileBytes: 10,
      maxTotalBytes: 20,
    },
    runTurn: async () => undefined,
    ...extra,
  });
}

test("the server writes the blocks", () => {
  const card = fullServer().card(false, "https://agent.test/portal.v1");
  expect(card.agent).toEqual({
    name: "coder",
    displayName: "Coder",
    description: "Pairs on code.",
    version: "1.4.0",
    // The retired hint `steering` is left out; `blocks` is listed once.
    features: ["scene.v1", "blocks"],
    requires: {
      profile: "agrt/v1",
      connectors: [
        { key: "linear", url: "https://l.test/mcp", required: true },
      ],
      grants: ["memory:owned"],
    },
  });
  expect(card.endpoint).toEqual({
    identifier: "urn:air:agent.test:coder",
    publisher: { name: "Test", url: "https://agent.test" },
    sessions: { hydration: "events", timeOrderedIds: true, cutSeeds: true },
    files: { maxFileBytes: 10 },
    auth: {
      required: true,
      methods: [{ type: "oauth", resourceMetadata: PRM }, { type: "bearer" }],
    },
  });
  expect(card.links).toEqual({
    repo: "https://src.test/coder",
    documentation: "https://doc.test",
    bundle: { url: "https://agent.test/bundle", sha256: "a".repeat(64) },
    otherInterfaces: [{ protocol: "a2a", url: "https://agent.test/a2a" }],
  });
});

test("the server also writes the flat members, and they agree with the blocks", () => {
  const card = fullServer().card();
  expect(card).toMatchObject({
    name: "coder",
    description: "Pairs on code.",
    capabilities: ["scene.v1", "blocks"],
    hydration: "events",
    timeOrderedIds: true,
    cutSeeds: true,
    files: { maxFileBytes: 10, maxTotalBytes: 20 },
    auth: { required: true, resourceMetadata: PRM },
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    otherInterfaces: [{ protocol: "a2a", url: "https://agent.test/a2a" }],
    bundle: {
      url: "https://agent.test/bundle",
      sha256: "a".repeat(64),
      version: "1.4.0",
    },
  });
  // What an older reader sees, read through the flat fallback, is the
  // block card without the facts that only the blocks can hold.
  const flatOnly = reread(
    JSON.stringify({
      protocol: card.protocol,
      ...legacyCardFields(card, { maxTotalBytes: 20 }),
    }),
  );
  const fromFlat = parseAgentCard(flatOnly);
  const fromBlocks = parseAgentCard(reread(JSON.stringify(card)));
  expect(fromFlat?.agent.name).toBe(fromBlocks?.agent.name);
  expect(fromFlat?.agent.features).toEqual(fromBlocks?.agent.features);
  expect(fromFlat?.endpoint.sessions).toEqual(fromBlocks?.endpoint.sessions);
  expect(fromFlat?.endpoint.files).toEqual(fromBlocks?.endpoint.files);
  expect(fromFlat?.endpoint.auth?.methods[0]).toEqual(
    fromBlocks?.endpoint.auth?.methods[0],
  );
  expect(fromFlat?.links?.bundle).toEqual(fromBlocks?.links?.bundle);
});

test("a minimal server writes a card that both readers accept", () => {
  const card = createAgentServer({
    name: "a",
    runTurn: async () => undefined,
  }).card();
  expect(card).toEqual({
    protocol: "portal.v1",
    agent: { name: "a" },
    endpoint: {
      sessions: { hydration: "events", timeOrderedIds: true, cutSeeds: true },
    },
    name: "a",
    hydration: "events",
    timeOrderedIds: true,
    cutSeeds: true,
  });
  expect(parseAgentCard(reread(JSON.stringify(card)))).toEqual({
    protocol: "portal.v1",
    agent: { name: "a" },
    endpoint: {
      sessions: { hydration: "events", timeOrderedIds: true, cutSeeds: true },
    },
  });
});

test("bearer only: the card lists a bearer method and no flat auth", () => {
  const card = createAgentServer({
    name: "a",
    bearerToken: "t",
    runTurn: async () => undefined,
  }).card();
  expect(card.endpoint.auth).toEqual({
    required: true,
    methods: [{ type: "bearer" }],
  });
  expect(card.auth).toBeUndefined();
  expect(card.securitySchemes).toEqual({
    bearer: { type: "http", scheme: "bearer" },
  });
});

// ---------------------------------------------------------------------------
// The intermediary
// ---------------------------------------------------------------------------

/** An engine card with every member set, unknown ones included. */
const ENGINE_CARD = {
  protocol: "portal.v1",
  agent: {
    name: "croaker",
    displayName: "Croaker",
    description: "A frog.",
    version: "0.4.1",
    features: ["scene.v1", "blocks"],
    // `extension` and `future` are members this SDK does not know: one
    // nested in a block that it reads, one at the top of the block.
    requires: {
      profile: "agrt/v1",
      grants: ["memory:owned"],
      extension: { mode: "strict" },
    },
    future: { kept: true },
  },
  endpoint: {
    identifier: "urn:engine",
    publisher: { name: "engine", url: "http://10.0.0.5" },
    sessions: { hydration: "events", timeOrderedIds: true, cutSeeds: true },
    files: { maxFileBytes: 1 },
    auth: { required: true, methods: [{ type: "bearer" }] },
  },
  links: {
    repo: "https://src.test/croaker",
    documentation: "https://doc.test/croaker",
    icon: "http://10.0.0.5:8080/portal.v1/icon",
    bundle: { url: "http://10.0.0.5/bundle" },
    otherInterfaces: [{ protocol: "a2a", url: "http://10.0.0.5/a2a" }],
  },
  name: "croaker",
  hydration: "events",
  cutSeeds: true,
  securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
} satisfies JsonObject;

/** The intermediary's own facts. */
const OWN_ENDPOINT: CardEndpoint = {
  identifier: "urn:air:host.test:croaker",
  sessions: { hydration: "none" },
};

const intermediary = intermediaryCard(reread(JSON.stringify(ENGINE_CARD)), {
  endpoint: OWN_ENDPOINT,
  links: { icon: "https://host.test/croaker/portal.v1/icon" },
});

/** The paths that the intermediary copies from the engine's card. */
const COPIED: string[][] = [
  ["agent", "name"],
  ["agent", "displayName"],
  ["agent", "description"],
  ["agent", "version"],
  ["agent", "features"],
  ["agent", "requires"],
  ["agent", "requires", "extension"],
  ["agent", "future"],
  ["agent"],
  ["links", "repo"],
  ["links", "documentation"],
];

for (const path of COPIED) {
  test(`intermediary: copies ${path.join(".")} unchanged`, () => {
    const copied = at(reread(JSON.stringify(intermediary)), path);
    expect(copied).toBeDefined();
    expect(copied).toEqual(at(reread(JSON.stringify(ENGINE_CARD)), path));
  });
}

const NOT_COPIED: [string, (card: AgentCard | undefined) => boolean][] = [
  ["endpoint.identifier", (c) => c?.endpoint.identifier === "urn:engine"],
  ["endpoint.publisher", (c) => c?.endpoint.publisher !== undefined],
  [
    "endpoint.sessions.timeOrderedIds",
    (c) => c?.endpoint.sessions.timeOrderedIds !== undefined,
  ],
  [
    "endpoint.sessions.cutSeeds",
    (c) => c?.endpoint.sessions.cutSeeds !== undefined,
  ],
  [
    "endpoint.sessions.hydration",
    (c) => c?.endpoint.sessions.hydration !== "none",
  ],
  ["endpoint.files", (c) => c?.endpoint.files !== undefined],
  ["endpoint.auth", (c) => c?.endpoint.auth !== undefined],
  [
    "links.icon",
    (c) => c?.links?.icon !== "https://host.test/croaker/portal.v1/icon",
  ],
  ["links.bundle", (c) => c?.links?.bundle !== undefined],
  ["links.otherInterfaces", (c) => c?.links?.otherInterfaces !== undefined],
  [
    "a flat member",
    (c) =>
      Object.keys(c ?? {}).some(
        (key) => !["protocol", "agent", "endpoint", "links"].includes(key),
      ),
  ],
  ["an engine URL anywhere", (c) => JSON.stringify(c).includes("10.0.0.5")],
];

for (const [name, leaked] of NOT_COPIED) {
  test(`intermediary: does not let through the engine's ${name}`, () => {
    expect(intermediary).toBeDefined();
    expect(leaked(intermediary)).toBe(false);
  });
}

test("intermediary: the endpoint is exactly the intermediary's", () => {
  expect(intermediary?.endpoint).toEqual(OWN_ENDPOINT);
  expect(intermediary?.endpoint).not.toBe(OWN_ENDPOINT);
});

test("intermediary: a flat engine card gives its agent block", () => {
  const card = intermediaryCard(
    reread(
      JSON.stringify({
        protocol: "portal.v1",
        name: "old",
        capabilities: ["scene.v1"],
        hydration: "events",
        auth: { required: true, resourceMetadata: PRM },
      }),
    ),
    { endpoint: OWN_ENDPOINT },
  );
  expect(card).toEqual({
    protocol: "portal.v1",
    agent: { name: "old", features: ["scene.v1"] },
    endpoint: OWN_ENDPOINT,
  });
});

test("intermediary: a requires that this SDK cannot read is copied unchanged", () => {
  const requires = { profile: "", grants: [1, 2] };
  const card = intermediaryCard(
    reread(
      JSON.stringify({
        protocol: "portal.v1",
        agent: { name: "a", requires },
        endpoint: { sessions: { hydration: "events" } },
      }),
    ),
    { endpoint: OWN_ENDPOINT },
  );
  expect(at(reread(JSON.stringify(card)), ["agent", "requires"])).toEqual(
    requires,
  );
});

test("intermediary: a malformed engine card gives no card", () => {
  expect(
    intermediaryCard(
      reread(JSON.stringify({ protocol: "portal.v1", agent: {} })),
      {
        endpoint: OWN_ENDPOINT,
      },
    ),
  ).toBeUndefined();
});

test("intermediary: the result gets flat members that agree with its blocks", () => {
  const card = intermediary && withLegacyCardFields(intermediary);
  expect(card?.name).toBe("croaker");
  expect(card?.hydration).toBe("none");
  expect(card?.cutSeeds).toBeUndefined();
  expect(card?.securitySchemes).toBeUndefined();
});

// ---------------------------------------------------------------------------
// Caching
// ---------------------------------------------------------------------------

/** The HTTP servers that a test started; each is stopped after it. */
const servers: ReturnType<typeof Bun.serve>[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** Serves `agent` over real HTTP on a free port, and returns its base URL. */
function serve(agent: AgentServer): string {
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  servers.push(server);
  return `http://localhost:${server.port}`;
}

test("the card has an ETag, and a matching If-None-Match gets 304", async () => {
  const url = `${serve(fullServer())}/portal.v1/`;
  const first = await fetch(url);
  const etag = first.headers.get("etag");
  expect(first.status).toBe(200);
  expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
  await first.body?.cancel();
  const again = await fetch(url, { headers: { "if-none-match": `W/${etag}` } });
  expect(again.status).toBe(304);
  expect(again.headers.get("etag")).toBe(etag);
  expect(await again.text()).toBe("");
  for (const header of ['"x"', '"old,*,tag"', '"x", *']) {
    const other = await fetch(url, { headers: { "if-none-match": header } });
    expect(other.status).toBe(200);
    expect(
      parseAgentCard(parseJsonText(await other.text()) ?? null),
    ).toBeDefined();
  }
  const star = await fetch(url, { headers: { "if-none-match": "*" } });
  expect(star.status).toBe(304);
  const changed = await fetch(
    `${serve(fullServer({ version: "1.4.1" }))}/portal.v1/`,
  );
  expect(changed.headers.get("etag")).not.toBe(etag);
  await changed.body?.cancel();
});

const TAG = `"${"a".repeat(64)}"`;

/** If-None-Match values, and whether each matches TAG. */
const IF_NONE_MATCH: [string | null, boolean][] = [
  [null, false],
  ["", false],
  ["*", true],
  [" * ", true],
  [TAG, true],
  [`W/${TAG}`, true],
  [`"x", ${TAG}`, true],
  [`"x",W/${TAG} , "y"`, true],
  ['"x"', false],
  ['"x", "y"', false],
  // A comma and a star inside a quoted tag are part of that one tag.
  ['"old,*,tag"', false],
  [`"old,${TAG.slice(1)}`, false],
  // A star is a wildcard only as the whole field value.
  ['"x", *', false],
  [`${TAG.slice(0, -1)}`, false],
  [`W/"${"a".repeat(63)}"`, false],
];

for (const [header, hits] of IF_NONE_MATCH) {
  test(`If-None-Match ${JSON.stringify(header)} ${hits ? "matches" : "does not match"}`, () => {
    expect(ifNoneMatchHits(header, TAG)).toBe(hits);
  });
}

// ---------------------------------------------------------------------------
// The icon route
// ---------------------------------------------------------------------------

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const WEBP = new TextEncoder().encode("RIFF\u0004\u0000\u0000\u0000WEBPVP8 ");
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);

/** Reads, over HTTP and without credentials, the icon route and the card's
 * icon link of a server with `icon`. The server requires a bearer token on
 * every other route but the card. */
async function iconOf(icon: Uint8Array | undefined) {
  const options: AgentServerOptions = {
    name: "a",
    bearerToken: "t",
    runTurn: async () => undefined,
  };
  if (icon !== undefined) options.icon = icon;
  const base = serve(createAgentServer(options));
  const response = await fetch(`${base}/portal.v1/icon`);
  const card = parseAgentCard(
    parseJsonText(await (await fetch(`${base}/portal.v1/`)).text()) ?? null,
  );
  const link = card?.links?.icon;
  return { response, link, base };
}

test("icon route: the other routes of the icon test server require the token", async () => {
  const { response, base } = await iconOf(PNG);
  await response.body?.cancel();
  const sessions = await fetch(`${base}/portal.v1/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(sessions.status).toBe(401);
  await sessions.body?.cancel();
});

for (const [name, bytes, type] of [
  ["PNG", PNG, "image/png"],
  ["JPEG", JPEG, "image/jpeg"],
  ["WebP", WEBP, "image/webp"],
] as const) {
  test(`icon route: a ${name} icon is served without credentials`, async () => {
    const { response, link, base } = await iconOf(bytes);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(type);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(link).toBe(`${base}/portal.v1/icon`);
  });
}

/** A PNG icon of exactly `size` bytes: the PNG signature, then zeros. */
function pngOfSize(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(PNG);
  return bytes;
}

test("icon route: the size limit is 5 MiB", () => {
  expect(ICON_MAX_BYTES).toBe(5 * 1024 * 1024);
});

test("icon route: an icon of exactly the size limit is served", async () => {
  const { response, link, base } = await iconOf(pngOfSize(ICON_MAX_BYTES));
  expect(response.status).toBe(200);
  expect((await response.arrayBuffer()).byteLength).toBe(ICON_MAX_BYTES);
  expect(link).toBe(`${base}/portal.v1/icon`);
});

for (const [name, bytes] of [
  ["an SVG icon", SVG],
  ["an empty icon", new Uint8Array()],
  ["an icon one byte over the size limit", pngOfSize(ICON_MAX_BYTES + 1)],
  ["no icon", undefined],
] as const) {
  test(`icon route: ${name} is 404, and the card has no icon link`, async () => {
    const { response, link } = await iconOf(bytes);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: "invalid-request" },
    });
    expect(link).toBeUndefined();
  });
}

test("intermediary: with no links of its own, no engine link but repo and documentation gets through", () => {
  const card = intermediaryCard(reread(JSON.stringify(ENGINE_CARD)), {
    endpoint: OWN_ENDPOINT,
  });
  expect(card?.links).toEqual({
    repo: "https://src.test/croaker",
    documentation: "https://doc.test/croaker",
  });
});

test("the flat card has no files without the quota: an older reader needs both numbers", () => {
  const card: AgentCard = {
    protocol: "portal.v1",
    agent: { name: "a" },
    endpoint: { sessions: { hydration: "none" }, files: { maxFileBytes: 5 } },
  };
  expect(legacyCardFields(card).files).toBeUndefined();
  expect(legacyCardFields(card, { maxTotalBytes: 9 }).files).toEqual({
    maxFileBytes: 5,
    maxTotalBytes: 9,
  });
});
