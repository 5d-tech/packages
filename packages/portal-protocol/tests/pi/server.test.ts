// Serves a real Pi session over real HTTP, against a fake model: the
// Portal side (turns, usage, rebuild from the log, steering) and Pi's own
// compaction run unchanged.

import { afterEach, describe, expect, test } from "bun:test";
import { AgentClient } from "@portal-protocol/core/v1";
import type {
  CheckpointRequest,
  CheckpointWrite,
  PiSessionRequest,
} from "../../src/pi/index.ts";
import { fakeBroker, type ModelStep, stopFakes } from "./fake-broker.ts";
import { nth, startServer, userTexts } from "./helpers.ts";

afterEach(stopFakes);

describe("createPiAgentServer", () => {
  test("advertises events hydration", async () => {
    const broker = fakeBroker(() => ({ text: "hi" }));
    const baseUrl = await startServer(broker.url);
    const card = await new AgentClient({ baseUrl }).card();
    expect(card.agent.name).toBe("test-agent");
    expect(card.endpoint.sessions.hydration).toBe("events");
  });

  test("copies only the declared card facts: an extra key cannot change hydration", async () => {
    const broker = fakeBroker(() => ({ text: "hi" }));
    // A shared object can hold more keys than the type names.
    const facts = { displayName: "Test Agent", hydration: "none" as const };
    const baseUrl = await startServer(broker.url, { card: facts });
    const card = await new AgentClient({ baseUrl }).card();
    expect(card.agent.displayName).toBe("Test Agent");
    expect(card.endpoint.sessions.hydration).toBe("events");
  });

  test("keeps the conversation across turns and reports usage", async () => {
    const broker = fakeBroker((_, index) => ({ text: `Reply ${index + 1}` }));
    const baseUrl = await startServer(broker.url);
    const session = await new AgentClient({ baseUrl }).createSession();

    const first = await session.promptAndWait("First");
    expect(first.text).toBe("Reply 1");
    expect(first.turnEnd.usage).toEqual({ inputTokens: 100, outputTokens: 10 });
    expect((await session.promptAndWait("Second")).text).toBe("Reply 2");
    expect(userTexts(nth(broker.requests, 1))).toEqual(["First", "Second"]);
  });

  test("reports a Pi tool call as a completed tool event", async () => {
    const broker = fakeBroker((_, index) =>
      index === 0
        ? { toolCall: { name: "bash", arguments: { command: "echo hi" } } }
        : { text: "done" },
    );
    const baseUrl = await startServer(broker.url);
    const session = await new AgentClient({ baseUrl }).createSession();

    await session.promptAndWait("Run it.");

    const calls = session.log.flatMap((event) =>
      event.payload.type === "toolCall" && event.payload.status === "completed"
        ? [event.payload]
        : [],
    );
    expect(calls.map((call) => call.toolName)).toEqual(["bash"]);
    expect(JSON.stringify(calls[0]?.content)).toContain("hi");
  });

  test("rebuilds a session it does not hold from the Portal log", async () => {
    const broker = fakeBroker((_, index) => ({ text: `Reply ${index + 1}` }));
    const first = await startServer(broker.url);
    const session = await new AgentClient({ baseUrl: first }).createSession();
    await session.promptAndWait("Remember the word teapot.");

    // A second process, as after a restart, adopts the same log.
    const second = await startServer(broker.url);
    const resumed = await new AgentClient({ baseUrl: second }).resumeSession(
      session.id,
      session.log,
    );
    expect((await resumed.promptAndWait("What was the word?")).text).toBe(
      "Reply 2",
    );

    const request = nth(broker.requests, 1);
    expect(userTexts(request)).toEqual([
      "Remember the word teapot.",
      "What was the word?",
    ]);
    expect(request.messages.some((m) => m.role === "assistant")).toBe(true);
  });

  const steerCases: [string, ModelStep][] = [
    [
      "after a tool call",
      { toolCall: { name: "read", arguments: { path: "missing.txt" } } },
    ],
    ["after a final answer", { text: "First answer" }],
  ];
  test.each(
    steerCases,
  )("takes a steer that arrives mid-turn %s", async (_, firstStep) => {
    let release = () => {};
    const steered = new Promise<void>((resolve) => {
      release = resolve;
    });
    const broker = fakeBroker(async (_, index) => {
      if (index > 0) return { text: "done" };
      await steered;
      return firstStep;
    });
    const baseUrl = await startServer(broker.url);
    const session = await new AgentClient({ baseUrl }).createSession();

    const turnId = crypto.randomUUID();
    const turn = (async () => {
      for await (const _ of session.prompt("Start", { turnId })) {
      }
    })();
    while (broker.requests.length === 0) await Bun.sleep(5);
    await session.steer(turnId, "Also mention tea.");
    release();
    await turn;

    expect(userTexts(nth(broker.requests, -1))).toEqual([
      "Start",
      "Also mention tea.",
    ]);
  });

  test("runs beforeTurn before each turn, and the next request uses what it set", async () => {
    const broker = fakeBroker(() => ({ text: "ok" }));
    let turns = 0;
    const baseUrl = await startServer(broker.url, {
      beforeTurn: async (model) => {
        turns++;
        // A host switched the model: its output limit changed.
        if (turns === 2) model.maxTokens = 1_234;
        if (turns === 3) throw new Error("rt://info is down");
      },
    });
    const session = await new AgentClient({ baseUrl }).createSession();

    for (const prompt of ["One", "Two", "Three"])
      expect((await session.promptAndWait(prompt)).text).toBe("ok");

    const limits = broker.requests.map(
      (request) => request.max_completion_tokens ?? request.max_tokens,
    );
    expect(turns).toBe(3);
    expect(limits).toEqual([2_000, 1_234, 1_234]);
  });

  test("compacts with Pi's defaults when the context fills up", async () => {
    const broker = fakeBroker((request) => {
      const prompt = JSON.stringify(request.messages);
      if (prompt.includes("summar"))
        return { text: "SUMMARY of the early turns." };
      // Report the prompt size the way a provider would, about 4 bytes a token.
      return { text: "Noted.", promptTokens: Math.ceil(prompt.length / 4) };
    });
    const baseUrl = await startServer(broker.url, { contextWindow: 40_000 });
    const session = await new AgentClient({ baseUrl }).createSession();

    const filler = "some log output\n".repeat(1_000);
    for (let turn = 0; turn < 8; turn++) {
      await session.promptAndWait(`Turn ${turn} marker.\n${filler}`);
    }

    const last = JSON.stringify(broker.requests.at(-1)?.messages);
    expect(last).toContain("SUMMARY of the early turns.");
    expect(last).not.toContain("Turn 0 marker.");
    expect(last).toContain("Turn 7 marker.");
    expect(session.log.some((event) => event.payload.type === "notice")).toBe(
      true,
    );
  });

  test("writes a checkpoint when asked, and a cut-seed resume starts from it", async () => {
    const broker = fakeBroker((): ModelStep => ({ text: "ok" }));
    const checkpoint = ({
      turnsSince,
    }: CheckpointRequest): CheckpointWrite | undefined =>
      turnsSince >= 2
        ? { summary: "They counted to two.", harness: { counted: 2 } }
        : undefined;
    const first = await new AgentClient({
      baseUrl: await startServer(broker.url, { checkpoint }),
    }).createSession();
    await first.promptAndWait("One.");
    await first.promptAndWait("Two.");
    await first.promptAndWait("Three.");

    const written = first.log.filter((e) => e.payload.type === "checkpoint");
    expect(written).toHaveLength(1);
    const through =
      written[0]?.payload.type === "checkpoint"
        ? written[0].payload.throughSequence
        : 0;

    // Resume with only what the checkpoint does not cover.
    const seen: PiSessionRequest[] = [];
    const resumed = await new AgentClient({
      baseUrl: await startServer(broker.url, {
        checkpoint,
        onSession: (request) => seen.push(request),
      }),
    }).resumeSession(
      first.id,
      first.log.filter(
        (e) => (e.sequence ?? 0) > through || e.payload.type === "checkpoint",
      ),
      { coveredPrefix: "omitted", lastSequence: first.log.at(-1)?.sequence },
    );
    await resumed.promptAndWait("Four.");

    expect(seen[0]?.checkpoint?.harness).toEqual({ counted: 2 });
    const texts = userTexts(nth(broker.requests, -1));
    expect(texts.join("\n")).toContain("They counted to two.");
    expect(texts).not.toContain("One.");
    expect(texts).toContain("Three.");
    expect(texts).toContain("Four.");
  });
});
