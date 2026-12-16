// The scene and HTML card tools over real HTTP, against a fake model: what
// each tool puts in the log, a scene's input running as a turn, a declined
// scene reaching the model, and the current scene surviving a rebuild.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentClient,
  type AgentEvent,
  type AgentSession,
  type CustomCommand,
  commandFromEventPayload,
  MemoryFileStore,
  OPENING_TURN_ID,
  textBlock,
} from "@portal-protocol/core/v1";
import type { OwnInput } from "../../src/pi/index.ts";
import { fakeBroker, type ModelStep, stopFakes } from "./fake-broker.ts";
import { nth, startServer, userTexts } from "./helpers.ts";

afterEach(stopFakes);

/** A model that calls one tool per request, then answers "done". */
function calling(...calls: ModelStep[]) {
  return fakeBroker((_, index) => calls[index] ?? { text: "done" });
}

/** The payloads of one type in a session's log. */
function payloads<T extends AgentEvent["payload"]["type"]>(
  session: AgentSession,
  type: T,
): Extract<AgentEvent["payload"], { type: T }>[] {
  return session.log
    .map((event) => event.payload)
    .filter(
      (payload): payload is Extract<AgentEvent["payload"], { type: T }> =>
        payload.type === type,
    );
}

/** Waits until the session's log has ended the turn `turnId`. */
async function turnEnded(session: AgentSession, turnId: string) {
  while (
    !session.log.some(
      (event) =>
        event.payload.type === "turnEnd" && event.payload.turnId === turnId,
    )
  )
    await Bun.sleep(10);
}

/** Installs a one-document scene and returns its id. */
async function showScene(session: AgentSession): Promise<string> {
  await session.promptAndWait("Show a picker.");
  const sceneId = payloads(session, "setScene").at(-1)?.sceneId;
  if (!sceneId) throw new Error("no scene was installed");
  return sceneId;
}

const SHOW_SCENE: ModelStep = {
  toolCall: {
    name: "show_scene",
    arguments: { title: "Picker", html: "<!doctype html><p>Pick one</p>" },
  },
};

