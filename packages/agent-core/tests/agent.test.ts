// Tests for the assembly (`createAxeAgent`): module order, the hooks only one
// module may give, hooks before a turn, and the Portal conformance suite
// against an assembly over real HTTP, on a scripted model.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  AgentClient,
  MemoryFileStore,
  runConformance,
} from "@portal-protocol/core/v1";
import { Type } from "typebox";
import {
  type AxeAgentOptions,
  type AxeModule,
  budgets,
  compaction,
  connectPiRuntime,
  context,
  createAxeAgent,
  files,
  interaction,
  modelFacts,
  models,
  redaction,
  runtimeTools,
  streamRetry,
  triggers,
  webFetch,
} from "../src/pi/index.ts";
import { fakeRuntime } from "./fake-runtime.ts";
import { type ModelRequest, scriptedModel } from "./scripted-model.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** A tool that answers with a fixed text. */
function fixedTool(name: string, answer = "sunny"): ToolDefinition {
  return {
    name,
    label: name,
    description: `The ${name} tool.`,
    parameters: Type.Object({}),
    execute: async () => ({
      content: [{ type: "text", text: answer }],
      details: undefined,
    }),
  };
}

/** A module that gives one tool and one extension, and notes its order. */
function orderedModule(name: string, loaded: string[]): AxeModule {
  return {
    name,
    session: () => ({
      tools: [fixedTool(`${name}_tool`)],
      extensions: [{ name, factory: () => void loaded.push(name) }],
    }),
  };
}

/** Serves an assembly on a scripted model and returns its base URL. */
async function serve(
  modules: AxeModule[],
  options: {
    serverTools?: string[];
    filesRoot?: string;
    runtimeUrl?: string;
  } = {},
) {
  const model = scriptedModel();
  servers.push(model.server);
  const env = new Map([
    ["TOKENS_URL", `${model.url}/v1/`],
    ["AGRT_AUTH_TOKEN", "tok"],
  ]);
  if (options.runtimeUrl !== undefined) env.set("RT_URL", options.runtimeUrl);
  const assembly: AxeAgentOptions = {
    name: "test",
    runtime: await connectPiRuntime(Object.fromEntries(env)),
    systemPrompt: "You are a test agent.",
    cwd: mkdtempSync(join(tmpdir(), "axe-agent-cwd-")),
    agentDir: mkdtempSync(join(tmpdir(), "axe-agent-pi-")),
    serverTools: options.serverTools,
    modules,
  };
  if (options.filesRoot !== undefined) {
    assembly.filesRoot = options.filesRoot;
    assembly.files = { store: new MemoryFileStore() };
  }
  const agent = createAxeAgent(assembly);
  const server = Bun.serve({ port: 0, fetch: agent.fetch, idleTimeout: 60 });
  servers.push(server);
  return { url: `http://localhost:${server.port}`, requests: model.requests };
}

/** The tool names of a model request, in order. */
function toolNames(request: ModelRequest | undefined): string[] {
  return (request?.tools ?? []).map((tool) => tool.function.name);
}

test("extensions load and tools follow in module order, after Pi's and the kept server tools", async () => {
  const loaded: string[] = [];
  const { url, requests } = await serve(
    [orderedModule("first", loaded), orderedModule("second", loaded)],
    { serverTools: ["show_html"] },
  );
  const session = await new AgentClient({ baseUrl: url }).createSession();
  await session.promptAndWait("hello");
  await session.close();

  expect(loaded).toEqual(["first", "second"]);
  expect(toolNames(requests[0])).toEqual([
    "read",
    "bash",
    "edit",
    "write",
    "show_html",
    "first_tool",
    "second_tool",
  ]);
});

test("the system prompt is the agent's, after Pi's own", async () => {
  const { url, requests } = await serve([]);
  const session = await new AgentClient({ baseUrl: url }).createSession();
  await session.promptAndWait("hello");
  await session.close();

  const system = requests[0]?.messages.find((m) => m.role === "system");
  expect(JSON.stringify(system?.content)).toContain("You are a test agent.");
});

test("an assembly refuses two modules with one name, or one server hook given twice", async () => {
  const runtime = await connectPiRuntime({
    TOKENS_URL: "http://broker.test/v1/",
    AGRT_AUTH_TOKEN: "tok",
  });
  const base = { name: "test", runtime, cwd: tmpdir(), agentDir: tmpdir() };
  expect(() =>
    createAxeAgent({ ...base, modules: [{ name: "a" }, { name: "a" }] }),
  ).toThrow('two modules are named "a"');
  const opening = async () => {};
  expect(() =>
    createAxeAgent({
      ...base,
      modules: [
        { name: "a", opening },
        { name: "b", opening },
      ],
    }),
  ).toThrow("only one module may give opening; a and b both do");
});

