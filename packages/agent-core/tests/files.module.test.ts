// The files() module: the agent folders are pulled before a turn and synced
// after it, on a host that keeps them, and left alone elsewhere.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentClient } from "@portal-protocol/core/v1";
import { connectPiRuntime, createAxeAgent, files } from "../src/pi/index.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import { scriptedModel } from "./scripted-model.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** Runs one turn with the files module and returns what it ran, in order. */
async function oneTurn(env: Record<string, string>, keptByHost = true) {
  const ran: string[] = [];
  const model = scriptedModel();
  const runtime = fakeRuntime({
    info: { config: keptByHost ? { files: {} } : {} },
  });
  const agent = createAxeAgent({
    name: "test",
    runtime: await connectPiRuntime({
      TOKENS_URL: `${model.url}/v1/`,
      AGRT_AUTH_TOKEN: "tok",
      RT_URL: runtime.url,
    }),
    cwd: mkdtempSync(join(tmpdir(), "axe-files-cwd-")),
    agentDir: mkdtempSync(join(tmpdir(), "axe-files-pi-")),
    modules: [
      files({
        env,
        pull: async () => void ran.push("pull"),
        sync: async () => void ran.push("sync"),
      }),
      {
        name: "witness",
        beforeTurn: async () => void ran.push("turn"),
      },
    ],
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch, idleTimeout: 60 });
  servers.push(runtime.server, model.server, server);
  const session = await new AgentClient({
    baseUrl: `http://localhost:${server.port}`,
  }).createSession();
  await session.promptAndWait("hello");
  await session.close();
  return ran;
}

test("with both folders, a turn is pulled before and synced after", async () => {
  expect(await oneTurn({ STATE_ROOT: "/s", FILES_ROOT: "/f" })).toEqual([
    "pull",
    "turn",
    "sync",
  ]);
});

test("without the folders, nothing is pulled or synced", async () => {
  expect(await oneTurn({})).toEqual(["turn"]);
});

test("when the host does not keep the folders, nothing is pulled or synced", async () => {
  expect(await oneTurn({ STATE_ROOT: "/s", FILES_ROOT: "/f" }, false)).toEqual([
    "turn",
  ]);
});
