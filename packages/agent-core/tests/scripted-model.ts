// A model broker for tests: an OpenAI-compatible chat completions server
// whose answer depends on the newest user message.
//
// - scene input: an `update_scene` call that echoes it, then a short answer.
// - "tool <name>": a call of the tool `<name>`, then a short answer.
// - "scene": a `show_scene` call with a small document, then a short answer.
// - "decline and weather": `decline` and `weather` in one response.
// - "ask": an `ask_user` call; "decline": a `decline` call; "attach": an
//   `attach_file` call for report.txt; "skip": a `skip_turn` call.
// - "say <text>": an answer of exactly <text>, streamed in pieces.
// - "loop": a call of `weather` on every request, never an answer.
// - "think": reasoning (`reasoning_content`) in pieces, then an answer.
// - a request that asks for a summary (Pi's compaction): "SUMMARY of the
//   early turns."
// - "slow": a long answer, streamed over about three seconds.
// Every answer reports the request's size as its prompt tokens, about four
// bytes a token, as a provider would.
// - anything else: a short answer in several deltas.

import type { JsonObject } from "@portal-protocol/core/v1";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

/** The parts of a chat completions request the script and the tests read. */
const ModelRequestBody = Type.Object({
  messages: Type.Array(
    Type.Object({
      role: Type.String(),
      content: Type.Optional(
        Type.Union([
          Type.String(),
          Type.Null(),
          Type.Array(Type.Object({ text: Type.Optional(Type.String()) })),
        ]),
      ),
    }),
  ),
  tools: Type.Optional(
    Type.Array(Type.Object({ function: Type.Object({ name: Type.String() }) })),
  ),
});

/** One request as the broker saw it. */
export type ModelRequest = Static<typeof ModelRequestBody>;
type Message = ModelRequest["messages"][number];

/** One streamed choice delta. */
type Delta = {
  role?: "assistant";
  content?: string;
  reasoning_content?: string;
  tool_calls?: {
    index: number;
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
};

/** The tool call each named prompt makes. */
const NAMED_CALLS = {
  ask: ["ask_user", { question: "Which one?", options: ["yes", "no"] }],
  decline: ["decline", { reason: "not allowed" }],
  attach: ["attach_file", { path: "report.txt", name: "Report" }],
  skip: ["skip_turn", {}],
} satisfies Record<string, [string, JsonObject]>;

/** Starts the broker. */
export function scriptedModel() {
  const requests: ModelRequest[] = [];
  let barrier: (() => Promise<void>) | undefined;
  /** Hold exactly the next response after the broker has seen its prompt. */
  function holdNext() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    barrier = () => {
      entered.resolve();
      return release.promise;
    };
    return { entered: entered.promise, release: release.resolve };
  }
  /** Each request's whole body, for fields the script does not read. */
  const bodies: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      const body = await request.json();
      bodies.push(body);
      if (!Value.Check(ModelRequestBody, body))
        return new Response("unexpected request body", { status: 400 });
      requests.push(body);
      const wait = barrier;
      barrier = undefined;
      if (wait) await wait();
      return new Response(stream(body), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    server,
    url: `http://localhost:${server.port}`,
    requests,
    bodies,
    holdNext,
  };
}

/** The text of a message. */
function textOf(message: Message | undefined): string {
  const content = message?.content;
  if (content === undefined || content === null) return "";
  if (Array.isArray(content))
    return content.map((part) => part.text ?? "").join("");
  return content;
}

