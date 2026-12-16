// The loop over Portal: events are scene calls, views are slots, a turn
// the loop asks for is a prompt the agent sends itself, and the chat box
// goes through the prompt handler.

import { afterAll, expect, test } from "bun:test";
import { isRecord } from "@5d-tech/agent-core";
import { openScene, serveFetch } from "@5d-tech/agent-core/testing";
import { serveApp } from "@5d-tech/scene-loop";
import { type Completion, fakeModels } from "@5d-tech/scene-loop/testing";
import type { AgentEvent } from "@portal-protocol/core/v1";
import { tally } from "./fixtures/tally/app.ts";
import { createTriage } from "./fixtures/triage/app.ts";

const closers: (() => Promise<void>)[] = [];
afterAll(async () => {
  for (const close of closers) await close();
});

const said = (log: readonly AgentEvent[]) =>
  log.flatMap((event) =>
    event.payload.type === "messageEnd"
      ? [
          event.payload.content
            .map((block) => (block.type === "text" ? block.text : ""))
            .join(""),
        ]
      : [],
  );

test("tally: views are slots, events are calls, and a turn runs while calls keep being answered", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const agent = await serveApp(tally, {
    models: fakeModels({
      complete: async () => {
        await held;
        return "It is 3.";
      },
    }),
  });
  const served = await serveFetch(agent.fetch);
  closers.push(served.close);
  const scene = await openScene(served.url);
  await scene.waitFor(() => scene.slot("count") === 0, "the first count");

  expect(await scene.call("add", { by: 2 })).toBe(2);
  expect(scene.slot("count")).toBe(2);

  await scene.call("ask", { question: "What is the tally?" });
  await scene.waitFor(() => {
    const turn = scene.slot("loop.turn");
    return isRecord(turn) && turn.active === true;
  }, "the model's turn");
  // The model is busy; a button is still answered at once.
  expect(await scene.call("add", { by: 1 })).toBe(3);
  release();
  await scene.waitFor(
    () => said(scene.session.log).includes("It is 3."),
    "the answer",
  );
  // The turn's input is the question, sent by the agent.
  const prompt = scene.session.log.find(
    (event) =>
      event.payload.type === "echoCommand" &&
      event.payload.command.type === "prompt" &&
      event.payload.command.content.some(
        (block) => block.type === "text" && block.text === "What is the tally?",
      ),
  );
  expect(prompt?.sender?.kind).toBe("agent");
  await scene.close();
});

test("triage: a prompt Jev is sure of is answered by code, with no model call", async () => {
  const completions: Completion[] = [];
  const agent = await serveApp(createTriage(), {
    models: fakeModels(
      {
        decide: () => ({
          kind: { choice: "todo", probability: 0.9 },
          urgent: 0,
        }),
      },
      completions,
    ),
  });
  const served = await serveFetch(agent.fetch);
  closers.push(served.close);
  const scene = await openScene(served.url);
  const outcome = await scene.session.promptAndWait("buy milk");
  expect(outcome.turnEnd.stopReason).toBe("endTurn");
  expect(outcome.text).toBe('Added "buy milk".');
  await scene.waitFor(() => {
    const todos = scene.slot("todos");
    return Array.isArray(todos) && todos.length === 1;
  }, "the to-do");
  expect(completions).toEqual([]);
  await scene.close();
});
