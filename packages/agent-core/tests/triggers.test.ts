// Turns the person did not start, on an assembly over real HTTP: a
// scheduled turn can end as `skipped`, a person's turn cannot, and the model
// is told who sent a trigger's prompt. A turn resumed with an unanswered
// question ends without the model.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import {
  interruptedQuestionNote,
  restoredQuestion,
} from "@portal-protocol/core/pi";
import {
  AgentClient,
  type AgentEvent,
  type Sender,
} from "@portal-protocol/core/v1";
import {
  connectPiRuntime,
  createAxeAgent,
  interaction,
  triggers,
} from "../src/pi/index.ts";
import { scriptedModel } from "./scripted-model.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** Serves an assembly with the interaction and trigger modules. */
async function serve(scheduled?: string) {
  const model = scriptedModel();
  const agent = createAxeAgent({
    name: "test",
    runtime: await connectPiRuntime({
      TOKENS_URL: `${model.url}/v1/`,
      AGRT_AUTH_TOKEN: "tok",
    }),
    cwd: mkdtempSync(join(tmpdir(), "axe-triggers-cwd-")),
    agentDir: mkdtempSync(join(tmpdir(), "axe-triggers-pi-")),
    modules: [interaction(), triggers({ scheduled })],
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch, idleTimeout: 60 });
  servers.push(model.server, server);
  return { url: `http://localhost:${server.port}`, requests: model.requests };
}

/** Runs one prompt in a new session, sent by `sender`. */
async function promptFrom(url: string, sender: Sender, text: string) {
  const session = await new AgentClient({ baseUrl: url }).createSession();
  const as = await new AgentClient({ baseUrl: url, sender }).resumeSession(
    session.id,
  );
  const outcome = await as.promptAndWait(text);
  const log = [...as.log];
  await session.close();
  return { ...outcome, log };
}

test("a scheduled turn with nothing new ends as skipped", async () => {
  const { url, requests } = await serve();
  const outcome = await promptFrom(
    url,
    { kind: "trigger", handle: "cron" },
    "skip",
  );
  expect(outcome.turnEnd.stopReason).toBe("skipped");
  // The model was told it works unattended.
  expect(JSON.stringify(requests[0])).toContain("scheduled background turn");
});

test("an agent replaces the instructions of a scheduled turn", async () => {
  const { url, requests } = await serve("Your own rules for a scheduled turn.");
  await promptFrom(url, { kind: "trigger", handle: "resume" }, "skip");
  const request = JSON.stringify(requests[0]);
  expect(request).toContain("Your own rules for a scheduled turn.");
  expect(request).not.toContain("scheduled background turn");
});

test("skip_turn refuses in the person's own turn", async () => {
  const { url } = await serve();
  const outcome = await promptFrom(url, { kind: "user" }, "skip");
  expect(outcome.turnEnd.stopReason).toBe("endTurn");
  const call = outcome.log.find(
    (e) => e.payload.type === "toolCall" && e.payload.status === "failed",
  );
  expect(JSON.stringify(call?.payload)).toContain("only a scheduled turn");
});

test("the model is told that a trigger, not the person, sent the prompt", async () => {
  const { url, requests } = await serve();
  await promptFrom(url, { kind: "trigger", handle: "webhook" }, "new order");
  const sent = JSON.stringify(requests[0]);
  expect(sent).toContain("started by a trigger (`webhook`)");
  expect(sent).toContain("new order");
});

test("a turn resumed with a question no one answered is found", () => {
  const asked: AgentEvent = {
    sessionId: "s",
    sequence: 1,
    correlationId: "q1",
    payload: { type: "request", turnId: "t1", kind: "question" },
  };
  const answered: AgentEvent = {
    sessionId: "s",
    sequence: 2,
    payload: {
      type: "echoCommand",
      command: { type: "respond", correlationId: "q1", decision: "yes" },
    },
  };
  expect(restoredQuestion([asked], "t1")).toBe(true);
  expect(restoredQuestion([asked, answered], "t1")).toBe(false);
  expect(restoredQuestion([asked], "t2")).toBe(false);
});

