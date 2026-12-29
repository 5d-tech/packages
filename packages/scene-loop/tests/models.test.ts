// What a turn's reasoning effort and output limit become in the request
// that reaches the model broker, and that an app without them sends neither.

import { afterAll, beforeEach, expect, test } from "bun:test";
import { envModels, sceneApp } from "@5d-tech/scene-loop";
import { testApp } from "@5d-tech/scene-loop/testing";

/** The request bodies the broker got in this test. */
let bodies: unknown[] = [];
beforeEach(() => {
  bodies = [];
});

/** A broker that keeps each request and answers "Hi.". */
const broker = Bun.serve({
  port: 0,
  fetch: async (request) => {
    bodies.push(await request.json());
    return Response.json({
      choices: [{ message: { role: "assistant", content: "Hi." } }],
    });
  },
});
afterAll(() => broker.stop(true));

const models = envModels({
  PIC_TOKENS_URL: broker.url.href,
  PIC_AUTH_TOKEN: "test-token",
});
const messages = [{ role: "user" as const, content: "Hello" }];

test("the effort and the limit go to the broker under the protocol's names", async () => {
  await models.complete("default", {
    messages,
    signal: AbortSignal.timeout(5_000),
    reasoningEffort: "low",
    maxTokens: 500,
  });
  expect(bodies).toEqual([
    {
      model: "default",
      messages,
      reasoning_effort: "low",
      max_completion_tokens: 500,
    },
  ]);
});

test("without them the request has neither field", async () => {
  await models.complete("default", {
    messages,
    signal: AbortSignal.timeout(5_000),
    reasoningEffort: undefined,
    maxTokens: undefined,
  });
  expect(bodies).toEqual([{ model: "default", messages }]);
});

/** An app with one event that starts a turn. */
const app = (limits: { reasoningEffort?: "low"; maxTokens?: number }) =>
  sceneApp({
    title: "Limits",
    html: "",
    state: { app: { load: () => ({}) } },
    views: {},
    events: (on) => ({
      ask: on({
        run: (_ctx, loop) => {
          loop.turn("Hello");
        },
      }),
    }),
    turns: { model: "default", system: "Answer.", ...limits },
  });

test("a turn's model call carries the limits of the app", async () => {
  const limited = await testApp(
    app({ reasoningEffort: "low", maxTokens: 500 }),
  );
  await limited.send("ask");
  expect(limited.completions()).toMatchObject([
    { reasoningEffort: "low", maxTokens: 500 },
  ]);

  const plain = await testApp(app({}));
  await plain.send("ask");
  expect(plain.completions()).toMatchObject([
    { reasoningEffort: undefined, maxTokens: undefined },
  ]);
});
