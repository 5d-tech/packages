import { expect, test } from "bun:test";
import { isRecord, readString } from "@5d-tech/agent-core";
import { markedEvent } from "@5d-tech/scene-loop";
import {
  type FakeModels,
  firstStep,
  testApp,
} from "@5d-tech/scene-loop/testing";
import { tally } from "./fixtures/tally/app.ts";

/** A model that runs `tool` with `args` once, then answers. */
const runsOnce = (tool: string, args: Record<string, string>): FakeModels => ({
  complete: (_alias, messages) =>
    firstStep(messages) ? { calls: [{ name: tool, args }] } : "Started.",
});

const fibonacci = (sleep: string, until: number) =>
  `a=0; b=1; while [ $b -le ${until} ]; do echo "__EVENT={\\"event\\":\\"add\\",\\"args\\":{\\"by\\":$b}}"; echo "added $b"; t=$((a+b)); a=$b; b=$t; sleep ${sleep}; done`;

const until = async (check: () => boolean, what: string) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > 5_000) throw new Error(`timed out: ${what}`);
    await Bun.sleep(20);
  }
};

test("a marker line is an event; other lines are not", () => {
  expect(markedEvent('__EVENT={"event":"add","args":{"by":2}}')).toEqual({
    event: "add",
    args: { by: 2 },
  });
  expect(markedEvent("added 2")).toBeUndefined();
  expect(markedEvent("__EVENT=add 2")).toMatchObject({
    error: expect.stringContaining("JSON"),
  });
  expect(markedEvent('__EVENT={"args":{}}')).toMatchObject({
    error: expect.stringContaining('no "event"'),
  });
});

test("without a shell the model has no bash tools", async () => {
  const t = await testApp(tally, {
    models: {
      complete: (_alias, _messages, tools) => {
        expect(tools).toEqual(["add", "reset", "view_scene"]);
        return "No.";
      },
    },
  });
  await t.send("ask", { question: "Count for me." });
  expect(t.completions()).toHaveLength(1);
});

test("one model call starts a loop that raises events by itself", async () => {
  const t = await testApp(tally, {
    shell: true,
    models: runsOnce("bash_background", {
      label: "Fibonacci",
      command: fibonacci("0.01", 8),
    }),
  });
  await t.send("ask", { question: "Add the Fibonacci numbers up to 8." });
  // 1 + 1 + 2 + 3 + 5 + 8, with the model called twice: the tool, the reply.
  expect(t.view("count")).toBe(20);
  expect(t.completions()).toHaveLength(2);
  expect(t.view("loop.tasks")).toMatchObject([
    { label: "Fibonacci", status: "done" },
  ]);
  expect(t.explain()).toContain("model (add), shell");
});

test("cancel stops a background command", async () => {
  const t = await testApp(tally, {
    shell: true,
    models: runsOnce("bash_background", {
      label: "Forever",
      command: `while true; do echo '__EVENT={"event":"add","args":{"by":1}}'; sleep 0.02; done`,
    }),
  });
  // Not t.send: it waits for every task, and this one never ends.
  void t.engine.dispatch("ask", { question: "Count up." }, "scene", "s1");
  const task = () => {
    const tasks = t.view("loop.tasks");
    const first = Array.isArray(tasks) ? tasks[0] : undefined;
    return isRecord(first) ? first : undefined;
  };
  await until(() => Number(t.view("count")) >= 3, "the loop to count");
  const id = readString(task()?.id) ?? "";
  await t.send("loop.cancel", { id });
  await until(() => task()?.status === "cancelled", "cancelled");
  const stopped = Number(t.view("count"));
  await Bun.sleep(100);
  expect(t.view("count")).toBe(stopped);
});

test("bash waits and reports; only the model's tool events may be raised", async () => {
  let result = "";
  const t = await testApp(tally, {
    shell: true,
    models: {
      complete: (_alias, messages) => {
        if (firstStep(messages))
          return {
            calls: [
              {
                name: "bash",
                args: {
                  command: `echo hello; echo '__EVENT={"event":"add","args":{"by":4}}'; echo '__EVENT={"event":"ask","args":{"question":"x"}}'; exit 3`,
                },
              },
            ],
          };
        result = String(
          [...messages].reverse().find((message) => message.role === "tool")
            ?.content ?? "",
        );
        return "Done.";
      },
    },
  });
  await t.send("ask", { question: "Run it." });
  expect(t.view("count")).toBe(4);
  expect(JSON.parse(result)).toMatchObject({
    exitCode: 3,
    output: "hello\n",
    events: ["add -> 4", "ask may not be raised from the shell"],
  });
});

test("a failing background command fails its task and tells the model", async () => {
  const t = await testApp(tally, {
    shell: true,
    models: runsOnce("bash_background", {
      label: "Broken",
      command: "echo oops >&2; exit 2",
    }),
  });
  await t.send("ask", { question: "Go." });
  expect(t.view("loop.tasks")).toMatchObject([
    { label: "Broken", status: "failed", error: "exit code 2: oops" },
  ]);
  expect(t.notes()).toContain('The task "Broken" failed: exit code 2: oops');
});

test("a command never sees the run's credentials or the runtime's address", async () => {
  const secrets = {
    AGRT_AUTH_TOKEN: "rt-secret",
    PORTAL_BEARER_TOKEN: "bearer-secret",
    RT_URL: "http://rt.invalid",
    OPENROUTER_API_KEY: "key-secret",
  };
  const before = { ...process.env };
  Object.assign(process.env, secrets);
  let result = "";
  try {
    const t = await testApp(tally, {
      shell: true,
      models: {
        complete: (_alias, messages) => {
          const last = messages.at(-1);
          if (firstStep(messages))
            return { calls: [{ name: "bash", args: { command: "env" } }] };
          result = String(last?.content ?? "");
          return "Done.";
        },
      },
    });
    await t.send("ask", { question: "Show the environment." });
  } finally {
    for (const name of Object.keys(secrets))
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
  }
  expect(result).toContain("PATH=");
  for (const [name, value] of Object.entries(secrets)) {
    expect(result).not.toContain(name);
    expect(result).not.toContain(value);
  }
});

test("the model can see the scene, and hears when a background command ends", async () => {
  let seen = "";
  const t = await testApp(tally, {
    shell: true,
    models: {
      complete: (_alias, messages) => {
        const last = messages.at(-1);
        if (firstStep(messages))
          return {
            calls: [
              {
                name: "bash_background",
                args: {
                  label: "Two",
                  command: `echo '__EVENT={"event":"add","args":{"by":2}}'`,
                },
              },
            ],
          };
        if (String(last?.content).includes('"running":'))
          return { calls: [{ name: "view_scene", args: {} }] };
        seen = String(last?.content ?? "");
        return "Started.";
      },
    },
  });
  await t.send("add", { by: 5 });
  await t.send("ask", { question: "Add two in the background." });
  expect(JSON.parse(seen)).toMatchObject({
    count: expect.any(Number),
    "loop.tasks": [{ label: "Two" }],
  });
  expect(t.view("count")).toBe(7);
  expect(t.notes()).toContain('The task "Two" finished.');
});

test("a background command a signal stops says so, not 'exit code null'", async () => {
  const t = await testApp(tally, {
    shell: true,
    models: runsOnce("bash_background", {
      label: "Stopped",
      command: "kill -TERM $$; sleep 5",
    }),
  });
  await t.send("ask", { question: "Go." });
  expect(t.view("loop.tasks")).toMatchObject([
    {
      label: "Stopped",
      status: "failed",
      error: expect.stringContaining("stopped by SIGTERM"),
    },
  ]);
});