describe("scene and HTML card tools", () => {
  test("the card advertises scenes unless they are turned off", async () => {
    const broker = calling();
    const on = await startServer(broker.url);
    const off = await startServer(broker.url, { scenes: false });
    expect(
      (await new AgentClient({ baseUrl: on }).card()).agent.features,
    ).toEqual(["scene.v1"]);
    expect(
      (await new AgentClient({ baseUrl: off }).card()).agent.features,
    ).toEqual([]);
  });

  test("show_html sends a card and logs the call without the markup", async () => {
    const broker = calling({
      toolCall: {
        name: "show_html",
        arguments: { html: "<p>Hi</p>", title: "Greeting", height: 120 },
      },
    });
    const session = await new AgentClient({
      baseUrl: await startServer(broker.url),
    }).createSession();

    await session.promptAndWait("Show a card.");

    const blocks = payloads(session, "messageEnd").flatMap((m) => m.content);
    expect(blocks).toContainEqual({
      type: "html",
      html: "<p>Hi</p>",
      title: "Greeting",
      height: 120,
    });
    const call = payloads(session, "toolCall").find(
      (c) => c.toolName === "show_html" && c.status === "completed",
    );
    expect(call?.input).toEqual({
      html: "[9 bytes]",
      title: "Greeting",
      height: 120,
    });
  });

  test("show_scene installs a built folder as a bundle", async () => {
    const app = mkdtempSync(join(tmpdir(), "scene-app-"));
    mkdirSync(join(app, "assets"));
    writeFileSync(
      join(app, "index.html"),
      '<script src="assets/app.js"></script>',
    );
    writeFileSync(join(app, "assets", "app.js"), "scene.onInit(() => {});");
    const broker = calling({
      toolCall: { name: "show_scene", arguments: { title: "App", path: app } },
    });
    const session = await new AgentClient({
      baseUrl: await startServer(broker.url),
    }).createSession();

    await session.promptAndWait("Show the app.");

    const scene = payloads(session, "setScene").at(-1);
    expect(scene?.title).toBe("App");
    expect(scene?.entry).toBe("index.html");
    expect(Object.keys(scene?.files ?? {}).sort()).toEqual([
      "assets/app.js",
      "index.html",
    ]);
  });

  test("show_scene publishes large text files with files, and keeps them inline without", async () => {
    const app = mkdtempSync(join(tmpdir(), "scene-app-"));
    writeFileSync(
      join(app, "index.html"),
      `<script src="app.js"></script>${"<!-- -->".repeat(10_000)}`,
    );
    writeFileSync(join(app, "app.js"), "x".repeat(70 * 1024));
    writeFileSync(join(app, "small.js"), "scene.onInit(() => {});");
    const show: ModelStep = {
      toolCall: { name: "show_scene", arguments: { title: "App", path: app } },
    };

    const withFiles = await new AgentClient({
      baseUrl: await startServer(calling(show).url, {
        files: { store: new MemoryFileStore() },
      }),
    }).createSession();
    await withFiles.promptAndWait("Show the app.");
    const published = payloads(withFiles, "setScene").at(-1)?.files ?? {};
    expect(published["index.html"]?.file).toStartWith(
      "files:scene-files/index.html?sha256=",
    );
    expect(published["app.js"]?.file).toStartWith(
      "files:scene-files/app.js?sha256=",
    );
    expect(published["small.js"]).toEqual({ text: "scene.onInit(() => {});" });
    expect(
      payloads(withFiles, "fileAdded")
        .map((added) => added.path)
        .sort(),
    ).toEqual(["scene-files/app.js", "scene-files/index.html"]);

    const withoutFiles = await new AgentClient({
      baseUrl: await startServer(calling(show).url),
    }).createSession();
    await withoutFiles.promptAndWait("Show the app.");
    const inline = payloads(withoutFiles, "setScene").at(-1)?.files ?? {};
    expect(inline["app.js"]?.text).toHaveLength(70 * 1024);
    expect(inline["index.html"]?.text).toBeDefined();
  });

  test("show_scene declares file access, and refuses a bad prefix", async () => {
    const broker = calling(
      {
        toolCall: {
          name: "show_scene",
          arguments: {
            title: "Gallery",
            html: "<!doctype html><p>Gallery</p>",
            fileAccess: ["renders/", "uploads/"],
          },
        },
      },
      { text: "Shown." },
      {
        toolCall: {
          name: "show_scene",
          arguments: {
            title: "Bad",
            html: "<p>x</p>",
            fileAccess: ["renders"],
          },
        },
      },
    );
    const session = await new AgentClient({
      baseUrl: await startServer(broker.url, {
        files: { store: new MemoryFileStore() },
      }),
    }).createSession();

    await session.promptAndWait("Show the gallery.");
    expect(payloads(session, "setScene").at(-1)?.fileAccess).toEqual([
      "renders/",
      "uploads/",
    ]);
    await session.promptAndWait("Show another.");
    expect(payloads(session, "setScene")).toHaveLength(1);
    const failed = payloads(session, "toolCall").find(
      (c) => c.toolName === "show_scene" && c.status === "failed",
    );
    expect(failed).toBeDefined();
  });

  test("a scene's input runs a turn that can update and set aside the scene", async () => {
    const broker = calling(
      SHOW_SCENE,
      { text: "Shown." },
      {
        toolCall: {
          name: "update_scene",
          arguments: { name: "picked", data: { n: 1 } },
        },
      },
      { toolCall: { name: "scene_view", arguments: { view: "chat" } } },
    );
    const session = await new AgentClient({
      baseUrl: await startServer(broker.url),
    }).createSession();
    const sceneId = await showScene(session);

    const turnId = crypto.randomUUID();
    await session.custom(sceneId, "pick", { n: 1 }, { turnId });
    await turnEnded(session, turnId);

    expect(userTexts(nth(broker.requests, 2)).at(-1)).toContain(
      "Scene input `pick`",
    );
    expect(payloads(session, "custom")).toContainEqual(
      expect.objectContaining({ sceneId, name: "picked", data: { n: 1 } }),
    );
    expect(payloads(session, "setSceneView")).toContainEqual(
      expect.objectContaining({ sceneId, view: "chat" }),
    );
  });

  test("show_html reads its markup from a workspace file, and only from there", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "show-html-cwd-"));
    writeFileSync(join(cwd, "card.html"), "<p>from a file</p>");
    const outside = join(
      mkdtempSync(join(tmpdir(), "show-html-out-")),
      "x.html",
    );
    writeFileSync(outside, "<p>secret</p>");
    const broker = calling(
      { toolCall: { name: "show_html", arguments: { path: "card.html" } } },
      { text: "shown" },
      { toolCall: { name: "show_html", arguments: { path: outside } } },
    );
    const session = await new AgentClient({
      baseUrl: await startServer(broker.url, { cwd }),
    }).createSession();
    await session.promptAndWait("Show the card.");
    await session.promptAndWait("Show the other one.");

    const html = JSON.stringify(payloads(session, "messageEnd"));
    expect(html).toContain("from a file");
    expect(html).not.toContain("secret");
    expect(JSON.stringify(payloads(session, "toolCall"))).toContain(
      "is not a file in your workspace",
    );
  });

  test("remove_scene removes the current scene for good", async () => {
    const broker = calling(
      SHOW_SCENE,
      { text: "shown" },
      {
        toolCall: { name: "remove_scene", arguments: {} },
      },
    );
    const session = await new AgentClient({
      baseUrl: await startServer(broker.url),
    }).createSession();
    const sceneId = await showScene(session);

    await session.promptAndWait("Close it.");
    expect(payloads(session, "removeScene")).toContainEqual(
      expect.objectContaining({ sceneId }),
    );
  });

  test("a declined scene reaches the model at its next turn", async () => {
    const broker = calling(SHOW_SCENE);
    const session = await new AgentClient({
      baseUrl: await startServer(broker.url),
    }).createSession();
    const sceneId = await showScene(session);

    await session.rejectScene(sceneId);
    await session.promptAndWait("What now?");

    expect(JSON.stringify(nth(broker.requests, -1).messages)).toContain(
      `The person declined scene \`${sceneId}\``,
    );
  });

  test("a rebuilt session still knows its scene", async () => {
    const broker = calling(
      SHOW_SCENE,
      { text: "Shown." },
      {
        toolCall: {
          name: "update_scene",
          arguments: { name: "again", data: 2 },
        },
      },
    );
    const first = await new AgentClient({
      baseUrl: await startServer(broker.url),
    }).createSession();
    const sceneId = await showScene(first);

    // A second process adopts the log, as after a restart.
    const resumed = await new AgentClient({
      baseUrl: await startServer(broker.url),
    }).resumeSession(first.id, first.log);
    const turnId = crypto.randomUUID();
    await resumed.custom(sceneId, "pick", 2, { turnId });
    await turnEnded(resumed, turnId);

    expect(payloads(resumed, "custom")).toContainEqual(
      expect.objectContaining({ sceneId, name: "again", data: 2 }),
    );
  });
});

