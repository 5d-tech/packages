// Run the same wire replies and approval sequence as the Rust client.
import { expect, test } from "bun:test";
import { type JsonObject, parseJsonObjectText } from "@portal-protocol/core/v1";
import vectors from "../../../vendor/protocols/axe/specs/runtime-header-vectors.json";
import {
  approval,
  replies,
} from "../../../vendor/protocols/axe/specs/runtime-transport-vectors.json";
import { isRecord } from "../src/json.ts";
import { ApprovalWatcher, continuationText } from "../src/pi/approvals.ts";
import {
  approvalBlockBody,
  createRuntimeTools,
  RuntimeRpcError,
  runtimeRpc,
} from "../src/runtime-tools.ts";

const access = { mcpUrl: "http://rt.test/mcp", bearer: "t" };
const signal = new AbortController().signal;

/** The RPC request sent to a fixture. */
function request(init: RequestInit): JsonObject {
  const body = parseJsonObjectText(String(init.body));
  if (!body) throw new Error("missing RPC body");
  return body;
}

for (const vector of replies)
  test(`MCP ${vector.case}`, async () => {
    let sent = 0;
    let cancelled = false;
    const controller = new AbortController();
    const result = runtimeRpc(
      access,
      async (_, init) => {
        sent++;
        const wire = vector.wire.replace(
          "$id",
          JSON.stringify(request(init).id),
        );
        const stream = new ReadableStream<Uint8Array>({
          start(writer) {
            for (const byte of new TextEncoder().encode(wire))
              writer.enqueue(Uint8Array.of(byte));
            if (vector.case === "oversize") {
              const chunk = new Uint8Array(1024 * 1024).fill(97);
              for (let n = 0; n < 64; n++) writer.enqueue(chunk);
            }
            if (vector.case === "cancel")
              setTimeout(() => controller.abort(), 5);
            if (!vector.stall) writer.close();
            else
              setTimeout(() => {
                if (!cancelled) writer.close();
              }, 500).unref();
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, {
          headers: { "content-type": vector.type },
        });
      },
      "tools/call",
      { name: "send", arguments: {} },
      vector.case === "timeout" ? AbortSignal.timeout(30) : controller.signal,
      "send",
    );
    switch (vector.expect) {
      case "ok":
        expect(await result).toEqual({ ok: "✓" });
        break;
      case "refused":
        await expect(result).rejects.toBeInstanceOf(RuntimeRpcError);
        await expect(result).rejects.toMatchObject({ code: -32602 });
        break;
      case "timeout":
        await expect(result).rejects.toMatchObject({ name: "TimeoutError" });
        break;
      case "cancel":
        await expect(result).rejects.toMatchObject({ name: "AbortError" });
        break;
      default:
        await expect(result).rejects.toThrow(vector.expect);
    }
    if (vector.stall) expect(cancelled).toBe(true);
    expect(sent).toBe(1);
  });

test("concurrent JSON-only approvals keep separate state and one block per call", async () => {
  const ids = new Set();
  const executions: string[] = [];
  const { name, states, card } = approval;
  const tools = createRuntimeTools(access, async (_, init) => {
    const { id, method, params } = request(init);
    if (method === "tools/list")
      return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
    expect(ids.has(id)).toBe(false);
    ids.add(id);
    expect(method).toBe("tools/call");
    expect(new Headers(init.headers).get("mcp-name")).toBe(approval.header);
    if (!isRecord(params) || !isRecord(params.arguments))
      throw new Error("missing params");
    expect(params.name).toBe(name);
    const to = String(params.arguments.to);
    const round =
      params.requestState === undefined
        ? 0
        : states.findIndex((state) => state + to === params.requestState) + 1;
    const next = states[round];
    if (!next) executions.push(to);
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: next
        ? {
            resultType: "input_required",
            requestState: next + to,
            _meta: { "pic/card": card },
          }
        : { content: [] },
    });
  });
  await tools.listTools(signal);
  await Promise.all(
    [approval.arguments.to, "other"].map(async (to) => {
      const first = await tools.callTool(name, { to }, signal);
      expect(approvalBlockBody(first.requestState ?? "", first.card)).toEqual({
        approvalId: states[0] + to,
        card,
      });
      for (const state of states.slice(1)) {
        expect((await tools.callTool(name, { to }, signal)).requestState).toBe(
          state + to,
        );
      }
      expect(
        (await tools.callTool(name, { to }, signal)).awaitingApproval,
      ).toBe(false);
    }),
  );
  expect(ids.size).toBe(8);
  expect(executions.sort()).toEqual(["other", "team"]);
});

