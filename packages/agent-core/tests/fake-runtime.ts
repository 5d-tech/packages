// A runtime for tests (RuntimeMCP.md): `rt://info`, and one gated tool,
// `send_email`. A call waits for the owner (`input_required`, state
// "ap-1") until `approve()`; the retry after that runs it once, and a later
// retry with the consumed state is an in-band error. With `memories`, it
// also lists `memory_search`, which finds them; with `userSummary`, it
// serves `rt://user-summary`, and with `userSummaryPending` a read of it
// waits for the owner (`input_required`). With `card`, the waiting answer
// carries it as the approval's card (`_meta["agency.rt/card"]`). `info` is
// merged into `rt://info`;
// the options are read on every request, so a test can change them.

import type { JsonObject } from "@portal-protocol/core/v1";
import { Type } from "typebox";
import { Value } from "typebox/value";

const RuntimeRequest = Type.Object({
  id: Type.Union([Type.String(), Type.Number()]),
  method: Type.String(),
  params: Type.Optional(
    Type.Object({
      name: Type.Optional(Type.String()),
      uri: Type.Optional(Type.String()),
      requestState: Type.Optional(Type.String()),
    }),
  ),
});

/** One `tools/call` the runtime received. */
export type RuntimeCall = { name?: string; requestState?: string };

/** What the runtime serves besides its defaults. */
export type FakeRuntimeOptions = {
  /** Rotate the opaque state when a parked call is repeated. */
  nextState?: string;
  /** The reply to the model or watcher after approval. */
  releaseRedemption?: Promise<void>;
  redemption?: "lost" | "missing" | "error" | "success";
  info?: JsonObject;
  userSummary?: JsonObject;
  userSummaryPending?: boolean;
  memories?: string[];
  /** More tools for `tools/list`, read on every list, so a test can change
   * them between turns. */
  moreTools?: () => JsonObject[];
  /** The approval card that a waiting `send_email` answer carries. */
  card?: JsonObject;
};

/** Starts the runtime. */
export function fakeRuntime(options: FakeRuntimeOptions = {}) {
  const calls: RuntimeCall[] = [];
  let approved = false;
  const consumed = new Set<string>();
  let currentState = "ap-1";
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.json();
      if (!Value.Check(RuntimeRequest, body))
        return new Response("unexpected request", { status: 400 });
      const reply = (result: JsonObject) =>
        Response.json({ jsonrpc: "2.0", id: body.id, result });
      switch (body.method) {
        case "resources/read": {
          const uri = body.params?.uri ?? "rt://info";
          if (uri === "pic://info/v3")
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              error: { code: -32002, message: "Resource not found" },
            });
          if (uri === "rt://user-summary" && options.userSummaryPending)
            return reply({
              resultType: "input_required",
              inputRequests: {},
              requestState: "grant-1",
            });
          const document =
            uri === "rt://user-summary"
              ? options.userSummary
              : {
                  config: {
                    models: {
                      default: {
                        type: "llm",
                        id: "test/model",
                        capabilities: ["tool_use"],
                      },
                    },
                  },
                  ...options.info,
                };
          return reply({
            contents: [{ uri, text: JSON.stringify(document ?? null) }],
          });
        }
        case "tools/list":
          return reply({
            tools: [
              {
                name: "send_email",
                description: "Send an email.",
                inputSchema: { type: "object", properties: {} },
                _meta: { "agency.rt/approval": "gated" },
              },
              ...(options.memories
                ? [
                    {
                      name: "memory_search",
                      description: "Search memory.",
                      inputSchema: { type: "object", properties: {} },
                    },
                  ]
                : []),
              ...(options.moreTools?.() ?? []),
            ],
          });
        case "tools/call": {
          const requestState = body.params?.requestState;
          const call: RuntimeCall = {};
          if (body.params?.name !== undefined) call.name = body.params.name;
          if (requestState !== undefined) call.requestState = requestState;
          calls.push(call);
          if (body.params?.name === "memory_search")
            return reply({
              content: [{ type: "text", text: "found" }],
              structuredContent: {
                memories: (options.memories ?? []).map((content, i) => ({
                  id: `m${i}`,
                  content,
                  occurredAt: "2026-11-01T00:00:00Z",
                })),
              },
            });
          // An intentional new call after a send opens a distinct block.
          if (requestState === undefined && consumed.has(currentState)) {
            currentState = `ap-${consumed.size + 1}`;
            approved = false;
          }
          if (requestState !== undefined && consumed.has(requestState))
            return reply({
              isError: true,
              content: [{ type: "text", text: "no such approval" }],
            });
          if (requestState === currentState && approved) {
            if (options.redemption === "missing")
              return reply({ resultType: "input_required" });
            if (options.redemption === "error")
              return reply({
                isError: true,
                content: [{ type: "text", text: "send rejected" }],
              });
            consumed.add(currentState);
            await options.releaseRedemption;
            if (options.redemption === "lost")
              return new Response(": executed\r\n\r\n", {
                headers: { "content-type": "text/event-stream" },
              });
            return reply({
              content: [{ type: "text", text: "sent to the team" }],
            });
          }
          if (requestState === currentState && options.nextState)
            currentState = options.nextState;
          const waiting: JsonObject = {
            resultType: "input_required",
            requestState: currentState,
          };
          if (options.card) waiting._meta = { "agency.rt/card": options.card };
          return reply(waiting);
        }
        default:
          return reply({});
      }
    },
  });
  return {
    server,
    url: `http://localhost:${server.port}`,
    calls,
    executed: () => consumed.size > 0,
    executions: () => consumed.size,
    approve: () => {
      approved = true;
    },
  };
}
