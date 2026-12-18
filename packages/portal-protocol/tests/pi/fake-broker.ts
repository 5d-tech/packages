// A local OpenAI-compatible chat completions server with a scripted model.
// It is a real HTTP server, so the tests exercise Pi's provider unchanged.

import type { JsonObject } from "@portal-protocol/core/v1";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const servers: Bun.Server<undefined>[] = [];

/** Stops every fake started by a test. */
export function stopFakes(): void {
  for (const server of servers.splice(0)) server.stop(true);
}

/** What the scripted model does on one request, and the prompt size it reports. */
export type ModelStep = (
  | { text: string }
  | { toolCall: { name: string; arguments: JsonObject } }
) & { promptTokens?: number };

/** The parts of a chat completions request the tests look at. */
const BrokerRequestBody = Type.Object({
  model: Type.String(),
  messages: Type.Array(
    Type.Object({
      role: Type.String(),
      content: Type.Optional(
        Type.Union([
          Type.String(),
          Type.Null(),
          Type.Array(
            Type.Object({
              type: Type.Optional(Type.String()),
              text: Type.Optional(Type.String()),
              image_url: Type.Optional(Type.Object({ url: Type.String() })),
            }),
          ),
        ]),
      ),
    }),
  ),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
  max_tokens: Type.Optional(Type.Number()),
  max_completion_tokens: Type.Optional(Type.Number()),
});

/** One chat completions request as the broker saw it. */
export type BrokerRequest = Static<typeof BrokerRequestBody>;

/** Starts a broker that answers with `script`, one step per request. */
export function fakeBroker(
  script: (
    request: BrokerRequest,
    index: number,
  ) => ModelStep | Promise<ModelStep>,
) {
  const requests: BrokerRequest[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = await request.json();
      if (!Value.Check(BrokerRequestBody, body)) {
        return new Response("unexpected request body", { status: 400 });
      }
      requests.push(body);
      return sse(chatChunks(await script(body, requests.length - 1)));
    },
  });
  servers.push(server);
  return { url: `http://localhost:${server.port}`, requests };
}

/** One streamed choice delta. */
type Delta = {
  role?: "assistant";
  content?: string;
  tool_calls?: {
    index: number;
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
};

type Usage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

type Chunk = {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: { index: number; delta: Delta; finish_reason: string | null }[];
  usage?: Usage;
};

/** OpenAI streaming chunks for one scripted step, with usage. */
function chatChunks(step: ModelStep): Chunk[] {
  const chunk = (delta: Delta, finish: string | null): Chunk => ({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  const promptTokens = step.promptTokens ?? 100;
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: 10,
    total_tokens: promptTokens + 10,
  };
  const first =
    "text" in step
      ? chunk({ role: "assistant", content: step.text }, null)
      : chunk(
          {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: {
                  name: step.toolCall.name,
                  arguments: JSON.stringify(step.toolCall.arguments),
                },
              },
            ],
          },
          null,
        );
  const last = chunk({}, "text" in step ? "stop" : "tool_calls");
  last.usage = usage;
  return [first, last];
}

function sse(chunks: Chunk[]): Response {
  const events = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`);
  return new Response(`${events.join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}
