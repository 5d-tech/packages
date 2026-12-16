// The scene kit's agent side over real HTTP: typed calls, durable notes
// folded into the model's input (and again after a rebuild), background
// work, a restart, repeated calls, parts, the chat fallback, and the scene
// installed again when its HTML changes.

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { AgentClient, type JsonValue } from "@portal-protocol/core/v1";
import { isRecord } from "../src/json.ts";
import {
  connectPiRuntime,
  createAxeAgent,
  defineCall,
  type SceneAppOptions,
  sceneApp,
  sceneKitTypes,
} from "../src/pi/index.ts";
import { KIT } from "../src/scene/wire.ts";
import {
  type BrokerRequest,
  fakeModelBroker,
  openScene,
  serveFetch,
} from "../src/testing/index.ts";

/** A gate a test opens when it is ready. */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const broker = await fakeModelBroker({ reply: () => "Noted." });
const runtime = await connectPiRuntime({
  TOKENS_URL: broker.url,
  AGRT_AUTH_TOKEN: "test-token",
});

/** The user messages of a model request, as text. */
const users = (request: BrokerRequest | undefined) =>
  (Array.isArray(request?.messages) ? request.messages : [])
    .filter((m) => isRecord(m) && m.role === "user")
    .map((m) => JSON.stringify(m));

/** The app every test uses; `hold` keeps calls of that name from finishing. */
function app(options: {
  html?: string;
  hold?: Promise<void>;
  runs?: string[];
  jobSignal?: (signal: AbortSignal) => void;
}): SceneAppOptions {
  return {
    title: "Counter",
    html:
      options.html ?? "<!doctype html><html><head></head><body></body></html>",
    slots: { count: { data: Type.Number() } },
    asks: { ask: { description: "A question." } },
    calls: {
      add: defineCall({
        description: "Adds to the count.",
        args: Type.Object({ by: Type.Integer({ minimum: 1 }) }),
        result: Type.Object({ count: Type.Number() }),
        tool: true,
        run: async (args, kit) => {
          options.runs?.push(kit.commandId);
          const count = Number(kit.get("count") ?? 0) + args.by;
          kit.set("count", count);
          kit.note(`Added ${args.by}; the count is ${count}.`);
          return { count };
        },
      }),
      wrong: defineCall({
        result: Type.Object({ count: Type.Number() }),
        // A result not as agreed: a bug the kit reports as a failed call.
        run: async () => JSON.parse('{"count":"three"}'),
      }),
      wait: async () => {
        await options.hold;
        return "waited";
      },
      big: async (_args, kit) => {
        kit.push("big", "x".repeat(150_000));
        return null;
      },
      work: async (_args, kit) =>
        kit.background("work", async (lane) => {
          options.jobSignal?.(lane.signal);
          await options.hold;
          lane.note("The work finished.");
        }),
    },
  };
}

/** One agent process over `app`. */
async function agentProcess(options: SceneAppOptions) {
  const agent = createAxeAgent({
    name: "counter",
    runtime,
    cwd: mkdtempSync(join(tmpdir(), "scene-app-cwd-")),
    agentDir: mkdtempSync(join(tmpdir(), "scene-app-pi-")),
    serverTools: [],
    modules: [sceneApp(options)],
  });
  const server = await serveFetch(agent.fetch);
  servers.push(server);
  return server;
}

const servers: { close(): Promise<void> }[] = [];
afterAll(async () => {
  for (const server of servers) await server.close();
  await broker.close();
});

test("typed calls check their arguments and results, and set slots", async () => {
  const server = await agentProcess(app({}));
  const scene = await openScene(server.url);
  expect(await scene.call("add", { by: 2 })).toEqual({ count: 2 });
  expect(await scene.call("add", { by: 3 })).toEqual({ count: 5 });
  expect(scene.slot("count")).toBe(5);
  await expect(scene.call("add", { by: 0 })).rejects.toThrow(
    "add: by must be at least 1",
  );
  await expect(scene.call("wrong")).rejects.toThrow("not as agreed");
  await scene.close();
});

test("notes reach the model's next input, once, and a rebuilt session reads them again", async () => {
  const before = broker.requests.length;
  const server = await agentProcess(app({}));
  const scene = await openScene(server.url);
  await scene.call("add", { by: 1 });
  await scene.turnEnded(await scene.ask("ask", { q: "first" }));
  await scene.turnEnded(await scene.ask("ask", { q: "second" }));
  const [first, second] = broker.requests.slice(before);
  expect(users(first).at(-1)).toContain("Added 1; the count is 1.");
  expect(users(second).at(-1)).not.toContain("Added 1");
  // The system prompt stays the same from turn to turn.
  const systemOf = (request: BrokerRequest | undefined) =>
    JSON.stringify(
      Array.isArray(request?.messages) ? request.messages[0] : undefined,
    );
  expect(systemOf(second)).toBe(systemOf(first));

  // Another process loads the log and rebuilds the conversation from it.
  const log = [...scene.session.log];
  const next = await agentProcess(app({}));
  const resumed = await new AgentClient({ baseUrl: next.url }).resumeSession(
    scene.session.id,
    log,
  );
  const turnId = crypto.randomUUID();
  // Counted before the ask: its model request can arrive before `custom`
  // returns, and a count taken after it would wait for another test's.
  const start = broker.requests.length;
  await resumed.custom(scene.sceneId(), "ask", { q: "third" }, { turnId });
  await waitUntil(() => broker.requests.length > start);
  const rebuilt = broker.requests[start];
  expect(users(rebuilt)[0]).toContain("Added 1; the count is 1.");
  expect(users(rebuilt).at(-1)).not.toContain("Added 1");
  await scene.close();
});

