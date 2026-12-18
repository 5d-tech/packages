// The single-file examples in the build-agent skill
// (.agents/skills/build-agent/scene-app-*.ts), tested here so they keep
// working as the package changes.

import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import type { App } from "@5d-tech/scene-loop";
import { firstStep, testApp } from "@5d-tech/scene-loop/testing";

// The skill folder has no node_modules, so each example is copied into this
// package, where its imports resolve, and imported from there.
const skill = new URL(
  "../../../vendor/protocols/.agents/skills/build-agent/",
  import.meta.url,
);
const here = new URL("./.skill-examples/", import.meta.url);
mkdirSync(here, { recursive: true });
afterAll(() => rmSync(here, { recursive: true, force: true }));

/** The app an example exports as `name`. */
async function example(
  file: string,
  name: string,
): Promise<App<unknown, unknown>> {
  cpSync(new URL(file, skill), new URL(file, here));
  const loaded: object = await import(new URL(file, here).href);
  const app: unknown = Object.getOwnPropertyDescriptor(loaded, name)?.value;
  if (!(app instanceof Object) || !("def" in app) || !("events" in app))
    throw new Error(`${file} does not export the app ${name}`);
  // SAFETY: it has the `def` and `events` of a sceneApp result, checked just
  // above; the examples' state types are not known here, and testApp needs
  // none.
  return app as App<unknown, unknown>;
}

const todoApp = await example("scene-app-todo.ts", "todoApp");
const focusApp = await example("scene-app-focus.ts", "focusApp");

test("todo: buttons are code; the model reads the list and uses its tools", async () => {
  const t = await testApp(todoApp, {
    models: {
      complete: (_alias, messages, tools) => {
        expect(tools).toEqual(["todo_add", "todo_done", "view_scene"]);
        return firstStep(messages)
          ? { calls: [{ name: "todo_add", args: { text: "eggs" } }] }
          : "Added eggs.";
      },
    },
  });
  const id = await t.send("todo.add", { text: "milk" });
  await t.send("todo.done", { id, done: true });
  expect(t.completions()).toEqual([]);
  await t.send("ask", { question: "Add eggs." });
  expect(t.completions()[0]?.messages.at(-1)?.content).toContain(
    '"text":"milk"',
  );
  expect(t.view("todos")).toMatchObject([
    { text: "milk", done: true },
    { text: "eggs", done: false },
  ]);
  await t.send("todo.remove", { id });
  expect(t.notes()).toEqual(['The person removed "milk".']);
});

test("focus: the timer ends the session, chimes, and a task writes the summary", async () => {
  const t = await testApp(focusApp, {
    models: { complete: () => "You wrote the report. Take a break." },
  });
  await t.send("focus.start", { label: "report", minutes: 25 });
  expect(t.view("current")).toMatchObject({ label: "report" });
  await t.clock.advance("26m");
  await t.idle();
  expect(t.view("current")).toBeNull();
  expect(t.view("done")).toMatchObject([{ label: "report", minutes: 25 }]);
  expect(t.cues("chime")).toHaveLength(1);
  expect(t.view("summary")).toBe("You wrote the report. Take a break.");
  await expect(t.send("focus.end")).rejects.toThrow("only by the agent's code");
});