describe("server hooks for an agent's own scene", () => {
  test("the opening turn runs without Pi and installs a scene", async () => {
    const broker = calling();
    const session = await new AgentClient({
      baseUrl: await startServer(broker.url, {
        opening: async (ctx) => {
          ctx.setScene({
            sceneId: ctx.newSceneId(),
            title: "Canvas",
            html: "<p>canvas</p>",
          });
        },
      }),
    }).createSession();
    await session.connect();
    await turnEnded(session, OPENING_TURN_ID);

    expect(payloads(session, "setScene").at(-1)?.title).toBe("Canvas");
    expect(broker.requests).toHaveLength(0);
  });

  test("an opening prompt runs the opening turn through the model, as the system", async () => {
    const broker = calling();
    const session = await new AgentClient({
      baseUrl: await startServer(broker.url, {
        openingPrompt: "Greet the person.",
      }),
    }).createSession();
    await session.connect();
    await turnEnded(session, OPENING_TURN_ID);

    expect(broker.requests).toHaveLength(1);
    expect(userTexts(nth(broker.requests, 0)).at(-1)).toBe("Greet the person.");
    const echo = session.log.find(
      (event) => commandFromEventPayload(event.payload)?.type === "prompt",
    );
    expect(echo?.sender).toEqual({ kind: "system", handle: "runtime" });
  });

  test("customInput decides what scene input reads as, also after a rebuild", async () => {
    const broker = calling(SHOW_SCENE);
    const customInput = (input: CustomCommand) => [
      textBlock(`typed: ${JSON.stringify(input.data)}`),
    ];
    const first = await new AgentClient({
      baseUrl: await startServer(broker.url, { customInput }),
    }).createSession();
    const sceneId = await showScene(first);
    const turnId = crypto.randomUUID();
    await first.custom(sceneId, "say", "hello", { turnId });
    await turnEnded(first, turnId);

    const resumed = await new AgentClient({
      baseUrl: await startServer(broker.url, { customInput }),
    }).resumeSession(first.id, first.log);
    await resumed.promptAndWait("And now?");

    expect(userTexts(nth(broker.requests, 2)).at(-1)).toBe('typed: "hello"');
    expect(userTexts(nth(broker.requests, -1))).toContain('typed: "hello"');
  });

  test("ownInput runs a scene input's turn without the model, and a rebuild leaves it out", async () => {
    const broker = calling(SHOW_SCENE);
    const saved: string[] = [];
    const ownInput: OwnInput = {
      handles: (input) => input.name === "state",
      run: async (ctx) => {
        const call = ctx.toolCall("save_state", { keys: 1 }, "Saving");
        saved.push(JSON.stringify(ctx.input.data));
        call.complete();
      },
    };
    const first = await new AgentClient({
      baseUrl: await startServer(broker.url, { ownInput }),
    }).createSession();
    const sceneId = await showScene(first);
    const requests = broker.requests.length;
    const turnId = crypto.randomUUID();
    await first.custom(sceneId, "state", { done: true }, { turnId });
    await turnEnded(first, turnId);

    expect(saved).toEqual(['{"done":true}']);
    expect(broker.requests).toHaveLength(requests);
    const turn = first.log
      .map((event) => event.payload)
      .filter((payload) => "turnId" in payload && payload.turnId === turnId);
    expect(turn.map((payload) => payload.type)).toEqual([
      "turnStart",
      "toolCall",
      "toolCall",
      "turnEnd",
    ]);

    const resumed = await new AgentClient({
      baseUrl: await startServer(broker.url, { ownInput }),
    }).resumeSession(first.id, first.log);
    await resumed.promptAndWait("And now?");
    const sent = JSON.stringify(nth(broker.requests, -1).messages);
    expect(sent).not.toContain("save_state");
    expect(sent).not.toContain('\\"done\\":true');
    expect(sent).toContain("And now?");
  });
});
