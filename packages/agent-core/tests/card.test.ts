// Tests for the card facts that come from agent.json (`cardFromManifest`)
// and for the card and icon route that `createAxeAgent` serves from them,
// with an author's override on top.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ICON_MAX_BYTES,
  type JsonObject,
  type JsonValue,
  parseAgentCard,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { cardFromManifest, type ManifestCard } from "../src/card.ts";
import {
  type AxeAgentOptions,
  connectPiRuntime,
  createAxeAgent,
} from "../src/pi/index.ts";
import { scriptedModel } from "./scripted-model.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

/** A manifest with every key that the card reads. */
const MANIFEST = {
  name: "croaker",
  displayName: "Croaker",
  version: "0.4.1",
  manifestVersion: 1,
  about: { summary: "A frog." },
  repo: "https://src.test/croaker",
  documentation: "https://doc.test/croaker",
  visuals: { icon: "./icon.png" },
  entrypoint: "bun agent.js",
  runtime: {
    memory: ["read:own"],
    web: ["search", "fetch"],
    userSummary: ["read"],
    pay: ["spend"],
    schedule: ["resume"],
    mcp: {
      linear: {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        required: true,
      },
      calendar: { type: "http", url: "https://cal.test/mcp" },
      local: { type: "stdio", command: "node", args: ["server.js"] },
    },
  },
};

