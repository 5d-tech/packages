// Test helpers for an agent with a scene app: a fake model broker, and a
// session that drives the scene as the kit would, over real HTTP. They use
// `node:http`, so they run under Node and Bun.
//
//   const broker = await fakeModelBroker({ reply: () => "Hello." });
//   const runtime = await connectPiRuntime({
//     TOKENS_URL: broker.url, AGRT_AUTH_TOKEN: "test" });
//   const agent = createMyAgent({ runtime, ... });
//   const server = await serveFetch(agent.fetch);
//   const scene = await openScene(server.url);
//   expect(await scene.call("notes.save", { title: "Trip", body: "" }))
//     .toMatchObject({ title: "Trip" });

import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import {
  AgentClient,
  type AgentEvent,
  type AgentSession,
  type JsonObject,
  type JsonValue,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { isRecord, readString } from "../json.ts";
import { KIT } from "../scene/wire.ts";

/** One request the fake broker got: an OpenAI-style chat body. */
export type BrokerRequest = JsonObject;

export type FakeBrokerOptions = {
  /** The text of each answer. It may wait, to hold the model mid-turn. */
  reply?: (request: BrokerRequest) => string | Promise<string>;
};

export type FakeBroker = {
  /** The base URL to pass as `TOKENS_URL`. */
  url: string;
  /** Every request so far, in order. */
  requests: BrokerRequest[];
  close(): Promise<void>;
};

/** Reads a request's body as text. */
async function bodyText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** A model broker that answers every chat request with one text, streamed
 * when the request asks for a stream. */
export async function fakeModelBroker(
  options: FakeBrokerOptions = {},
): Promise<FakeBroker> {
  const requests: BrokerRequest[] = [];
  const reply = options.reply ?? (() => "OK.");
  const server = createServer(async (request, response) => {
    const body = parseJsonText(await bodyText(request));
    const chat = isRecord(body) ? body : {};
    requests.push(chat);
    const text = await reply(chat);
    const chunk = (delta: JsonObject, finish: string | null) =>
      `data: ${JSON.stringify({
        id: "fake",
        object: "chat.completion.chunk",
        created: 0,
        model: "fake",
        choices: [{ index: 0, delta, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      })}\n\n`;
    if (chat.stream !== true) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          choices: [
            { index: 0, message: { role: "assistant", content: text } },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      chunk({ role: "assistant", content: text }, null) +
        chunk({}, "stop") +
        "data: [DONE]\n\n",
    );
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => close(server),
  };
}

/** Starts listening on a free port and returns it. */
function listen(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      // SAFETY: a server listening on a TCP port has an AddressInfo address.
      const address = server.address() as AddressInfo;
      resolve(address.port);
    }),
  );
}

function close(server: ReturnType<typeof createServer>): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Serves a fetch handler (an agent's `fetch`) on a free local port. */
export async function serveFetch(
  handler: (request: Request) => Promise<Response>,
): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer(async (incoming, outgoing) => {
    const url = `http://127.0.0.1${incoming.url ?? "/"}`;
    const method = incoming.method ?? "GET";
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers))
      if (value !== undefined)
        headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const body =
      method === "GET" || method === "HEAD"
        ? undefined
        : await bodyText(incoming);
    const controller = new AbortController();
    outgoing.on("close", () => controller.abort());
    const response = await handler(
      new Request(url, { method, headers, body, signal: controller.signal }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) return outgoing.end();
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        outgoing.write(value);
      }
    } catch {
      // The client went away.
    }
    outgoing.end();
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, close: () => close(server) };
}

