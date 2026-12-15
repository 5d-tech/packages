// Unit tests for the tool loop: rounds are answered in order, the output
// tool ends the loop, and the round cap holds.

import { expect, test } from "bun:test";
import type { ChatMessage, PendingToolCall } from "../src/model.ts";
import {
  completeWithToolRounds,
  type ToolRoundReply,
} from "../src/tool-rounds.ts";

/** A scripted reply; `usable` says the agent parsed its output. */
type Scripted = ToolRoundReply & { usable: boolean };

/** A reply that calls `names`, one call each. A call to `perform` is a
 * usable output unless the name is written `perform!` (arguments that did
 * not parse). */
const reply = (...names: string[]): Scripted => ({
  usable: names.includes("perform"),
  calls: names.map((name, index) => ({
    callId: `c${index}`,
    name: name.replace("!", ""),
    args: undefined,
  })),
  echo:
    names.length > 0
      ? { role: "assistant", content: null, tool_calls: [] }
      : undefined,
});

/** Runs the loop over scripted replies and records what happened. */
async function run(replies: Scripted[], maxRounds = 3) {
  const asked: ChatMessage[][] = [];
  const answered: string[] = [];
  const last = await completeWithToolRounds({
    signal: new AbortController().signal,
    complete: async (messages) => {
      asked.push([...messages]);
      return replies.shift() ?? reply();
    },
    messages: [{ role: "user", content: "go" }],
    maxRounds,
    outputTool: "perform",
    isFinal: (last) => last.usable,
    answer: async (call: PendingToolCall) => {
      answered.push(call.name);
      return `result of ${call.name}`;
    },
  });
  return { last, asked, answered };
}

test("each call is answered, in order, and the model is asked again", async () => {
  const { asked, answered, last } = await run([
    reply("search", "list"),
    reply("perform"),
  ]);
  expect(answered).toEqual(["search", "list"]);
  expect(asked[1]?.slice(-2)).toEqual([
    { role: "tool", tool_call_id: "c0", content: "result of search" },
    { role: "tool", tool_call_id: "c1", content: "result of list" },
  ]);
  expect(last.calls[0]?.name).toBe("perform");
});

test("the output tool ends the loop even beside another call", async () => {
  const { asked, answered } = await run([reply("search", "perform")]);
  expect(asked).toHaveLength(1);
  expect(answered).toEqual([]);
});

test("an output that did not parse does not end the loop: the asks are answered", async () => {
  const { asked, answered, last } = await run([
    reply("search", "perform!"),
    reply("perform"),
  ]);
  expect(answered).toEqual(["search", "perform"]);
  expect(asked).toHaveLength(2);
  expect(last.usable).toBe(true);
});

test("a reply whose only call is the output tool ends the loop, usable or not", async () => {
  const { asked } = await run([reply("perform!")]);
  expect(asked).toHaveLength(1);
});

test("the round cap holds", async () => {
  const { asked } = await run(
    [reply("a"), reply("a"), reply("a"), reply("a"), reply("a")],
    2,
  );
  expect(asked).toHaveLength(3);
});