/** A bundle folder holding `files`, by relative path. */
function bundle(files: Record<string, string | Uint8Array>): string {
  const root = mkdtempSync(join(tmpdir(), "axe-card-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

/** The manifest as the kit reads it: JSON text through the wire parser. */
function cardOf(manifest: JsonValue, root?: string): ManifestCard {
  return cardFromManifest(manifest, root);
}

test("every card fact comes from the manifest", () => {
  const root = bundle({ "icon.png": PNG });
  expect(cardOf(MANIFEST, root)).toEqual({
    name: "croaker",
    displayName: "Croaker",
    description: "A frog.",
    version: "0.4.1",
    requires: {
      profile: "agrt/v1",
      connectors: [
        { key: "linear", url: "https://mcp.linear.app/mcp", required: true },
        { key: "calendar", url: "https://cal.test/mcp", required: false },
      ],
      grants: [
        "memory:owned",
        "web:search",
        "web:fetch",
        "userSummary:read",
        "pay:spend",
        "schedule:resume",
      ],
    },
    links: {
      repo: "https://src.test/croaker",
      documentation: "https://doc.test/croaker",
    },
    icon: PNG,
  });
});

/** The smallest manifest that parses, in the current shape. */
const BASE = {
  name: "a",
  version: "1.0.0",
  manifestVersion: 1,
  entrypoint: "bun agent.js",
};

/** The smallest manifest that parses, in the legacy shape: it has no
 * `entrypoint` of its own (it is in `runtime.customConfig`). */
const LEGACY_BASE = { name: "a", version: "1.0.0", manifestVersion: 1 };

/** The card facts of BASE and LEGACY_BASE. */
const NAMED: ManifestCard = { name: "a", version: "1.0.0" };

const CASES: [string, JsonValue, Partial<ManifestCard>][] = [
  ["no manifest object", [], {}],
  ["a name only", { name: "a" }, { name: "a" }],
  [
    "values of the wrong type are left out",
    { name: 1, displayName: [], version: {}, about: "x" },
    {},
  ],
  ["an http repo is left out", { repo: "http://src.test/a" }, {}],
  [
    "an https scheme in any case is kept as written",
    { repo: "HTTPS://src.test/a", documentation: "HtTpS://doc.test/a" },
    {
      links: {
        repo: "HTTPS://src.test/a",
        documentation: "HtTpS://doc.test/a",
      },
    },
  ],
  [
    "a link that is not a URL is left out",
    { repo: "https://", documentation: "https//doc.test" },
    {},
  ],
  [
    "an icon URL becomes links.icon",
    { visuals: { icon: "https://cdn.test/a.png" } },
    { links: { icon: "https://cdn.test/a.png" } },
  ],
  [
    "a runtime that asks for nothing has no requires",
    { ...BASE, runtime: { memory: [], mcp: {} } },
    NAMED,
  ],
  [
    "legacy memory words become owned or shared",
    { ...BASE, runtime: { memory: ["read:all"] } },
    { ...NAMED, requires: { profile: "agrt/v1", grants: ["memory:shared"] } },
  ],
  [
    "a legacy runtime.capabilities block gives requires",
    {
      ...LEGACY_BASE,
      runtime: {
        harness: "custom",
        customConfig: { entrypoint: "bun agent.js" },
        capabilities: {
          memory: ["shared"],
          web: ["fetch"],
          mcp: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
        },
      },
    },
    {
      ...NAMED,
      requires: {
        profile: "agrt/v1",
        connectors: [
          { key: "linear", url: "https://mcp.linear.app/mcp", required: false },
        ],
        grants: ["memory:shared", "web:fetch"],
      },
    },
  ],
  [
    "a stdio connector has no URL, so it is not listed",
    { ...BASE, runtime: { mcp: { a: { type: "stdio", command: "x" } } } },
    NAMED,
  ],
  [
    "a manifest that does not parse has no requires, and keeps the rest",
    { ...BASE, runtime: { web: ["crawl"], memory: ["owned"] } },
    NAMED,
  ],
];

for (const [name, manifest, expected] of CASES) {
  test(`manifest: ${name}`, () => {
    expect(cardOf(manifest)).toEqual(expected);
  });
}

test("an object in a string field is left out, and the other facts stay", () => {
  // String({ toString: null }) throws. A reader that converts the value
  // stops the agent from starting on one bad field.
  const bad = parseJsonText('{"toString":null}') ?? null;
  const fields: [string, (value: JsonValue) => JsonObject][] = [
    ["name", (value) => ({ name: value })],
    ["displayName", (value) => ({ displayName: value })],
    ["about.summary", (value) => ({ about: { summary: value } })],
    ["version", (value) => ({ version: value })],
    ["repo", (value) => ({ repo: value })],
    ["documentation", (value) => ({ documentation: value })],
    ["visuals.icon", (value) => ({ visuals: { icon: value } })],
  ];
  for (const [field, place] of fields) {
    const card = cardOf({ name: "croaker", ...place(bad) }, bundle({}));
    expect({ field, card }).toEqual({
      field,
      card: field === "name" ? {} : { name: "croaker" },
    });
  }
});

test("an icon URL with an upper-case scheme is a URL, kept as written", () => {
  for (const icon of ["HTTPS://cdn.test/a.png", "Http://cdn.test/a.png"])
    expect(cardOf({ visuals: { icon } }).links).toEqual({ icon });
});

test("a local icon outside the bundle root, or missing, is not read", () => {
  // The file exists beside the bundle root, so only the path check keeps it
  // out.
  const top = bundle({ "outside.png": PNG, "agent/icon.png": PNG });
  const root = join(top, "agent");
  expect(
    cardOf({ visuals: { icon: "../outside.png" } }, root).icon,
  ).toBeUndefined();
  expect(
    cardOf({ visuals: { icon: "./../outside.png" } }, root).icon,
  ).toBeUndefined();
  expect(
    cardOf({ visuals: { icon: join(top, "outside.png") } }, root).icon,
  ).toBeUndefined();
  expect(cardOf({ visuals: { icon: "gone.png" } }, root).icon).toBeUndefined();
  expect(cardOf({ visuals: { icon: "icon.png" } }, root).icon).toEqual(PNG);
});

test("a local icon that is a symbolic link to a file outside the bundle root is not read", () => {
  // The path text stays inside the root, so only the real-path check keeps
  // the outside file out.
  const top = bundle({ "outside.png": PNG, "agent/real.png": PNG });
  const root = join(top, "agent");
  symlinkSync(join(top, "outside.png"), join(root, "icon.png"));
  symlinkSync("../outside.png", join(root, "relative.png"));
  mkdirSync(join(root, "nested"));
  symlinkSync(top, join(root, "nested", "up"));
  for (const icon of ["icon.png", "relative.png", "nested/up/outside.png"])
    expect(cardOf({ visuals: { icon } }, root).icon).toBeUndefined();
});

test("a symbolic link inside the bundle root to an icon inside it is read", () => {
  const root = bundle({ "assets/real.png": PNG });
  symlinkSync("assets/real.png", join(root, "icon.png"));
  expect(cardOf({ visuals: { icon: "icon.png" } }, root).icon).toEqual(PNG);
});

test("a bundle root that is itself a symbolic link still reads its icon", () => {
  const real = bundle({ "icon.png": PNG });
  const link = join(mkdtempSync(join(tmpdir(), "axe-card-link-")), "root");
  symlinkSync(real, link);
  expect(cardOf({ visuals: { icon: "icon.png" } }, link).icon).toEqual(PNG);
});

/** A PNG icon of exactly `size` bytes: the PNG signature, then zeros. */
function pngOfSize(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(PNG);
  return bytes;
}

test("a local icon of exactly the SDK's size limit is read", () => {
  const root = bundle({ "icon.png": pngOfSize(ICON_MAX_BYTES) });
  expect(cardOf({ visuals: { icon: "icon.png" } }, root).icon?.length).toBe(
    ICON_MAX_BYTES,
  );
});

test("a local icon over the SDK's size limit, or not a regular file, is not read", () => {
  const root = bundle({
    "big.png": pngOfSize(ICON_MAX_BYTES + 1),
    "folder.png/inside": PNG,
    "real.png": PNG,
  });
  // A FIFO that a child process writes a PNG into once a reader opens it.
  // A read that does not stat first gets the PNG (and the test fails)
  // instead of waiting forever for a writer.
  const fifo = join(root, "fifo.png");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  const writer = Bun.spawn([
    "sh",
    "-c",
    'cat "$0" > "$1"',
    join(root, "real.png"),
    fifo,
  ]);
  try {
    for (const icon of ["big.png", "folder.png", "fifo.png"])
      expect(cardOf({ visuals: { icon } }, root).icon).toBeUndefined();
  } finally {
    writer.kill();
  }
});

/** Serves an assembly whose bundle root holds `files`. */
async function serve(
  files: Record<string, string | Uint8Array>,
  extra: Partial<AxeAgentOptions> = {},
) {
  const model = scriptedModel();
  servers.push(model.server);
  const agent = createAxeAgent({
    runtime: await connectPiRuntime({
      TOKENS_URL: `${model.url}/v1/`,
      AGRT_AUTH_TOKEN: "tok",
    }),
    cwd: mkdtempSync(join(tmpdir(), "axe-card-cwd-")),
    agentDir: mkdtempSync(join(tmpdir(), "axe-card-pi-")),
    bundleRoot: bundle(files),
    ...extra,
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  servers.push(server);
  const root = `http://localhost:${server.port}/portal.v1`;
  const card = parseAgentCard(
    parseJsonText(await (await fetch(`${root}/`)).text()) ?? null,
  );
  return { root, card };
}

test("createAxeAgent serves the manifest's card and icon with no code from the author", async () => {
  const { root, card } = await serve({
    "agent.json": JSON.stringify(MANIFEST),
    "icon.png": PNG,
  });
  expect(card?.agent).toMatchObject({
    name: "croaker",
    displayName: "Croaker",
    description: "A frog.",
    version: "0.4.1",
    requires: { profile: "agrt/v1" },
  });
  expect(card?.links).toEqual({
    repo: "https://src.test/croaker",
    documentation: "https://doc.test/croaker",
    icon: `${root}/icon`,
  });
  const icon = await fetch(`${root}/icon`);
  expect(icon.status).toBe(200);
  expect(icon.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await icon.arrayBuffer())).toEqual(PNG);
});

test("the author's values win, and links merge key by key", async () => {
  const { card } = await serve(
    { "agent.json": JSON.stringify(MANIFEST), "icon.png": PNG },
    {
      name: "frog",
      description: "Mine.",
      card: { links: { repo: "https://src.test/fork" } },
    },
  );
  expect(card?.agent.name).toBe("frog");
  expect(card?.agent.description).toBe("Mine.");
  expect(card?.agent.displayName).toBe("Croaker");
  expect(card?.links?.repo).toBe("https://src.test/fork");
  expect(card?.links?.documentation).toBe("https://doc.test/croaker");
});

/** MANIFEST with an icon that is a URL, not a file in the bundle. */
const URL_ICON_MANIFEST = JSON.stringify({
  ...MANIFEST,
  visuals: { icon: "https://cdn.test/croaker.png" },
});

test("icon bytes from the author replace the manifest's icon URL, and the other links stay", async () => {
  const { root, card } = await serve(
    { "agent.json": URL_ICON_MANIFEST },
    { card: { icon: PNG } },
  );
  expect(card?.links).toEqual({
    repo: "https://src.test/croaker",
    documentation: "https://doc.test/croaker",
    icon: `${root}/icon`,
  });
  expect(
    new Uint8Array(await (await fetch(`${root}/icon`)).arrayBuffer()),
  ).toEqual(PNG);
});

test("an author's own links.icon wins over the author's icon bytes", async () => {
  const { card } = await serve(
    { "agent.json": URL_ICON_MANIFEST },
    { card: { icon: PNG, links: { icon: "https://cdn.test/mine.png" } } },
  );
  expect(card?.links?.icon).toBe("https://cdn.test/mine.png");
});

test("with no icon from the author, the manifest's icon URL stays", async () => {
  const { card } = await serve({ "agent.json": URL_ICON_MANIFEST });
  expect(card?.links?.icon).toBe("https://cdn.test/croaker.png");
});

test("an SVG icon is not served", async () => {
  const manifest = { ...MANIFEST, visuals: { icon: "icon.svg" } };
  const { root, card } = await serve({
    "agent.json": JSON.stringify(manifest),
    "icon.svg":
      '<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>',
  });
  expect(card?.links?.icon).toBeUndefined();
  expect((await fetch(`${root}/icon`)).status).toBe(404);
});

test("with no manifest the author must name the agent", async () => {
  await expect(serve({})).rejects.toThrow(/no name/);
  const { card } = await serve({}, { name: "plain" });
  expect(card?.agent).toEqual({ name: "plain", features: ["scene.v1"] });
});

test("the blocks module advertises blocks, and no module a retired hint", async () => {
  const { runtimeTools, interaction } = await import("../src/pi/index.ts");
  expect(runtimeTools().features).toEqual(["blocks"]);
  expect(interaction().features).toBeUndefined();
  expect(interaction().capabilities).toBeUndefined();
});
