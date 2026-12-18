// A scene kit with assets: the scene is a bundle, each asset a session file
// published before the `setScene` and pinned by its SHA-256, published once
// per session, and not taken for a changed definition after a reload.

import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  createAgentServer,
  formatFileReference,
  MemoryFileStore,
  OPENING_TURN_ID,
  resolveFileReference,
} from "@portal-protocol/core/v1";
import { createSceneKit } from "../src/index.ts";
import { openScene, serveFetch } from "../src/testing/index.ts";

const LIB = new TextEncoder().encode("window.LIB = 1;");
const LIB_SHA = createHash("sha256").update(LIB).digest("hex");

const kit = createSceneKit({
  title: "Assets",
  html: '<!doctype html><html><head></head><body><script src="lib.js"></script></body></html>',
  assets: { "lib.js": LIB },
});
const server = createAgentServer({
  name: "assets",
  capabilities: ["scene.v1"],
  files: { store: new MemoryFileStore() },
  sceneCalls: kit.sceneCalls,
  onSessionLoaded: kit.sessionLoaded,
  onSessionClosed: kit.sessionClosed,
  onSceneRejected: kit.sceneRejected,
  openingPrompt: "Open.",
  runTurn: async (ctx) => {
    if (ctx.turnId === OPENING_TURN_ID) await kit.install(ctx);
    else await kit.beforeTurn(ctx);
    return undefined;
  },
});
kit.attach(server);
const served = await serveFetch(server.fetch);
afterAll(() => served.close());

test("the scene is a bundle whose assets are published first and pinned", async () => {
  const scene = await openScene(served.url);
  const log = scene.session.log;
  const added = log.filter((event) => event.payload.type === "fileAdded");
  expect(added.map((event) => event.payload)).toMatchObject([
    { type: "fileAdded", path: "scene/lib.js", sha256: LIB_SHA },
  ]);
  const install = log.find((event) => event.payload.type === "setScene");
  const p = install?.payload;
  if (install?.sequence === undefined || p?.type !== "setScene" || !p.files)
    throw new Error("no bundle installed");
  expect(p.entry).toBe("index.html");
  expect(p.files["index.html"]?.text).toContain("window.__sceneKitContract=");
  const reference = formatFileReference("scene/lib.js", LIB_SHA);
  expect(p.files["lib.js"]).toEqual({ file: reference });
  // The pin resolves at the installation: the bytes came first.
  expect(resolveFileReference(log, install.sequence, reference)?.sha256).toBe(
    LIB_SHA,
  );
  await scene.close();
});

test("a session reloaded from its log keeps its scene and its assets", async () => {
  const scene = await openScene(served.url);
  const sessionId = scene.session.id;
  kit.sessionLoaded(sessionId, scene.session.log);
  // The kit knows the logged bundle as its own scene...
  expect(kit.sessions()).toContain(sessionId);
  // ...with the definition it has now, so nothing is installed again.
  await kit.refresh(sessionId);
  // Give a wrong reinstall time to show.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const types = scene.session.log.map((event) => event.payload.type);
  expect(types.filter((type) => type === "setScene")).toHaveLength(1);
  expect(types.filter((type) => type === "fileAdded")).toHaveLength(1);
  await scene.close();
});

test("an asset path must be a bundle path that is not a document", () => {
  for (const path of ["page.html", "files/lib.js", "../lib.js", "lib"])
    expect(() =>
      createSceneKit({ title: "Bad", html: "<p>", assets: { [path]: LIB } }),
    ).toThrow(/scene asset/u);
});