test("a lost redemption stops the watcher and keeps the original Portal id", async () => {
  const { name, states, arguments: args } = approval;
  const seen: unknown[] = [];
  const tools = createRuntimeTools(access, async (_, init) => {
    const { id, method, params } = request(init);
    if (method === "tools/list")
      return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
    if (!isRecord(params)) throw new Error("missing params");
    seen.push(params.requestState);
    const next = states[seen.length];
    if (!next)
      return new Response(": sent\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { resultType: "input_required", requestState: next },
    });
  });
  const watcher = new ApprovalWatcher();
  watcher.sessionStarted("s", tools, []);
  tools.park(name, args, "ap-1");
  watcher.parkedNow("s", {
    requestState: "ap-1",
    tool: name,
    arguments: args,
    status: "pending",
  });
  watcher.attach({
    sessionIds: () => ["s"],
    promptAsAgent: () => undefined,
    openBlocks: () => [],
    unblock: () => {
      throw new Error("no open block");
    },
  });
  try {
    for (let i = 0; i < 5; i++) await watcher.poll();
    expect(seen).toEqual(states);
    const [call] = watcher.takeDecided("s");
    if (!call) throw new Error("lost outcome");
    expect(continuationText(call)).toContain("[approval ap-1]");
    expect(continuationText(call)).toContain("outcome is unknown");
  } finally {
    watcher.stop();
  }
});

