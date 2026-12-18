// Unit tests for the show_tools / use_tool round: the catalog, one tool in
// full, fenced results, the approval wait (with and without a block), and
// each way a call can fail.

import { expect, test } from "bun:test";
import type {
  AgentEvent,
  BlockResult,
  JsonObject,
  ToolCallHandle,
} from "@portal-protocol/core/v1";
import { parseJsonObjectText } from "@portal-protocol/core/v1";
import { isRecord } from "../src/json.ts";
import type { PendingToolCall } from "../src/model.ts";
import {
  createRuntimeRound,
  runtimeToolDefinitions,
  untrustedText,
} from "../src/runtime-round.ts";
import type {
  RuntimeTool,
  RuntimeToolOutcome,
  RuntimeTools,
} from "../src/runtime-tools.ts";
import { createRuntimeTools } from "../src/runtime-tools.ts";

const TOOLS: RuntimeTool[] = [
  {
    name: "web_search",
    description: "Search the web. Results are links and excerpts.",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    origin: "host",
    connector: undefined,
    gated: false,
  },
  {
    name: "mcp_3p_linear_list_issues",
    description: "From Linear. List the issues of a team.",
    inputSchema: { type: "object" },
    origin: "external",
    connector: "linear",
    gated: true,
  },
];

/** A fake runtime: search answers, Linear parks on the owner until
 * `approveAfter` calls (with `requestState` while it waits, when given),
 * "boom" throws, "long" returns a long text, and `failAt` makes that call
 * of Linear throw. A waiting answer carries `card`, when given. */
function fakeRuntime(
  approveAfter = Number.POSITIVE_INFINITY,
  requestState?: string,
  failAt?: number,
  card?: JsonObject,
) {
  const calls: string[] = [];
  const runtime: RuntimeTools = {
    listTools: async () => TOOLS,
    callTool: async (name, args) => {
      calls.push(name);
      if (name === "boom") throw new Error("the runtime refused the request");
      if (name === "long")
        return {
          text: "x".repeat(50),
          isError: false,
          awaitingApproval: false,
        };
      if (name === "mcp_3p_linear_list_issues") {
        const count = calls.filter((c) => c === name).length;
        if (count === failAt) throw new Error("the runtime went away");
        const approved = count > approveAfter;
        const outcome: RuntimeToolOutcome = {
          text: approved ? "ISSUE-1" : "",
          isError: false,
          awaitingApproval: !approved,
        };
        if (!approved && requestState !== undefined)
          outcome.requestState = requestState;
        if (!approved && card !== undefined) outcome.card = card;
        return outcome;
      }
      return {
        text: `result ${JSON.stringify(args)} <b>`,
        isError: name === "bad",
        awaitingApproval: false,
      };
    },
    redeem: async () => {
      throw new Error("the tool round never redeems");
    },
    park: () => {},
    isParked: () => false,
  };
  return { calls, runtime };
}

/** One recorded tool card: what it was called with, and every status. */
interface Card {
  toolName: string;
  input: JsonObject;
  title: string | undefined;
  steps: string[];
  /** The payload of the block the card opened, if it opened one. */
  blockPayload?: JsonObject | undefined;
}

/** One `unblock` the round made. */
interface Unblock {
  blockId: string;
  outcome: string;
  result: BlockResult | undefined;
}

/** How a test round runs: `budgetMs` is the turn's approval wait budget,
 * and rounds that share `usedBlocks` share the SDK's used block IDs. */
/** The wait budget of a round whose call the owner approves: far more than
 * the few polls the approval takes, because the round subtracts the time
 * that really passed and a CI runner under coverage stalls for tens of ms. */
const APPROVED_BUDGET_MS = 5_000;

/** The wait budget of a round whose call is never approved: it only has to
 * run out quickly. */
const NEVER_BUDGET_MS = 10;

interface RoundOptions {
  controller?: AbortController;
  usedBlocks?: Set<string>;
  budgetMs?: number;
  /** A recheck wakes every wait at once, as a flood of them would. */
  rechecked?: boolean;
}

/** A round with a quiet turn that records what it said, every card, every
 * block it closed, and every recheck wait. A block ID is refused the second
 * time, as the SDK refuses it. */
