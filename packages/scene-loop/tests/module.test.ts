import { expect, test } from "bun:test";
import { defineModule, sceneApp } from "@5d-tech/scene-loop";
import { firstStep, testApp } from "@5d-tech/scene-loop/testing";
import { Type } from "typebox";

/** A counter with its own state, a view the model reads, and one tool. */
const counter = (saved: number[] = []) =>
  defineModule({
    name: "counter",
    state: {
      app: {
        load: () => ({ count: 0, resumed: false }),
        save: (state) => {
          saved.push(state.count);
        },
      },
    },
    views: {
      count: {
        of: ({ app }) => app.count,
        model: (count) => `the counter is at ${count}`,
      },
    },
    events: (on) => ({
      add: on({
        description: "Adds to the counter.",
        args: Type.Object({ by: Type.Integer() }),
        run: ({ args, app }) => {
          app.count += args.by;
          return app.count;
        },
      }),
      // How other modules and the app read it: an event's reply.
      get: on({ run: ({ app }) => app.count }),
      status: on({ run: ({ app }) => ({ ...app }) }),
      double: on({
        run: (_ctx, loop) => {
          loop.task("Doubling", async (task) => {
            await task.emit("counter.add", { by: task.state().app.count });
          });
        },
      }),
    }),
    model: { tools: ["add"], system: "Use counter_add to count." },
    resume: ({ app }) => {
      app.resumed = true;
    },
  });

/** A chat's notebook. */
type Notebook = { lines: string[] };

/** A per-chat notebook that records when its chat closes. */
const notebook = (closed: string[]) =>
  defineModule({
    name: "notebook",
    state: {
      app: { load: () => ({}) },
      session: (): Notebook => ({ lines: [] }),
    },
    views: {
      lines: { of: ({ session }) => session?.lines ?? [], model: true },
    },
    events: (on) => ({
      write: on({
        args: Type.Object({ line: Type.String() }),
        run: ({ args, session }) => {
          session?.lines.push(args.line);
        },
      }),
    }),
    close: ({ sessionId }) => {
      closed.push(sessionId ?? "?");
    },
  });

const app = (closed: string[] = [], saved: number[] = []) =>
  sceneApp({
    title: "Modules",
    html: "<!doctype html><html lang='en'></html>",
    state: { app: { load: () => ({ total: 0 }) } },
    views: { total: { of: ({ app }) => app.total, model: true } },
    modules: [counter(saved), notebook(closed)],
    events: (on) => ({
      // The app reads the counter only through its event.
      sum: on({
        run: async ({ app }, loop) => {
          app.total = Number(await loop.emit("counter.get")) * 10;
          return app.total;
        },
      }),
      ask: on({
        args: Type.Object({ q: Type.String() }),
        run: ({ args }, loop) => {
          loop.turn(args.q);
        },
      }),
    }),
    turns: { model: "default", system: "You count.", tools: ["counter.*"] },
  });

test("a module's events, views and state are its own, under its name", async () => {
  const saved: number[] = [];
  const t = await testApp(app([], saved));
  expect(await t.send("counter.add", { by: 3 })).toBe(3);
  expect(t.view("counter.count")).toBe(3);
  // The app reads it through an event, never its state.
  expect(await t.send("sum")).toBe(30);
  expect(t.engine.app).toEqual({ total: 30 });
  expect(saved.at(-1)).toBe(3);
  // A module's task sees the module's state.
  await t.send("counter.double");
  expect(t.view("counter.count")).toBe(6);
});

test("per-chat state is the module's, and close runs before it is dropped", async () => {
  const closed: string[] = [];
  const t = await testApp(app(closed), { sessions: ["a", "b"] });
  await t.send("notebook.write", { line: "hello" }, "a");
  expect(t.view("notebook.lines", "a")).toEqual(["hello"]);
  expect(t.view("notebook.lines", "b")).toEqual([]);
  t.engine.closeSession("a");
  await t.idle();
  expect(closed).toEqual(["a"]);
  // A chat with that id later starts again, empty.
  await t.send("notebook.write", { line: "again" }, "a");
  expect(t.view("notebook.lines", "a")).toEqual(["again"]);
});

test("resume runs once the agent starts, with the module's state loaded", async () => {
  const t = await testApp(
    sceneApp({
      title: "Resume",
      html: "<!doctype html><html lang='en'></html>",
      state: { app: { load: () => ({}) } },
      modules: [counter()],
      views: {},
      events: (on) => ({
        resumed: on({
          run: (_ctx, loop) => loop.emit("counter.get"),
        }),
      }),
      turns: { model: "default", system: "" },
    }),
  );
  // Resume ran at start, against the loaded state, before any event.
  expect(await t.send("counter.status")).toEqual({ count: 0, resumed: true });
  expect(t.explain()).toContain("counter.resume");
});

test("the model gets a module's tools and instructions, and its views in order", async () => {
  const t = await testApp(app(), {
    models: {
      complete: (_alias, messages, tools) => {
        expect(tools).toEqual(["counter_add", "view_scene"]);
        return firstStep(messages)
          ? { calls: [{ name: "counter_add", args: { by: 2 } }] }
          : "Counted.";
      },
    },
  });
  await t.send("ask", { q: "Count two." });
  const [first, second] = t.completions();
  expect(first?.messages[0]?.content).toBe(
    "You count.\n\nUse counter_add to count.",
  );
  // The app's views first, then each module's, in the order listed.
  const shown = String(first?.messages.at(-1)?.content);
  expect(shown.indexOf("- total:")).toBeLessThan(
    shown.indexOf("- counter.count: the counter is at 0"),
  );
  expect(shown.indexOf("- counter.count:")).toBeLessThan(
    shown.indexOf("- notebook.lines:"),
  );
  expect(second?.messages.at(-1)?.content).toContain(
    "counter.count: the counter is at 0 → the counter is at 2",
  );
});

test("a module's tools and instructions are left out unless the app asks", async () => {
  const t = await testApp(
    sceneApp({
      title: "No tools",
      html: "<!doctype html><html lang='en'></html>",
      state: { app: { load: () => ({}) } },
      modules: [counter()],
      events: (on) => ({
        ask: on({ run: (_ctx, loop) => void loop.turn("hi") }),
      }),
      turns: { model: "default", system: "Plain." },
    }),
    {
      models: {
        complete: (_alias, messages, tools) => {
          expect(tools).toEqual(["view_scene"]);
          expect(messages[0]?.content).toBe("Plain.");
          return "Hi.";
        },
      },
    },
  );
  await t.send("ask");
  expect(t.completions()).toHaveLength(1);
});

test("names that collide are refused when the app is declared", () => {
  const base = {
    title: "Bad",
    html: "",
    state: { app: { load: () => ({}) } },
    turns: { model: "default", system: "" },
  };
  expect(() =>
    sceneApp({ ...base, modules: [counter(), counter()], events: () => ({}) }),
  ).toThrow("module name counter is taken");
  expect(() =>
    sceneApp({
      ...base,
      modules: [counter()],
      events: (on) => ({ "counter.add": on({ run: () => 1 }) }),
    }),
  ).toThrow("two events are named counter.add");
  expect(() =>
    sceneApp({
      ...base,
      modules: [counter()],
      events: () => ({}),
      turns: { model: "default", system: "", tools: ["nope.*"] },
    }),
  ).toThrow("not a module");
  expect(() =>
    defineModule({
      name: "Bad.Name",
      state: { app: { load: () => ({}) } },
      events: () => ({}),
    }),
  ).toThrow("module name");
});