test("a restart reports running work as interrupted and runs unanswered calls again", async () => {
  const held = gate();
  const server = await agentProcess(app({ hold: held.opened }));
  const scene = await openScene(server.url);
  const job = await scene.call("work");
  // A call accepted and never answered: its process dies first.
  const id = crypto.randomUUID();
  await scene.session.custom(scene.sceneId(), "wait", { id, args: null });
  await scene.waitFor(
    () =>
      scene.session.log.some(
        (event) =>
          event.payload.type === "echoCommand" &&
          event.payload.command.type === "custom" &&
          event.payload.command.name === "wait",
      ),
    "the call's echo",
  );
  const log = [...scene.session.log];

  const next = await agentProcess(app({}));
  const resumed = await new AgentClient({ baseUrl: next.url }).resumeSession(
    scene.session.id,
    log,
  );
  await resumed.connect();
  const customs = (name: string) =>
    resumed.log.flatMap((event) =>
      event.payload.type === "custom" && event.payload.name === name
        ? [event.payload.data]
        : [],
    );
  await waitUntil(() =>
    customs(KIT.job).some(
      (data) =>
        isRecord(data) && data.id === job && data.status === "interrupted",
    ),
  );
  await waitUntil(() =>
    customs(KIT.reply).some(
      (data) => isRecord(data) && data.id === id && data.value === "waited",
    ),
  );
  expect(JSON.stringify(customs(KIT.note))).toContain(
    "stopped when the agent restarted",
  );
  held.open();
  await scene.close();
});

test("a call sent again gets its first answer, and runs once", async () => {
  const runs: string[] = [];
  const server = await agentProcess(app({ runs }));
  const scene = await openScene(server.url);
  const id = crypto.randomUUID();
  for (const _ of [1, 2])
    await scene.session.custom(scene.sceneId(), "add", { id, args: { by: 4 } });
  await scene.waitFor(
    () =>
      scene.pushes(KIT.reply).filter((data) => isRecord(data) && data.id === id)
        .length === 2,
    "both replies",
  );
  expect(runs).toHaveLength(1);
  expect(scene.slot("count")).toBe(4);
  await scene.close();
});

test("a push too large for one event goes in parts", async () => {
  const server = await agentProcess(app({}));
  const scene = await openScene(server.url);
  await scene.call("big");
  const parts = scene.pushes(KIT.chunk);
  expect(parts.length).toBeGreaterThan(2);
  const whole = parts
    .map((part) => (isRecord(part) ? String(part.part) : ""))
    .join("");
  const event: JsonValue = JSON.parse(whole);
  expect(event).toMatchObject({ name: "big" });
  await scene.close();
});

test("a call in parts is answered once its last part arrives", async () => {
  const server = await agentProcess(app({}));
  const scene = await openScene(server.url);
  const id = crypto.randomUUID();
  const json = JSON.stringify({ name: "add", data: { id, args: { by: 7 } } });
  const half = Math.ceil(json.length / 2);
  const pieces = [json.slice(0, half), json.slice(half)];
  for (const [index, part] of pieces.entries())
    await scene.session.custom(scene.sceneId(), KIT.part, {
      id: `${id}.${index}`,
      args: { key: id, index, count: pieces.length, part },
    });
  await scene.waitFor(
    () =>
      scene.pushes(KIT.reply).some((data) => isRecord(data) && data.id === id),
    "the reply",
  );
  expect(scene.slot("count")).toBe(7);
  await scene.close();
});

test("work is cancelled when the scene asks, and when the session closes", async () => {
  const signals: AbortSignal[] = [];
  const server = await agentProcess(
    app({ hold: new Promise(() => {}), jobSignal: (s) => signals.push(s) }),
  );
  const scene = await openScene(server.url);
  const job = String(await scene.call("work"));
  await scene.waitFor(() => signals.length === 1, "the work");
  expect(await scene.call(KIT.cancel, { job })).toEqual({
    job,
    cancelled: true,
  });
  expect(signals[0]?.aborted).toBe(true);
  await scene.call("work");
  await scene.waitFor(() => signals.length === 2, "more work");
  await scene.close();
  await waitUntil(() => signals[1]?.aborted === true);
});

test("the model gets the calls marked as tools, and the contract", async () => {
  const server = await agentProcess(app({}));
  const scene = await openScene(server.url);
  await scene.turnEnded(await scene.ask("ask", { q: "hi" }));
  const request = broker.requests.at(-1);
  expect(JSON.stringify(request?.tools)).toContain('"name":"add"');
  expect(JSON.stringify(request?.messages)).toContain("# The scene: Counter");
  await scene.close();
});

test("a session whose scene has older HTML gets the new one", async () => {
  const server = await agentProcess(
    app({ html: "<html><head></head><body>v1</body></html>" }),
  );
  const scene = await openScene(server.url);
  const first = scene.sceneId();
  const log = [...scene.session.log];

  const next = await agentProcess(
    app({ html: "<html><head></head><body>v2</body></html>" }),
  );
  const resumed = await new AgentClient({ baseUrl: next.url }).resumeSession(
    scene.session.id,
    log,
  );
  await resumed.connect();
  const turnId = crypto.randomUUID();
  await resumed.custom(first, "ask", { q: "hi" }, { turnId });
  await waitUntil(() =>
    resumed.log.some(
      (event) =>
        event.payload.type === "setScene" &&
        event.payload.sceneId !== first &&
        "html" in event.payload &&
        event.payload.html?.includes("v2") === true,
    ),
  );
  await scene.close();
});

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("the generated Kit type lets kit.onEvent opt in to transient events", () => {
  const types = sceneKitTypes({ title: "T", html: "<p></p>" });
  const line = types.split("\n").find((l) => l.includes("onEvent("));
  expect(line).toContain("options?: { transient?: boolean }): () => void;");
});