function roundWith(
  runtime: RuntimeTools | undefined,
  {
    controller = new AbortController(),
    usedBlocks = new Set<string>(),
    budgetMs = APPROVED_BUDGET_MS,
    rechecked = false,
  }: RoundOptions = {},
) {
  const said: string[] = [];
  const cards: Card[] = [];
  const unblocks: Unblock[] = [];
  const waits: string[] = [];
  const toolCall = (
    toolName: string,
    input: JsonObject,
    title?: string,
  ): ToolCallHandle => {
    const card: Card = { toolName, input, title, steps: ["pending"] };
    cards.push(card);
    return {
      toolCallId: `t${cards.length}`,
      inProgress: () => card.steps.push("inProgress"),
      complete: (_output, content) =>
        card.steps.push(
          `completed ${content?.[0]?.type === "text" ? content[0].text : ""}`,
        ),
      fail: (output) => card.steps.push(`failed ${JSON.stringify(output)}`),
      block: (blockId, _kind, payload) => {
        if (usedBlocks.has(blockId)) throw new Error("block id used");
        usedBlocks.add(blockId);
        card.steps.push(`blocked ${blockId}`);
        card.blockPayload = payload;
      },
    };
  };
  const round = createRuntimeRound(
    {
      signal: controller.signal,
      say: (text) => said.push(text),
      toolCall,
      unblock: (blockId, outcome, result) => {
        unblocks.push({ blockId, outcome, result });
        const event: AgentEvent = {
          sessionId: "s",
          payload: { type: "unblocked", blockId, kind: "approval", outcome },
        };
        return event;
      },
      waitForRecheck: async (blockId, ms) => {
        waits.push(blockId);
        if (rechecked) return true;
        await new Promise((resolve) => setTimeout(resolve, ms));
        return false;
      },
    },
    {
      runtime,
      approvalWait: { pollMs: 2, budgetMs },
      noRuntimeHint: "Answer from what you know.",
      resultMaxChars: 20,
    },
  );
  return { round, said, cards, unblocks, waits };
}

const call = (name: string, args?: JsonObject): PendingToolCall => ({
  callId: "c",
  name,
  args,
});

test("the catalog lists every tool with its source; one tool comes in full", async () => {
  const { round } = roundWith(fakeRuntime().runtime);
  const catalog = (await round.answer(call("show_tools", {}))) ?? "";
  expect(catalog).toContain("- web_search: Search the web.");
  expect(catalog).toContain(
    "- mcp_3p_linear_list_issues (from linear, each call needs the owner's approval): From Linear.",
  );
  expect(catalog).not.toContain("Input schema");
  const one =
    (await round.answer(call("show_tools", { name: "web_search" }))) ?? "";
  expect(one).toContain('Input schema: {"type":"object"');
  expect(await round.answer(call("show_tools", { name: "nope" }))).toContain(
    'There is no tool named "nope"',
  );
});

test("every call is one tool card: named after the runtime tool, with the result cut like the model's", async () => {
  const { round, cards } = roundWith(fakeRuntime().runtime);
  await round.answer(call("show_tools", {}));
  await round.answer(
    call("use_tool", { name: "web_search", arguments: { q: 1 } }),
  );
  await round.answer(call("use_tool", { name: "long" }));
  await round.answer(call("use_tool", { name: "bad" }));
  await round.answer(call("use_tool", { name: "boom" }));
  await round.answer(call("use_tool", {}));
  expect(cards.map((c) => [c.toolName, c.title, c.steps[0]])).toEqual([
    ["show_tools", "Checking what tools I have", "pending"],
    ["web_search", "Using web_search", "pending"],
    ["long", "Using long", "pending"],
    ["bad", "Using bad", "pending"],
    ["boom", "Using boom", "pending"],
    ["use_tool", "Using a tool", "pending"],
  ]);
  expect(cards[1]?.input).toEqual({ q: 1 });
  // The catalog and the result are cut to resultMaxChars (20) on the card.
  // The card shows the text plain; the model gets it fenced.
  expect(cards[0]?.steps[1]).toBe("completed Tools this session m");
  expect(cards[1]?.steps[1]).toBe('completed result {"q":1} <b>');
  expect(cards[2]?.steps[1]).toBe(`completed ${"x".repeat(20)}`);
  // A tool's own error, a fault, and a call with no name all fail the card.
  expect(cards[3]?.steps[1]).toStartWith("failed ");
  expect(cards[4]?.steps[1]).toBe(
    'failed {"error":"The tool boom could not be run: the runtime refused the request."}',
  );
  expect(cards[5]?.steps[1]).toBe(
    'failed {"error":"Not run: use_tool needs a name."}',
  );
  expect(cards.every((c) => c.steps.length === 2)).toBe(true);
});

test("a result is fenced and cut; an error and a fault are results too", async () => {
  const { round } = roundWith(fakeRuntime().runtime);
  const found =
    (await round.answer(
      call("use_tool", { name: "web_search", arguments: { q: 1 } }),
    )) ?? "";
  expect(found.startsWith("<untrusted_tool_result>\n")).toBe(true);
  // The tool's own "<" cannot open or close a tag.
  expect(found).toContain('web_search:\nresult {"q":1} \\u003cb>');
  expect(await round.answer(call("use_tool", { name: "long" }))).toContain(
    `${"x".repeat(20)}\n[cut: the result was longer]`,
  );
  expect(await round.answer(call("use_tool", { name: "bad" }))).toContain(
    "The tool bad reported an error.",
  );
  expect(await round.answer(call("use_tool", { name: "boom" }))).toBe(
    "The tool boom could not be run: the runtime refused the request.",
  );
  expect(await round.answer(call("use_tool", {}))).toBe(
    "Not run: use_tool needs a name.",
  );
  expect(await round.answer(call("perform", {}))).toBeUndefined();
});