/** A session with its scene, driven as the kit would drive it. */
export type SceneTestSession = {
  session: AgentSession;
  /** The current scene's id. */
  sceneId(): string;
  /** Makes a call and returns its value; a refused call throws. */
  call(name: string, args?: JsonValue): Promise<JsonValue>;
  /** Sends input for the model and returns its turn id. */
  ask(name: string, data?: JsonValue): Promise<string>;
  /** The data of each push of this name, in order. */
  pushes(name: string): JsonValue[];
  /** A slot's newest value. */
  slot(name: string): JsonValue | undefined;
  /** Background work's newest status, by id. */
  jobs(): Map<string, JsonObject>;
  /** Tells the agent the scene is mounted and live, as the kit does once
   * per load. */
  ready(): Promise<void>;
  /** Answers the agent's requests of this name, as `kit.handle` does. */
  handle(
    name: string,
    fn: (data: JsonValue) => JsonValue | Promise<JsonValue>,
  ): void;
  /** Waits until `predicate` holds (10 s at most). */
  waitFor(predicate: () => boolean, what: string): Promise<void>;
  /** Waits for a turn to end. */
  turnEnded(turnId: string): Promise<void>;
  close(): Promise<void>;
};

/** Opens a session on an agent and waits for its scene. */
export async function openScene(baseUrl: string): Promise<SceneTestSession> {
  const session = await new AgentClient({ baseUrl }).createSession();
  await session.connect();
  const customs = (name: string) =>
    session.log.flatMap((event: AgentEvent) =>
      event.payload.type === "custom" && event.payload.name === name
        ? [event.payload.data]
        : [],
    );
  const sceneId = () => {
    let id = "";
    for (const event of session.log)
      if (event.payload.type === "setScene") id = event.payload.sceneId;
    return id;
  };
  const waitFor = async (predicate: () => boolean, what: string) => {
    const deadline = Date.now() + 10_000;
    while (!predicate()) {
      if (Date.now() >= deadline)
        throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  await waitFor(() => sceneId() !== "", "the scene");
  const handlers = new Map<
    string,
    (data: JsonValue) => JsonValue | Promise<JsonValue>
  >();
  const answered = new Set<string>();
  /** Answers each new request whose name has a handler. */
  const answer = async () => {
    for (const data of customs(KIT.request)) {
      const id = isRecord(data) ? readString(data.id) : undefined;
      const handler = isRecord(data)
        ? handlers.get(readString(data.name) ?? "")
        : undefined;
      if (!isRecord(data) || !id || !handler || answered.has(id)) continue;
      answered.add(id);
      let response: JsonObject;
      try {
        response = { id, ok: true, value: await handler(data.data ?? null) };
      } catch (error) {
        response = {
          id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
      await scene.call(KIT.respond, response);
    }
  };
  const poll = setInterval(() => void answer(), 10);
  const scene: SceneTestSession = {
    session,
    sceneId,
    async call(name, args = null) {
      const id = crypto.randomUUID();
      await session.custom(sceneId(), name, { id, args });
      let reply: JsonObject | undefined;
      await waitFor(() => {
        reply = customs(KIT.reply).find(
          (data): data is JsonObject => isRecord(data) && data.id === id,
        );
        return reply !== undefined;
      }, `the reply to ${name}`);
      if (reply?.ok !== true)
        throw new Error(readString(reply?.error) ?? `${name} failed`);
      return reply.value ?? null;
    },
    async ask(name, data = null) {
      const turnId = crypto.randomUUID();
      await session.custom(sceneId(), name, data, { turnId });
      return turnId;
    },
    pushes: customs,
    async ready() {
      await scene.call(KIT.ready, null);
    },
    handle(name, fn) {
      handlers.set(name, fn);
    },
    slot(name) {
      let value: JsonValue | undefined;
      for (const data of customs(KIT.slot))
        if (isRecord(data) && data.slot === name) value = data.value ?? null;
      return value;
    },
    jobs() {
      const jobs = new Map<string, JsonObject>();
      for (const data of customs(KIT.job)) {
        const id = isRecord(data) ? readString(data.id) : undefined;
        if (isRecord(data) && id !== undefined) jobs.set(id, data);
      }
      return jobs;
    },
    waitFor,
    turnEnded: (turnId) =>
      waitFor(
        () =>
          session.log.some(
            (event) =>
              event.payload.type === "turnEnd" &&
              event.payload.turnId === turnId,
          ),
        `the turn ${turnId}`,
      ),
    close: () => {
      clearInterval(poll);
      return session.close();
    },
  };
  return scene;
}
