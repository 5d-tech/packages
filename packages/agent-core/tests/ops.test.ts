// Ops: the bearer on every route but the card, the host's turn budgets,
// and Pi's compaction written as a Portal checkpoint that a rebuilt
// session starts from.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { AgentClient } from "@portal-protocol/core/v1";
import {
  type AxeModule,
  budgets,
  compaction,
  connectPiRuntime,
  createAxeAgent,
} from "../src/pi/index.ts";
import { type FakeRuntimeOptions, fakeRuntime } from "./fake-runtime.ts";
import { scriptedModel } from "./scripted-model.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

const weather: AxeModule = {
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
};

/** Serves an assembly on a fake runtime and a scripted model. */
async function serve(
  runtimeOptions: FakeRuntimeOptions,
  modules: AxeModule[],
  bearerToken?: string,
  model = scriptedModel(),
) {
  const runtime = fakeRuntime(runtimeOptions);
  const agent = createAxeAgent({
    name: "test",
    bearerToken,
    runtime: await connectPiRuntime({
      TOKENS_URL: `${model.url}/v1/`,
      AGRT_AUTH_TOKEN: "tok",
      RT_URL: runtime.url,
    }),
    cwd: mkdtempSync(join(tmpdir(), "axe-ops-cwd-")),
    agentDir: mkdtempSync(join(tmpdir(), "axe-ops-pi-")),
    modules,
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch, idleTimeout: 60 });
  servers.push(runtime.server, model.server, server);
  return { url: `http://localhost:${server.port}`, model, server };
}

test("with a bearer, every route but the card needs it", async () => {
  const { url } = await serve({}, [], "run-token-0123456789");
  expect((await fetch(`${url}/portal.v1`)).status).toBe(200);
  await expect(
    new AgentClient({ baseUrl: url }).createSession(),
  ).rejects.toThrow();
  const session = await new AgentClient({
    baseUrl: url,
    bearerToken: "run-token-0123456789",
  }).createSession();
  await session.close();
});

test("a turn stops at the host's round cap, with a notice", async () => {
  const { url, model } = await serve(
    { info: { config: { budgets: { maxSteps: 2 } } } },
    [budgets(), weather],
  );
  const session = await new AgentClient({ baseUrl: url }).createSession();
  const outcome = await session.promptAndWait("loop");
  const log = [...session.log];
  await session.close();

  expect(outcome.turnEnd.stopReason).toBe("endTurn");
  expect(model.requests).toHaveLength(2);
  expect(
    log.some(
      (e) =>
        e.payload.type === "notice" &&
        e.payload.kind === "budget" &&
        e.payload.message.includes("2-round cap"),
    ),
  ).toBe(true);
});

test("Pi's compaction becomes a checkpoint, and a rebuilt session starts from its summary", async () => {
  const info = {
    config: {
      models: {
        default: {
          type: "llm",
          id: "test/model",
          capabilities: [],
          contextWindow: 40_000,
        },
      },
    },
  };
  const first = await serve({ info }, [compaction()]);
  const session = await new AgentClient({ baseUrl: first.url }).createSession();
  const filler = "some log output\n".repeat(1_000);
  for (let turn = 0; turn < 9; turn++)
    await session.promptAndWait(`Turn ${turn} marker.\n${filler}`);
  const log = [...session.log];
  const checkpoint = log.find((e) => e.payload.type === "checkpoint");
  expect(
    checkpoint?.payload.type === "checkpoint" && checkpoint.payload.summary,
  ).toContain("SUMMARY of the early turns.");
  first.server.stop(true);

  const second = await serve({ info }, [compaction()]);
  const rebuilt = await new AgentClient({ baseUrl: second.url }).resumeSession(
    session.id,
    log,
  );
  await rebuilt.promptAndWait("And now?");
  await rebuilt.close();
  const sent = JSON.stringify(second.model.requests[0]?.messages);
  expect(sent).toContain("SUMMARY of the early turns.");
  expect(sent).not.toContain("Turn 0 marker.");
});