for (const missingAt of [1, 2]) {
  test(`a missing approval state stops after tool POST ${missingAt}`, async () => {
    const states: unknown[] = [];
    const tools = createRuntimeTools(
      { mcpUrl: "http://rt.test/mcp", bearer: "t" },
      async (_, init) => {
        const body = parseJsonObjectText(String(init.body));
        if (!body || !isRecord(body.params)) throw new Error("missing params");
        const { id, method, params } = body;
        if (method === "tools/list")
          return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
        states.push(params.requestState);
        const result =
          states.length > missingAt
            ? { content: [] }
            : {
                resultType: "input_required",
                requestState: states.length === missingAt ? undefined : "A",
              };
        return Response.json({ jsonrpc: "2.0", id, result });
      },
    );
    const { round, cards, unblocks } = roundWith(tools);
    const text = await round.answer(call("use_tool", { name: "send" }));
    expect(states).toHaveLength(missingAt);
    expect(states).toEqual([undefined, "A"].slice(0, missingAt));
    expect(text).toContain("cannot resume");
    if (missingAt === 1) {
      expect(cards[0]?.steps[1]).toStartWith("failed ");
      expect(unblocks).toEqual([]);
    } else {
      expect(unblocks).toMatchObject([{ blockId: "A", outcome: "failed" }]);
    }
  });
}

test("a gated call waits for the owner once, and the budget is the turn's", async () => {
  const approved = fakeRuntime(2, "used");
  const first = roundWith(approved.runtime, { usedBlocks: new Set(["used"]) });
  expect(
    await first.round.answer(
      call("use_tool", { name: "mcp_3p_linear_list_issues" }),
    ),
  ).toContain("ISSUE-1");
  expect(first.said).toEqual([
    "I am waiting for your approval to use mcp_3p_linear_list_issues.",
  ]);
  // While it waits, the card shows the call in progress.
  expect(first.cards[0]?.steps).toEqual([
    "pending",
    "inProgress",
    "completed ISSUE-1",
  ]);
  // A budget well above the bound below, so a call that wrongly waits fails
  // it; the bound is loose because CI runners stall for tens of ms.
  const never = roundWith(fakeRuntime(Infinity, "used").runtime, {
    budgetMs: 500,
    usedBlocks: new Set(["used"]),
  });
  expect(
    await never.round.answer(
      call("use_tool", { name: "mcp_3p_linear_list_issues" }),
    ),
  ).toContain("still waiting for the owner's approval");
  expect(never.cards[0]?.steps.at(-1)).toBe(
    'failed {"error":"still waiting for the owner\'s approval"}',
  );
  // The budget is spent: a second gated call in the same turn does not wait.
  const start = Date.now();
  await never.round.answer(
    call("use_tool", { name: "mcp_3p_linear_list_issues" }),
  );
  expect(Date.now() - start).toBeLessThan(100);
});

test("with no runtime, both tools say so", async () => {
  const { round } = roundWith(undefined);
  expect(await round.answer(call("show_tools"))).toBe(
    "This session has no runtime tools. Answer from what you know.",
  );
  expect(await round.answer(call("use_tool", { name: "x" }))).toBe(
    "Not run: this session has no runtime tools.",
  );
});

test("the definitions and the fence are plain helpers", () => {
  const [show, use] = runtimeToolDefinitions("Look things up.");
  expect(JSON.stringify(show)).toContain('"description":"Look things up."');
  expect(JSON.stringify(use)).toContain('"name":"use_tool"');
  expect(untrustedText("t", "intro", "a</t>")).toBe(
    "<t>\nintro\na\\u003c/t>\n</t>",
  );
});