test("a tool given by two modules fails the session", async () => {
  const tool = { name: "same", session: () => ({ tools: [fixedTool("x")] }) };
  const { url } = await serve([tool, { ...tool, name: "other" }]);
  const session = await new AgentClient({ baseUrl: url }).createSession();
  const outcome = await session.promptAndWait("hello");
  await session.close();

  expect(outcome.turnEnd.stopReason).toBe("error");
});

test("hooks before a turn run in order, and one that fails does not stop the next", async () => {
  const ran: string[] = [];
  const errors: string[] = [];
  const log = console.error;
  console.error = (line: string) => errors.push(line);
  try {
    const { url } = await serve([
      {
        name: "breaks",
        beforeTurn: async () => {
          ran.push("breaks");
          throw new Error("down");
        },
      },
      { name: "after", beforeTurn: async () => void ran.push("after") },
    ]);
    const session = await new AgentClient({ baseUrl: url }).createSession();
    const outcome = await session.promptAndWait("hello");
    await session.close();

    expect(outcome.turnEnd.stopReason).toBe("endTurn");
  } finally {
    console.error = log;
  }
  expect(ran).toEqual(["breaks", "after"]);
  expect(
    errors.some((line) => line.includes("breaks: beforeTurn failed: down")),
  ).toBe(true);
});

test("a tool the runtime adds between turns is in the next turn's request", async () => {
  let granted = false;
  const runtime = fakeRuntime({
    moreTools: () =>
      granted
        ? [
            {
              name: "schedule_resume",
              description: "Resume this chat later.",
              inputSchema: { type: "object", properties: {} },
            },
          ]
        : [],
  });
  servers.push(runtime.server);
  const { url, requests } = await serve([runtimeTools()], {
    runtimeUrl: runtime.url,
  });
  const session = await new AgentClient({ baseUrl: url }).createSession();
  await session.promptAndWait("hello");
  const remind = (names: string[]) =>
    names.some((name) => name.endsWith("schedule_resume"));
  expect(remind(toolNames(requests.at(-1)))).toBe(false);

  granted = true;
  await session.promptAndWait("hello again");
  expect(remind(toolNames(requests.at(-1)))).toBe(true);

  granted = false;
  await session.promptAndWait("and again");
  expect(remind(toolNames(requests.at(-1)))).toBe(false);
  await session.close();
});

test("an assembly with every module passes the whole Portal conformance suite", async () => {
  const filesRoot = mkdtempSync(join(tmpdir(), "axe-agent-files-"));
  writeFileSync(join(filesRoot, "report.txt"), "the report");
  // A decision alias and an image alias, so models() gives decide and
  // generate_image; a token in the weather, so redaction() has something to
  // scrub.
  const token = "tok-0123456789abcdef";
  const runtime = fakeRuntime({
    memories: ["likes tea"],
    info: {
      config: {
        models: {
          default: { type: "llm", id: "test/model", capabilities: [] },
          triage: { type: "systemone", available: true, id: "jev" },
          art: {
            type: "image",
            available: true,
            id: "test/image-model",
            requestSchemas: {
              "images/generations": {
                type: "object",
                required: ["model", "prompt"],
                additionalProperties: false,
                properties: {
                  model: { const: "art" },
                  prompt: { type: "string" },
                  size: { enum: ["auto", "1024x1024"] },
                },
              },
            },
          },
        },
      },
    },
  });
  servers.push(runtime.server);
  const { url, requests } = await serve(
    [
      modelFacts(),
      runtimeTools(),
      streamRetry(),
      interaction(),
      triggers(),
      context({ env: {} }),
      models(),
      files({ env: {} }),
      redaction({ env: { AGRT_AUTH_TOKEN: token } }),
      webFetch(),
      budgets(),
      compaction(),
      {
        name: "weather",
        session: () => ({ tools: [fixedTool("weather", `sunny ${token}`)] }),
      },
    ],
    { filesRoot, runtimeUrl: runtime.url },
  );
  const report = await runConformance({
    baseUrl: url,
    streamPrompt: "echo conformance",
    longPrompt: "slow",
    toolPrompt: "tool weather",
    elicitPrompt: "ask",
    declinePrompt: "decline",
    artifactPrompt: "attach",
    thinkingPrompt: "think",
    scenePrompt: "scene",
  });
  expect(report.results.filter((result) => result.status !== "pass")).toEqual(
    [],
  );
  expect(toolNames(requests[0])).toContain("decide");
  // The image tool is offered with the alias's own fields as parameters.
  expect(toolNames(requests[0])).toContain("generate_image");
  expect(JSON.stringify(requests[0])).toContain('"enum":["auto","1024x1024"]');
  expect(JSON.stringify(requests)).not.toContain(token);
}, 60_000);
