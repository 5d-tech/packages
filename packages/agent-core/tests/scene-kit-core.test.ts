// The scene kit's core on the SDK's own server, without Pi: requests the
// agent makes of the scene, readiness, session files, every open session
// reached from outside a call, and a scene installed again outside a turn
// when its definition grows.

import { afterAll, expect, test } from "bun:test";
import {
  createAgentServer,
  type JsonValue,
  MemoryFileStore,
  OPENING_TURN_ID,
} from "@portal-protocol/core/v1";
import { Type } from "typebox";
import { createSceneKit, defineCall } from "../src/index.ts";
import { openScene, serveFetch } from "../src/testing/index.ts";

let origins: string[] = [];
const kit = createSceneKit({
  title: "Board",
  html: "<!doctype html><html><head></head><body></body></html>",
  scene: () => ({
    fileAccess: ["board/"],
    csp: { connectDomains: origins },
  }),
  sync: (scene) => scene.set("hello", "world"),
  calls: {
    note: defineCall({
      args: Type.Object({ text: Type.String() }),
      run: async (args, scene) => {
        // A file first, then the slot that names it.
        const ref = await scene.file(
          `board/${args.text}.txt`,
          new TextEncoder().encode(args.text),
          "text/plain",
        );
        for (const sessionId of kit.sessions())
          kit.kit(sessionId).set("latest", ref);
        return ref;
      },
    }),
  },
});
const server = createAgentServer({
  name: "board",
  capabilities: ["scene.v1"],
  files: { store: new MemoryFileStore() },
  sceneCalls: kit.sceneCalls,
  onSessionLoaded: kit.sessionLoaded,
  onSessionClosed: kit.sessionClosed,
  onSceneRejected: kit.sceneRejected,
  openingPrompt: "Open the board.",
  runTurn: async (ctx) => {
    if (ctx.turnId === OPENING_TURN_ID) await kit.install(ctx);
    else await kit.beforeTurn(ctx);
    return undefined;
  },
});
kit.attach(server);
const served = await serveFetch(server.fetch);
afterAll(() => served.close());

test("a request waits for the scene to be ready, then for its answer", async () => {
  const scene = await openScene(served.url);
  expect(scene.slot("hello")).toBe("world");
  const sessionId = scene.session.id;
  scene.handle("add", (data) =>
    Array.isArray(data) ? data.reduce<number>((a, b) => a + Number(b), 0) : 0,
  );
  const answer = kit.kit(sessionId).request("add", [1, 2, 3]);
  let settled = false;
  void answer.finally(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  // Not ready yet: nothing was asked of the scene.
  expect(settled).toBe(false);
  expect(scene.pushes("kit.request")).toHaveLength(0);
  await scene.ready();
  expect(await answer).toBe(6);

  scene.handle("fail", () => {
    throw new Error("cannot");
  });
  await expect(kit.kit(sessionId).request("fail", null)).rejects.toThrow(
    "cannot",
  );
  await scene.close();
});

test("a closed session ends a request that waits", async () => {
  const scene = await openScene(served.url);
  const waiting = kit
    .kit(scene.session.id)
    .request("never", null)
    .then(
      () => "answered",
      (error: Error) => error.message,
    );
  await scene.close();
  expect(await waiting).toBe("the session closed");
});

test("files are published once, and every open session hears of them", async () => {
  const first = await openScene(served.url);
  const second = await openScene(served.url);
  expect(await first.call("note", { text: "hi" })).toBe("files:board/hi.txt");
  await second.waitFor(
    () => second.slot("latest") === "files:board/hi.txt",
    "the other session's slot",
  );
  await first.call("note", { text: "hi" });
  const added = first.session.log.filter(
    (event) => event.payload.type === "fileAdded",
  );
  expect(added).toHaveLength(1);
  await first.close();
  await second.close();
});

test("a scene whose definition grew is installed again outside a turn", async () => {
  origins = [];
  const scene = await openScene(served.url);
  const before = scene.sceneId();
  origins = ["https://api.example.com"];
  await kit.refresh(scene.session.id);
  await scene.waitFor(() => scene.sceneId() !== before, "the new scene");
  const installed = [...scene.session.log]
    .reverse()
    .find((event) => event.payload.type === "setScene")?.payload;
  const csp: JsonValue | undefined =
    installed?.type === "setScene" ? installed.csp?.connectDomains : undefined;
  expect(csp).toEqual(["https://api.example.com"]);
  // The new installation is synced.
  expect(scene.pushes("kit.slot").length).toBeGreaterThan(1);
  await scene.close();
  origins = [];
});