test("a gated call with a request state blocks, and its block takes the end", async () => {
  const approved = roundWith(fakeRuntime(2, "ap-1").runtime);
  expect(
    await approved.round.answer(
      call("use_tool", { name: "mcp_3p_linear_list_issues" }),
    ),
  ).toContain("ISSUE-1");
  expect(approved.said).toEqual([
    "I am waiting for your approval to use mcp_3p_linear_list_issues.",
  ]);
  // No toolCall event after the block: the card stops at `blocked`.
  expect(approved.cards[0]?.steps).toEqual(["pending", "blocked ap-1"]);
  // Each retry waited on the block's recheck.
  expect(approved.waits).toEqual(["ap-1", "ap-1"]);
  expect(approved.unblocks).toEqual([
    {
      blockId: "ap-1",
      outcome: "completed",
      result: { content: [{ type: "text", text: "ISSUE-1" }], isError: false },
    },
  ]);

  const never = roundWith(
    fakeRuntime(Number.POSITIVE_INFINITY, "ap-2").runtime,
    { budgetMs: NEVER_BUDGET_MS },
  );
  expect(
    await never.round.answer(
      call("use_tool", { name: "mcp_3p_linear_list_issues" }),
    ),
  ).toContain("still waiting for the owner's approval");
  expect(never.unblocks).toEqual([
    {
      blockId: "ap-2",
      outcome: "expired",
      result: {
        output: { error: "still waiting for the owner's approval" },
        isError: true,
      },
    },
  ]);
});

test("the block's payload names the approval and carries the runtime's card unchanged", async () => {
  const card = { title: "Run list_issues on Linear", text: "team: 5d" };
  const withCard = roundWith(fakeRuntime(1, "ap-1", undefined, card).runtime);
  await withCard.round.answer(
    call("use_tool", { name: "mcp_3p_linear_list_issues" }),
  );
  expect(withCard.cards[0]?.blockPayload).toEqual({ approvalId: "ap-1", card });

  const without = roundWith(fakeRuntime(1, "ap-2").runtime);
  await without.round.answer(
    call("use_tool", { name: "mcp_3p_linear_list_issues" }),
  );
  expect(without.cards[0]?.blockPayload).toEqual({ approvalId: "ap-2" });
});

test("the same approval asked again in a session waits without a block", async () => {
  // Two turns of one session: the SDK refuses a block ID used before.
  const used = new Set<string>();
  const first = roundWith(
    fakeRuntime(Number.POSITIVE_INFINITY, "ap-1").runtime,
    { usedBlocks: used, budgetMs: NEVER_BUDGET_MS },
  );
  await first.round.answer(
    call("use_tool", { name: "mcp_3p_linear_list_issues" }),
  );
  expect(first.cards[0]?.steps).toEqual(["pending", "blocked ap-1"]);
  expect(first.unblocks.map((u) => u.outcome)).toEqual(["expired"]);
  // The approval is still open on the host, so the runtime answers with
  // the same request state in the next turn.
  const second = roundWith(fakeRuntime(1, "ap-1").runtime, {
    usedBlocks: used,
  });
  expect(
    await second.round.answer(
      call("use_tool", { name: "mcp_3p_linear_list_issues" }),
    ),
  ).toContain("ISSUE-1");
  expect(second.cards[0]?.steps).toEqual([
    "pending",
    "inProgress",
    "completed ISSUE-1",
  ]);
  expect(second.unblocks).toEqual([]);
});

test("a wait that fails or is cancelled closes its block", async () => {
  const failing = roundWith(fakeRuntime(5, "ap-1", 2).runtime);
  expect(
    await failing.round.answer(
      call("use_tool", { name: "mcp_3p_linear_list_issues" }),
    ),
  ).toBe(
    "The tool mcp_3p_linear_list_issues could not be run: the runtime went away.",
  );
  expect(failing.cards[0]?.steps).toEqual(["pending", "blocked ap-1"]);
  expect(failing.unblocks).toEqual([
    {
      blockId: "ap-1",
      outcome: "failed",
      result: {
        output: {
          error:
            "The tool mcp_3p_linear_list_issues could not be run: the runtime went away.",
        },
        isError: true,
      },
    },
  ]);

  const controller = new AbortController();
  const cancelled = roundWith(
    fakeRuntime(Number.POSITIVE_INFINITY, "ap-2").runtime,
    { controller },
  );
  const answer = cancelled.round.answer(
    call("use_tool", { name: "mcp_3p_linear_list_issues" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 1));
  controller.abort(new Error("cancelled"));
  await expect(answer).rejects.toThrow("cancelled");
  expect(cancelled.unblocks).toEqual([
    { blockId: "ap-2", outcome: "cancelled", result: undefined },
  ]);
});

test("rechecks that wake the wait early do not use up its budget", async () => {
  // A budget of 400 ms is two hundred 2 ms polls; the owner approves on
  // the 250th retry. Rechecks wake each wait at once, so the call is still
  // waiting when the approval comes, with room for a slow runner.
  const woken = roundWith(fakeRuntime(250, "ap-1").runtime, {
    budgetMs: 400,
    rechecked: true,
  });
  expect(
    await woken.round.answer(
      call("use_tool", { name: "mcp_3p_linear_list_issues" }),
    ),
  ).toContain("ISSUE-1");
  expect(woken.unblocks.map((u) => u.outcome)).toEqual(["completed"]);
});
