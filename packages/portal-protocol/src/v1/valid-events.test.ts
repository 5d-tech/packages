// The server never writes a durable event that a client cannot read. A client
// reads the log in order, so one such event stops the whole session: a host's
// relay was stuck for days on one `unblocked` event with a bad result. The
// types do not prevent it, because a tool's result is often a cast.

import { describe, expect, spyOn, test } from "bun:test";
import { AgentClient, type AgentSession } from "./client.ts";
import { newTurnId } from "./ids.ts";
import {
  createAgentServer,
  InvalidEventError,
  type RunTurn,
} from "./server.ts";
import { type AgentEvent, contentText, textBlock } from "./types.ts";
import { parseAgentEvent, parseJsonText } from "./wire.ts";

/** An object that JSON cannot hold: it contains itself. */
function cycle() {
  const value = JSON.parse("{}");
  value.self = value;
  return value;
}

/** Sends one prompt and returns its `turnEnd`. */
async function prompt(
  session: AgentSession,
  text: string,
): Promise<AgentEvent> {
  const turnId = newTurnId();
  await session.sendCommand({
    type: "prompt",
    turnId,
    content: [textBlock(text)],
  });
  const deadline = Date.now() + 3000;
  for (;;) {
    const end = session.log.find(
      ({ payload }) => payload.type === "turnEnd" && payload.turnId === turnId,
    );
    if (end !== undefined) return end;
    if (Date.now() >= deadline) throw new Error("the turn did not end");
    await Bun.sleep(5);
  }
}

/** Runs one turn of `runTurn`, then a good turn, and returns both ends and the
 * log. Checks that every event of the log is readable, with no gap. */
async function turnThenGoodTurn(runTurn: RunTurn) {
  const agent = createAgentServer({
    name: "valid-events-test",
    capabilities: ["blocks"],
    runTurn: async (ctx) => {
      if (contentText(ctx.prompt) === "bad") return runTurn(ctx);
      ctx.message().end([textBlock("done")]);
      return undefined;
    },
  });
  const http = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://localhost:${http.port}`,
    });
    const session = await client.createSession();
    await session.connect();
    const end = await prompt(session, "bad");
    const next = await prompt(session, "good");
    const log = [...session.log];
    const openBlocks = agent.openBlocks(session.id);
    session.dispose();
    expect(log.map((event) => event.sequence)).toEqual(
      log.map((_, index) => index + 1),
    );
    for (const event of log)
      expect(
        parseAgentEvent(parseJsonText(JSON.stringify(event)) ?? null),
      ).toBeDefined();
    return { log, end: end.payload, next: next.payload, openBlocks };
  } finally {
    await http.stop(true);
  }
}

describe("an event that is not valid Portal is not written", () => {
  test.each<{ name: string; type: string; emit: RunTurn }>([
    {
      name: "a tool output that is text",
      type: "toolCall",
      emit: async (ctx) => {
        ctx.toolCall("read", {}).complete(JSON.parse('"text"'));
        return undefined;
      },
    },
    {
      name: "tool content with a text block of no text",
      type: "toolCall",
      emit: async (ctx) => {
        const call = ctx.toolCall("read", {});
        call.complete(undefined, JSON.parse('[{"type":"text"}]'));
        return undefined;
      },
    },
    {
      name: "a failed tool's output that is a list",
      type: "toolCall",
      emit: async (ctx) => {
        ctx.toolCall("read", {}).fail(JSON.parse("[]"));
        return undefined;
      },
    },
    {
      name: "a tool input that is text",
      type: "toolCall",
      emit: async (ctx) => {
        ctx.toolCall("read", JSON.parse('"text"'));
        return undefined;
      },
    },
    {
      name: "a notice of an unknown level",
      type: "notice",
      emit: async (ctx) => {
        ctx.notice("test", "hello", JSON.parse('"loud"'));
        return undefined;
      },
    },
  ])("$name fails the turn", async ({ emit, type }) => {
    let thrown: unknown;
    const seen = await turnThenGoodTurn(async (ctx) => {
      try {
        return await emit(ctx);
      } catch (error) {
        thrown = error;
        throw error;
      }
    });
    expect(thrown).toBeInstanceOf(InvalidEventError);
    expect(thrown).toMatchObject({ eventType: type });
    expect(seen.end).toMatchObject({ type: "turnEnd", stopReason: "error" });
    expect(seen.next).toMatchObject({ stopReason: "endTurn" });
    // Every call that started also ended.
    const calls = seen.log.flatMap(({ payload }) =>
      payload.type === "toolCall" ? [payload.status] : [],
    );
    expect(calls).toEqual(calls.length === 0 ? [] : ["pending", "failed"]);
  });

  test("a message with bad content closes with its streamed text", async () => {
    const seen = await turnThenGoodTurn(async (ctx) => {
      const message = ctx.message();
      message.text("streamed");
      message.end(JSON.parse('[{"type":"text"}]'));
      return undefined;
    });
    expect(seen.end).toMatchObject({ stopReason: "error" });
    expect(
      seen.log.find(({ payload }) => payload.type === "messageEnd")?.payload,
    ).toMatchObject({ content: [{ type: "text", text: "streamed" }] });
  });

  test.each([
    ["usage that is text", () => JSON.parse('{"usage":"many"}')],
    ["usage with a cycle", () => ({ usage: cycle() })],
  ])("a bad turn result (%s) still ends the turn, as an error", async (_name, result) => {
    const seen = await turnThenGoodTurn(async () => result());
    expect(seen.end).toMatchObject({
      stopReason: "error",
      error: { code: "turn-failed" },
    });
    expect(seen.next).toMatchObject({ stopReason: "endTurn" });
  });

  test("unblock keeps a good result, without what JSON leaves out", async () => {
    const result = JSON.parse('{"output":{"text":"sent"}}');
    result.output.toolkit = () => {};
    const seen = await turnThenGoodTurn(async (ctx) => {
      ctx.block("b1", "approval");
      ctx.unblock("b1", "completed", result);
      return undefined;
    });
    expect(
      seen.log.find(({ payload }) => payload.type === "unblocked")?.payload,
    ).toMatchObject({ result: { output: { text: "sent" } } });
  });

  test.each<[name: string, result: string | undefined]>([
    ["text", '"sent"'],
    ["null", "null"],
    ["output that is text", '{"output":"sent"}'],
    ["output that is null", '{"output":null}'],
    ["content that is not a list", '{"content":"sent"}'],
    ["a resource with no uri", '{"content":[{"type":"resource"}]}'],
    ["isError that is text", '{"isError":"no"}'],
    ["a cycle", undefined],
  ])("unblock with a bad result (%s) closes the block without it", async (_name, result) => {
    // Quiet: the server logs the refused result.
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const seen = await turnThenGoodTurn(async (ctx) => {
        ctx.toolCall("send_mail", {}).block("b1", "approval");
        ctx.unblock(
          "b1",
          "completed",
          result === undefined ? { output: cycle() } : JSON.parse(result),
        );
        return undefined;
      });
      expect(seen.openBlocks).toEqual([]);
      expect(seen.end).toMatchObject({ stopReason: "endTurn" });
      expect(
        seen.log.find(({ payload }) => payload.type === "unblocked")?.payload,
      ).toMatchObject({
        blockId: "b1",
        outcome: "completed",
        toolName: "send_mail",
        result: { content: [{ type: "text" }] },
      });
      expect(logged).toHaveBeenCalledTimes(1);
    } finally {
      logged.mockRestore();
    }
  });
});