test("the turn after an interrupted question is told its message may answer it", () => {
  const history: AgentEvent[] = [
    {
      sessionId: "s",
      sequence: 1,
      payload: { type: "turnStart", turnId: "t1" },
    },
    {
      sessionId: "s",
      sequence: 2,
      correlationId: "q1",
      payload: {
        type: "request",
        turnId: "t1",
        kind: "question",
        payload: { question: 'Which "color"?' },
      },
    },
    {
      sessionId: "s",
      sequence: 3,
      payload: { type: "turnStart", turnId: "t2" },
    },
  ];
  expect(interruptedQuestionNote(history, "t2")).toContain(
    'Your question "Which \\"color\\"?" was interrupted',
  );
  expect(interruptedQuestionNote(history.slice(0, 2), "t1")).toBeUndefined();
});

test("a question cut off by a restart ends its turn with a notice, and the next turn is told", async () => {
  const model = scriptedModel();
  servers.push(model.server);
  const start = async () => {
    const agent = createAxeAgent({
      name: "test",
      runtime: await connectPiRuntime({
        TOKENS_URL: `${model.url}/v1/`,
        AGRT_AUTH_TOKEN: "tok",
      }),
      cwd: mkdtempSync(join(tmpdir(), "axe-question-cwd-")),
      agentDir: mkdtempSync(join(tmpdir(), "axe-question-pi-")),
      modules: [interaction()],
    });
    const server = Bun.serve({ port: 0, fetch: agent.fetch, idleTimeout: 60 });
    servers.push(server);
    return { server, url: `http://localhost:${server.port}` };
  };

  // The first process asks, and stops before the person answers.
  const first = await start();
  const asking = await new AgentClient({ baseUrl: first.url }).createSession();
  await asking.connect();
  void asking.promptAndWait("ask").catch(() => {});
  const deadline = Date.now() + 10_000;
  while (!asking.log.some((e) => e.payload.type === "request")) {
    if (Date.now() > deadline) throw new Error("no question was asked");
    await Bun.sleep(20);
  }
  const log = [...asking.log];
  first.server.stop(true);

  // The second process resumes the turn from the log: it ends at once.
  const second = await start();
  const session = await new AgentClient({
    baseUrl: second.url,
  }).resumeSession(asking.id, log);
  await session.connect();
  while (!session.log.some((e) => e.payload.type === "turnEnd"))
    await Bun.sleep(20);
  expect(
    session.log.some(
      (e) =>
        e.payload.type === "notice" &&
        e.payload.kind === "question_interrupted",
    ),
  ).toBe(true);

  await session.promptAndWait("red");
  expect(JSON.stringify(model.requests.at(-1))).toContain(
    'Your question \\"Which one?\\" was interrupted',
  );
  await session.close();
});

test("decline stops the turn even when the model called another tool with it", async () => {
  const model = scriptedModel();
  const agent = createAxeAgent({
    name: "test",
    runtime: await connectPiRuntime({
      TOKENS_URL: `${model.url}/v1/`,
      AGRT_AUTH_TOKEN: "tok",
    }),
    cwd: mkdtempSync(join(tmpdir(), "axe-decline-cwd-")),
    agentDir: mkdtempSync(join(tmpdir(), "axe-decline-pi-")),
    modules: [
      interaction(),
      {
        name: "weather",
        session: () => ({
          tools: [
            {
              name: "weather",
              label: "weather",
              description: "The weather.",
              parameters: Type.Object({}),
              execute: async () => ({
                content: [{ type: "text", text: "sunny" }],
                details: undefined,
              }),
            },
          ],
        }),
      },
    ],
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch, idleTimeout: 60 });
  servers.push(model.server, server);
  const session = await new AgentClient({
    baseUrl: `http://localhost:${server.port}`,
  }).createSession();
  const outcome = await session.promptAndWait("decline and weather");
  await session.close();

  expect(outcome.turnEnd.stopReason).toBe("declined");
  // No model request after the batch: the turn did not go on.
  expect(model.requests).toHaveLength(1);
});
