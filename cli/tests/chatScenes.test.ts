// Exercises scene consent and replacement on the same SDK session used by chat.
import { expect, spyOn, test } from "bun:test";
import {
  AgentClient,
  createFixtureAgent,
  MemoryFileStore,
} from "@portal-protocol/core/v1";
import { ChatScenes } from "../src/cli/chatScenes";

test("consent belongs to a single installation and declining is idempotent", async () => {
  const agent = createFixtureAgent({
    onSceneRejected: () => {},
    files: { store: new MemoryFileStore() },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const scenes = new ChatScenes(async () => true);
  const client = new AgentClient({ baseUrl: server.url.origin });
  try {
    const session = await client.createSession();
    let visits = 0;
    scenes.suspend = async () => {
      visits++;
    };
    try {
      scenes.attach(session);
      await session.connect();
      const next = (title: string) =>
        agent.setScene(session.id, {
          sceneId: title,
          title,
          html: "<p>hello</p>",
          fileAccess: ["uploads/"],
        });
      const updated = (type: "setScene" | "removeScene") =>
        new Promise<void>((resolve) => {
          const off = session.onEvent((event) => {
            if (event.payload.type === type) {
              off();
              resolve();
            }
          });
        });
      const first = updated("setScene");
      next("Notes");
      await first;
      expect(scenes.snapshot()).toContain(
        "Scene pending · Notes · Ctrl+] to open",
      );
      expect(scenes.snapshot()).toContain("uploads/");
      expect(visits).toBe(0);
      const restricted = new ChatScenes(
        async () => true,
        "auto",
        "The VM can write host renderer files.",
      );
      restricted.attach(session);
      restricted.command("/scene");
      expect(restricted.snapshot()).toBe(
        "Scene unavailable · The VM can write host renderer files.",
      );
      expect(scenes.command("hello")).toBe(false);
      const declined = new Promise<void>((resolve) => {
        const off = session.onEvent(({ payload }) => {
          if (
            payload.type === "echoCommand" &&
            payload.command.type === "sceneRejected"
          ) {
            off();
            resolve();
          }
        });
      });
      const rejected = spyOn(session, "rejectScene");
      scenes.command("/decline");
      scenes.command("/decline");
      await Promise.all(rejected.mock.results.map((result) => result.value));
      expect(rejected.mock.calls.map((call) => call[1]?.commandId)).toEqual([
        expect.any(String),
        rejected.mock.calls[0]?.[1]?.commandId,
      ]);
      await declined;
      expect(scenes.snapshot()).toContain("Scene declined");
      scenes.command("/scene");
      expect(visits).toBe(1);
      expect(scenes.snapshot()).toContain("Ctrl+] to return to scene");
      const replacement = updated("setScene");
      next("Board");
      await replacement;
      expect(scenes.snapshot()).toContain(
        "Scene pending · Board · Ctrl+] to open",
      );
      expect(visits).toBe(1);
      scenes.approvals(true);
      scenes.command("/scene");
      expect(visits).toBe(1);
      scenes.approvals(false);
      expect(scenes.snapshot()).toContain("Ctrl+] to open");
      const removed = updated("removeScene");
      agent.removeScene(session.id, "Board");
      await removed;
      expect(scenes.snapshot()).toBe("");
      restricted.command("/scene");
      expect(restricted.snapshot()).toBe(
        "No scene is available in this session.",
      );
      await restricted.close();
      expect(
        session.log.filter(
          ({ payload }) =>
            payload.type === "echoCommand" &&
            payload.command.type === "sceneRejected",
        ),
      ).toHaveLength(1);
    } finally {
      await scenes.close();
      session.dispose();
    }
  } finally {
    await server.stop(true);
  }
});

test("a window scene leaves the chat on screen, and auto falls back to a window", async () => {
  const agent = createFixtureAgent({});
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const client = new AgentClient({ baseUrl: server.url.origin });
  const display = process.env.DISPLAY;
  if (process.platform === "linux") process.env.DISPLAY ??= ":0";
  /** A renderer that records its mode; terminal renderers report no Kitty graphics. */
  const fake =
    (modes: string[], raised: { count: number }): ChatScenes["loadRenderer"] =>
    async (_offer, mode) => {
      modes.push(mode);
      return {
        show: (signal) =>
          mode === "window"
            ? new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                }),
              )
            : Promise.reject(
                Object.assign(new Error("no Kitty graphics"), {
                  code: "kitty-unsupported",
                }),
              ),
        raise: () => {
          raised.count++;
        },
        close: async () => {},
      };
    };
  try {
    const session = await client.createSession();
    const installed = new Promise<void>((resolve) => {
      const off = session.onEvent(({ payload }) => {
        if (payload.type === "setScene") {
          off();
          resolve();
        }
      });
    });
    await session.connect();
    agent.setScene(session.id, { sceneId: "w", title: "Board", html: "<p>" });
    await installed;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

    const windowModes: string[] = [];
    const windowRaised = { count: 0 };
    let suspended = 0;
    const windowed = new ChatScenes(async () => true, "window");
    windowed.loadRenderer = fake(windowModes, windowRaised);
    windowed.suspend = async (run) => {
      suspended++;
      await run();
    };
    windowed.attach(session);
    windowed.command("/scene");
    await settle();
    expect(windowModes).toEqual(["window"]);
    expect(suspended).toBe(0);
    expect(windowed.snapshot()).toContain(
      "In a window · Ctrl+] to bring it forward",
    );
    // Opening it again brings the open window forward.
    windowed.command("/scene");
    expect(windowRaised.count).toBe(1);
    let ran = false;
    windowed.showChat(() => {
      ran = true;
    });
    expect(ran).toBe(true);
    await windowed.close();

    const autoModes: string[] = [];
    let autoSuspended = 0;
    const auto = new ChatScenes(async () => true, "auto");
    auto.loadRenderer = fake(autoModes, { count: 0 });
    auto.suspend = async (run) => {
      autoSuspended++;
      await run();
    };
    auto.attach(session);
    auto.command("/scene");
    await settle();
    expect(autoModes).toEqual(["auto", "window"]);
    expect(autoSuspended).toBe(1);
    expect(auto.snapshot()).toContain("In a window");
    await auto.close();

    // The startup probe said no: the first open is already a window.
    const probedModes: string[] = [];
    let probedSuspended = 0;
    const probed = new ChatScenes(async () => true, "auto", undefined, false);
    probed.loadRenderer = fake(probedModes, { count: 0 });
    probed.suspend = async (run) => {
      probedSuspended++;
      await run();
    };
    probed.attach(session);
    expect(probed.snapshot()).toContain("Ctrl+] to open in a window");
    probed.command("/scene");
    await settle();
    expect(probedModes).toEqual(["window"]);
    expect(probedSuspended).toBe(0);
    await probed.close();
  } finally {
    if (display === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = display;
    await server.stop(true);
  }
});