/** The answer to one request, as server-sent events. */
function stream(request: ModelRequest): ReadableStream<Uint8Array> {
  const promptTokens = Math.ceil(JSON.stringify(request.messages).length / 4);
  // Pi's compaction request: its own system prompt, not the session's.
  const summarizing = request.messages.some(
    (message) =>
      (message.role === "system" || message.role === "developer") &&
      textOf(message).startsWith("You are a context summarization assistant"),
  );
  const users = request.messages.filter((message) => message.role === "user");
  // What the person wrote: after any notes the agent put before it.
  // Only the injected block is removed: a marker the person wrote stays,
  // and so does the end of a `say` text.
  const prompt = textOf(users[users.length - 1])
    .replace(
      /^[\s\S]*?<retrieved-memories>\n[\s\S]*?\n<\/retrieved-memories>/u,
      "",
    )
    .trimStart();
  const afterTool =
    request.messages[request.messages.length - 1]?.role === "tool";
  const encoder = new TextEncoder();
  const chunk = (delta: Delta, finish: string | null) =>
    encoder.encode(
      `data: ${JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion.chunk",
        created: 0,
        model: "test-model",
        choices: [{ index: 0, delta, finish_reason: finish }],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 5,
          total_tokens: promptTokens + 5,
        },
      })}\n\n`,
    );
  const call = (name: string, args: JsonObject) => [
    chunk(
      {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call_${name}`,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
      null,
    ),
    chunk({}, "tool_calls"),
  ];

  const tool = /^tool (\S+)/u.exec(prompt)?.[1];
  // SAFETY: the pattern matches only the keys of NAMED_CALLS.
  const word = /(?:^|\n)(ask|decline|attach|skip)$/u.exec(prompt.trim())?.[1] as
    | keyof typeof NAMED_CALLS
    | undefined;
  const namedCall = word === undefined ? undefined : NAMED_CALLS[word];
  const said = /^say ([\s\S]*)$/u.exec(prompt)?.[1];
  // "say" is exact, even of text with "slow" in it.
  const slow = said === undefined && prompt.includes("slow");
  const words = slow
    ? Array.from({ length: 30 }, (_, i) => `word${i} `)
    : said !== undefined
      ? (said.match(/[\s\S]{1,7}/gu) ?? [])
      : ["Hello", " from", " the", " model."];

  return new ReadableStream({
    async start(controller) {
      if (summarizing) {
        controller.enqueue(
          chunk(
            { role: "assistant", content: "SUMMARY of the early turns." },
            null,
          ),
        );
        controller.enqueue(chunk({}, "stop"));
      } else if (
        said === undefined &&
        /(?:^|\n)think$/u.test(prompt.trim()) &&
        !afterTool
      ) {
        controller.enqueue(chunk({ role: "assistant", content: "" }, null));
        for (const piece of ["Weighing ", "the ", "options."])
          controller.enqueue(chunk({ reasoning_content: piece }, null));
        controller.enqueue(chunk({ content: "Decided." }, null));
        controller.enqueue(chunk({}, "stop"));
      } else if (prompt === "loop") {
        for (const part of call("weather", {})) controller.enqueue(part);
      } else if (!afterTool && prompt.includes("from scene `")) {
        for (const part of call("update_scene", {
          name: "echo",
          data: { seen: true },
        }))
          controller.enqueue(part);
      } else if (!afterTool && prompt === "decline and weather") {
        controller.enqueue(
          chunk(
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_decline",
                  type: "function",
                  function: { name: "decline", arguments: "{}" },
                },
                {
                  index: 1,
                  id: "call_weather",
                  type: "function",
                  function: { name: "weather", arguments: "{}" },
                },
              ],
            },
            null,
          ),
        );
        controller.enqueue(chunk({}, "tool_calls"));
      } else if (!afterTool && namedCall) {
        for (const part of call(...namedCall)) controller.enqueue(part);
      } else if (!afterTool && tool) {
        for (const part of call(tool, {})) controller.enqueue(part);
      } else if (!afterTool && prompt.includes("scene")) {
        for (const part of call("show_scene", {
          title: "Test",
          html: "<!doctype html><title>Test</title><p>scene</p>",
        }))
          controller.enqueue(part);
      } else {
        controller.enqueue(chunk({ role: "assistant", content: "" }, null));
        for (const word of words) {
          if (slow) await Bun.sleep(100);
          controller.enqueue(chunk({ content: word }, null));
        }
        controller.enqueue(chunk({}, "stop"));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
}