test("an unseen warning only answers matching calls in the same turn", async () => {
  const sent: unknown[] = [];
  const tools = createRuntimeTools(access, async (_, init) => {
    const { id, method, params } = request(init);
    if (method === "tools/call" && isRecord(params)) {
      sent.push([params.name, params.arguments]);
      if (params.requestState === "A")
        return new Response(": sent\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
    }
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  const watcher = new ApprovalWatcher();
  watcher.sessionStarted("s", tools, []);
  const args = { to: "team", subject: "news" };
  tools.park("send", args, "A");
  watcher.parkedNow("s", {
    tool: "send",
    arguments: args,
    requestState: "A",
    status: "pending",
  });
  await tools.redeem("send", args, "A", signal);
  await tools.callTool("archive", args, signal);
  await tools.callTool("send", { ...args, to: "other" }, signal);
  expect(sent).toEqual([
    ["send", args],
    ["archive", args],
    ["send", { ...args, to: "other" }],
  ]);
  const same = { subject: "news", to: "team" };
  await expect(
    tools.callTool("send", same, AbortSignal.abort()),
  ).rejects.toThrow();
  const repeats = await Promise.all(
    [args, same].map((input) => tools.callTool("send", input, signal)),
  );
  for (const result of repeats)
    expect(result.text).toContain("outcome is unknown");
  expect(sent).toHaveLength(3);
  // The next prompt has no outstanding result to deliver a second time.
  expect(watcher.takeDecided("s")).toEqual([]);
  await tools.callTool("send", same, signal);
  expect(sent).toHaveLength(4);
});

test("a simultaneous poll and model retry share one redemption", async () => {
  let count = 0;
  const tools = createRuntimeTools(access, async (_, init) => {
    const { id, method } = request(init);
    if (method === "tools/call") count++;
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  await tools.listTools(signal);
  tools.park("send", {}, "ap");
  await Promise.all([
    tools.callTool("send", {}, signal),
    tools.redeem("send", {}, "ap", signal),
  ]);
  expect(count).toBe(1);
});

test("a model that joins a watcher poll receives the only delivery", async () => {
  let count = 0;
  const tools = createRuntimeTools(access, async (_, init) => {
    const { id, method } = request(init);
    if (method === "tools/call") count++;
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  await tools.listTools(signal);
  const watcher = new ApprovalWatcher();
  watcher.sessionStarted("s", tools, []);
  tools.park("send", {}, "A");
  watcher.parkedNow("s", {
    tool: "send",
    arguments: {},
    requestState: "A",
    status: "pending",
  });
  const closed: string[] = [];
  let continuations = 0;
  watcher.attach({
    sessionIds: () => ["s"],
    promptAsAgent: () => {
      continuations++;
      return undefined;
    },
    openBlocks: () => [{ blockId: "A", kind: "approval" }],
    unblock: (sessionId, input) => {
      closed.push(input.blockId);
      return {
        sessionId,
        payload: { type: "unblocked", kind: "approval", ...input },
      };
    },
  });
  try {
    const poll = watcher.poll();
    const result = await tools.callTool("send", {}, signal);
    await poll;
    expect(result.isError).toBe(false);
    expect(count).toBe(1);
    expect(closed).toEqual(["A"]);
    expect(continuations).toBe(0);
    expect(watcher.takeDecided("s")).toEqual([]);
  } finally {
    watcher.stop();
  }
});

test("a failed pre-dispatch write leaves the approval eligible for a safe retry", async () => {
  const states: unknown[] = [];
  const tools = createRuntimeTools(access, async (_, init) => {
    const { id, method, params } = request(init);
    if (method === "tools/call" && isRecord(params))
      states.push(params.requestState);
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  tools.park("send", {}, "A");
  let unavailable = true;
  tools.observeRetries?.((event) => {
    if (unavailable && event.phase === "sending")
      throw new Error("storage unavailable");
  });
  await expect(tools.callTool("send", {}, signal)).rejects.toThrow(
    "storage unavailable",
  );
  expect(states).toEqual([]);
  expect(tools.isParked("send", {})).toBe(true);
  unavailable = false;
  await tools.callTool("send", {}, signal);
  expect(states).toEqual(["A"]);
});

test("a caller joining during a waiting checkpoint cannot redeem the new state yet", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<undefined>();
  const sent: unknown[] = [];
  const tools = createRuntimeTools(access, async (_, init) => {
    const { id, method, params } = request(init);
    if (method === "tools/list")
      return Response.json({ jsonrpc: "2.0", id, result: { tools: [] } });
    if (!isRecord(params)) throw new Error("missing params");
    sent.push(params.requestState);
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { resultType: "input_required", requestState: " B " },
    });
  });
  tools.park("send", {}, "A");
  tools.observeRetries?.((event) => {
    if (event.phase !== "waiting") return;
    entered.resolve();
    return release.promise;
  });
  const poll = tools.redeem("send", {}, "A", signal);
  await entered.promise;
  const joined = tools.callTool("send", {}, signal);
  try {
    expect(tools.pendingApproval?.("send", {})?.requestState).toBe("A");
  } finally {
    release.resolve(undefined);
  }
  expect((await poll).requestState).toBe(" B ");
  expect((await joined).requestState).toBe(" B ");
  expect(tools.pendingApproval?.("send", {})).toEqual({
    approvalId: "A",
    requestState: " B ",
  });
  expect(sent).toEqual(["A"]);
});

/** JSON imports infer optional undefined keys for heterogeneous examples. */
function vectorArgs(
  input:
    | (typeof vectors.invalidArguments)[number]
    | (typeof vectors.requests)[number]["arguments"],
): JsonObject {
  const args = parseJsonObjectText(JSON.stringify(input));
  if (!args) throw new Error("missing arguments");
  return args;
}

test("every approval round mirrors only the listed parameter paths", async () => {
  const { tool, invalidTools, requests, invalidArguments } = vectors;
  const sent: unknown[] = [];
  const tools = createRuntimeTools(access, async (_, init) => {
    const { id, method, params } = request(init);
    const headers = Object.fromEntries(
      [...new Headers(init.headers)].filter(([key]) =>
        key.startsWith("mcp-param-"),
      ),
    );
    if (method === "tools/list") {
      expect(headers).toEqual({});
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { tools: [...invalidTools, tool] },
      });
    }
    if (!isRecord(params)) throw new Error("missing params");
    sent.push({
      headers,
      args: params.arguments,
      state: params.requestState ?? null,
    });
    const round =
      params.requestState === undefined
        ? 0
        : approval.states.indexOf(String(params.requestState)) + 1;
    const next = approval.states[round];
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: next
        ? { resultType: "input_required", requestState: next }
        : { content: [] },
    });
  });
  expect((await tools.listTools(signal)).map((t) => t.name)).toEqual([
    tool.name,
  ]);
  for (const invalid of invalidTools)
    await expect(tools.callTool(invalid.name, {}, signal)).rejects.toThrow(
      "x-mcp-header",
    );
  for (const input of invalidArguments) {
    const args = vectorArgs(input);
    await expect(tools.callTool(tool.name, args, signal)).rejects.toThrow(
      "header argument",
    );
  }
  expect(sent).toEqual([]);
  for (const { arguments: input, headers } of requests) {
    const args = vectorArgs(input);
    let outcome = await tools.callTool(tool.name, args, signal);
    for (const state of approval.states) {
      expect(outcome.requestState).toBe(state);
      outcome = await tools.redeem(tool.name, args, state, signal);
    }
    expect(outcome.awaitingApproval).toBeFalse();
    expect(sent.splice(0)).toEqual(
      [null, ...approval.states].map((state) => ({ headers, args, state })),
    );
  }
});

test("a restored retry discovers headers and a new listing replaces them", async () => {
  const { tool } = vectors;
  let annotated = true;
  const seen: (string | null)[] = [];
  const tools = createRuntimeTools(access, async (_, init) => {
    const { id, method } = request(init);
    if (method === "tools/list") {
      const entry = annotated
        ? tool
        : { name: tool.name, inputSchema: { type: "object" } };
      return Response.json({ jsonrpc: "2.0", id, result: { tools: [entry] } });
    }
    seen.push(new Headers(init.headers).get("mcp-param-region"));
    return Response.json({ jsonrpc: "2.0", id, result: { content: [] } });
  });
  const args = { region: "west" };
  await tools.redeem(tool.name, args, "pending", signal);
  annotated = false;
  await tools.listTools(signal);
  await tools.callTool(tool.name, args, signal);
  expect(seen).toEqual(["west", null]);
});
