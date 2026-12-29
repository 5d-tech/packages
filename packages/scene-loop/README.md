# @5d-tech/scene-loop

A spike: an agent with a scene, written as an event loop. A coding agent
building one should read the build-agent skill's
[scene-app.md](https://github.com/5d-tech/protocols/blob/main/.agents/skills/build-agent/scene-app.md). The
guide is [@5d-tech/scene-loop](https://github.com/5d-tech/protocols/blob/main/docs/content/pages/sdks/scene-loop.mdx).
It sits on the scene kit in `@5d-tech/agent-core` (the wire) and the SDK's
`createAgentServer` (Portal). It does not run on Pi.

## The model

| Noun | What it is |
|---|---|
| **State** | The app's data, owned by your code: `state.app` for the app, `state.session` per chat. |
| **Views** | Pure functions from state to what the scene draws. The loop runs them after every event and sends only what changed, to every open scene. Never written by hand. |
| **Events** | Every input: the scene, the model's tools, timers, tasks. Each has one handler, which is code. Events run one at a time. |
| **Turns** | The conversation model, one turn at a time per chat. A handler schedules a turn (`loop.turn`) and never waits for its answer; the turn's end is an event (`turn.end`). |
| **Tasks** | Background work (`loop.task`) of one chat, shown in its scene. A task never changes state: it emits events. |

A model is called in exactly three places:

| Where | Model | Who waits |
|---|---|---|
| `loop.decide` in a handler | a `systemone` alias (Jev) | the handler: one short typed call |
| a turn | `turns.model` | nobody: it is queued, and its end is an event |
| `task.run(worker)` or `task.complete` | any llm alias | the task, in the background |

## Which piece to write

| The input… | Write |
|---|---|
| changes data the scene shows (save, tick, delete, settings) | an event that changes state; a view shows it |
| needs judgment, language or knowledge | an event that calls `loop.turn` |
| is something the model should know but not answer now | `loop.note` |
| takes more than a second (a model call, a fetch, an import) | `loop.task`; it emits an event when done |
| is something the model may also do from the chat | list the event in `turns.tools` |
| repeats, waits, or runs on a schedule the person asks for in words | `turns.shell`: the model starts a command that raises the events itself |
| is free text that is sometimes an action, sometimes a question | a `prompt` handler that routes with `loop.decide`: see `triage` in 5d-tech/agents |
| happens at a time | `timers`, derived from state; each chat has its own |
| needs the scene's browser | `loop.request` (better from a task) |
| is a sound, an animation or a toast | `loop.cue` |

## An app

```ts
import { sceneApp } from "@5d-tech/scene-loop";
import { Type } from "typebox";

export const tally = sceneApp({
  title: "Tally",
  html: HTML,
  // Optional: files the document loads by relative URL (a big library, a
  // model). The scene becomes a bundle; the host serves them.
  // assets: { "three.min.js": bytes },
  state: { app: { load: () => ({ count: 0 }) } },
  views: { count: { of: ({ app }) => app.count, model: true } },
  // Each event in `on(...)`, so its `args` schema types its handler.
  events: (on) => ({
    add: on({
      description: "Adds to the tally.",
      args: Type.Object({ by: Type.Integer() }),
      run: ({ args, app }) => {
        app.count += args.by;
        return app.count; // the reply to the scene (or the tool result)
      },
    }),
    ask: on({
      args: Type.Object({ question: Type.String() }),
      run: ({ args }, loop) => {
        loop.turn(args.question); // queued; returns at once
      },
    }),
  }),
  turns: {
    model: "default",
    system: "You keep a tally with the person.",
    tools: ["add"],
  },
});
```

What the model can use, by where it acts:

| Where | The app's events | The runtime's tools (RT) | A shell |
|---|---|---|---|
| a turn | `turns.tools` | with `turns.runtime: true` | with `turns.shell: true`, in a sandbox |
| a task (your code) | `task.emit` | `task.runtime`, when the host serves RT | your code's own |
| a shell command | `turns.tools`, by `__EVENT=` lines | never | |

`explain()` prints the same for an app.

Serve it: `const agent = await serveApp(tally, { manifestPath })`, then
`Bun.serve({ fetch: agent.fetch })`.

### A turn

`loop.turn(input, { mode, key, model, context, session })` queues a turn in
the event's chat. When the model is free, the loop sends it:

```
system:   turns.system + turns.context(state now) + options.context
tools:    turns.tools (each event's args schema) + view_scene
          + show_tools/use_tool if turns.runtime + bash/bash_background if turns.shell
limits:   turns.reasoningEffort and turns.maxTokens, when set
messages: the chat so far + the notes since the last turn + the views the
          model reads + the input; later steps add what changed in those views
```

The model's tool calls run the same handlers the scene uses. Its answer is
the agent's message in the chat, and a `turn.end` event
(`{ turnId, text, stopReason }`) that the app may handle. Modes say what
happens while a turn runs: `queue` (default), `steer` (joins it), `replace`
(a queued turn with the same `key`), `interrupt` (cancels it). `turns.run`
replaces the default tool loop with your own.

### What the model sees of the scene

A view with `model: true` is read by the model too. At the start of a turn
it gets every such view (`The scene shows: - count: 88`). Before each later
step of the same turn, it gets only what changed, whether the model's own
tools changed it or a task or a timer did (`count: 88 → 118`). A function
in place of `true` puts a large view in a few words:

```ts
todos: { of: ({ app }) => app.todos, model: (todos) => `${todos.length} open` }
```

Both go in the messages, never the system prompt, so the prompt's cached
prefix does not change. Every model also has `view_scene`, for the views it
does not read and for a full look. `turns.context` stays for what is not a
view.

### A shell

With `turns.shell: true`, and a host that allows it, the model also gets
`bash` (waits, 30 s at most) and `bash_background` (keeps running, as a
task the person sees and can cancel). A command raises an event by printing
one line:

```
__EVENT={"event":"add","args":{"by":3}}
```

Only the events in `turns.tools` may be raised this way, through the same
handlers as everything else. Other lines are the task's progress. So "add
the Fibonacci numbers every 5 seconds" costs one model call: the model
writes a loop, and the loop drives the app.

`serveApp` allows the shell only in a sandbox (the harness sets
`WORKSPACE_ROOT`), or with `shell: true`; `dev.ts` with `--allow-shell`.
The tools tell the model which interpreters are installed. A background
command stops when the agent restarts.

A command gets a short allowlist of environment variables (`PATH`, `HOME`,
the agent folders, locale), not the run's credentials or `RT_URL`. The
runtime's tools are the app's, used from a turn (`turns.runtime`) or a task
(`task.runtime`), not from a script.

This is hygiene, not a boundary. In an aex sandbox every process runs as
root, and the network adds the run's token to any request to the broker or
the runtime, so a command that sets out to call the runtime can. Grants and
approvals still apply there. Closing it means a command with no network
(`unshare -n`) as another user, or a runtime that can tell processes apart.

### Tasks and timers belong to a chat

The app never names a session; the loop does.

- **A task** belongs to the session of the event that starts it. Its scene
  shows it, it stops when that chat closes, and its runtime calls wait for
  approvals there. `loop.task(label, work, { key? })` takes no session. An
  event of no session (a module's `resume`) cannot start a task.
- **Timers** are per session. The loop works out the app's `timers` for
  each open chat (`scope` has that chat's `session` state and `sessionId`)
  and fires each one into its own chat, as if the chat raised the event.
  A chat gets its timers when it opens, and they stop when it closes: a
  closed chat gets no more work. A timer that comes from a chat's
  `session` state is that chat's only. A timer that comes from `app`
  state is in every open chat, so its handler must do its work once (see
  `reminder.due` in `assistant` (5d-tech/agents), and a task `key`).

```ts
state: { app: { load }, session: () => ({ endsAt: null }) },
timers: {
  // Only the chat that started the focus has the timer.
  "focus.end": ({ session }) =>
    session?.endsAt ? [{ at: session.endsAt }] : [],
},
```

### Long timers wake a sleeping sandbox

A sandbox can sleep, and the loop's own clock sleeps with it. So an `at` or
`daily` timer two minutes or more away is also stored in the runtime as a
scheduled resume ([RuntimeMCP.md, "Scheduled resumes"](https://github.com/5d-tech/protocols/blob/main/axe/specs/RuntimeMCP.md#scheduled-resumes)).
The app writes no scheduling code for it:

- The loop calls `schedule_resume` for the timer's next occurrence. A
  `daily` timer gets a new resume after each run. A timer less than two
  minutes away, and an `every` timer, stay on the local clock only.
- When the resume is due, the runtime wakes the agent with a prompt of
  sender `{ kind: "trigger", handle: "resume" }` in the chat that set the
  timer ([Portal.md, "Scheduled turns"](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md#scheduled-turns)).
  The timer's event runs in that chat, and the turn ends `skipped`, with no
  model call. A resume that the model asked for is an ordinary turn.
- While the agent runs, the local clock fires the timer too. The first of
  the two runs the event, once: the loop cancels the resume when the local
  clock fires first, and when the timer goes away (its state changed, or
  the chat closed). A resume whose timer went away while the agent slept
  does nothing.
- After a restart, the loop reads the chat's pending resumes
  (`list_scheduled_resumes`), so it does not store a timer twice, and
  cancels the ones whose timer went away. When it cannot read them, it
  stores no resume until the next start, since a new one could be a
  duplicate.
- The model does not read these resumes in the conversation: code
  answered them.
- Without the `schedule:resume` grant, the first `schedule_resume` asks the
  owner, as a task's gated call does: a block in the timer's chat. If the
  owner declines, that chat's long timers stay on the local clock and the
  owner is not asked again until the agent restarts. A wait that runs out,
  or an approval that comes after the timer's time, is not a refusal. Request `runtime.schedule: ["resume"]` in
  `agent.json` to skip the question. With no runtime, or none that offers
  the tools, every timer is on the local clock.

A timer from `session` state does not survive a restart (the state is in
memory), so its resume does nothing when it arrives. Keep a timer that must
wake a sleeping sandbox in `app` state.

### Approvals

A runtime call that needs the owner's approval waits for them, in a turn
(`turns.runtime`) and in a task (`task.runtime.use`). While it waits, it is
a block on the wire ([Portal.md, "Blocks"](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md#blocks)),
so the agent's card lists `blocks`:

- **In a turn**, the call's tool card is blocked; see @5d-tech/agent-core's
  `createRuntimeRound`.
- **In a task**, the task's chat gets a block of no turn. Its `blocked`
  event carries the runtime's approval card unchanged, a `recheck` from
  the host wakes the next retry at once, and `unblocked` carries the
  outcome. The scene shows the task as `waiting`. Only the task's chat
  sees the wait: an approval belongs to one chat.

Retries are paced the same way everywhere: one in flight, one every
`pollMs` (5 s), at once on a `recheck`. A turn's or a task's budget
(`budgetMs`, 2 min, for all its calls) loses only the time that really
passed. When it runs out, the call ends as an error result that says it
still waits. `serveApp` and `testApp` take `approvalWait` to change both.
After a restart, an open block that no task waits on is closed as
`expired`.

### The chat box

Without `prompt`, every chat message is a turn. With it, the handler
decides: a string it returns is the agent's reply with no model call, and a
`loop.turn` inside it runs the model in the prompt's own turn.

## Modules

A module is a reusable part of an app, with its own state, events, views
and timers, and what it offers the model:

```ts
import { defineModule } from "@5d-tech/scene-loop";

export const counter = () =>
  defineModule({
    name: "counter",
    state: { app: { load: () => ({ count: 0 }) } },
    views: { count: { of: ({ app }) => app.count, model: true } },
    events: (on) => ({
      add: on({
        args: Type.Object({ by: Type.Integer() }),
        run: ({ args, app }) => (app.count += args.by),
      }),
      get: on({ run: ({ app }) => app.count }),
    }),
    model: { tools: ["add"], system: "Use counter_add to count." },
    resume: ({ app }, loop) => { /* pick up what a restart interrupted */ },
    close: ({ sessionId }, loop) => { /* a chat closed */ },
  });

sceneApp({ ..., modules: [counter()], turns: { ..., tools: ["counter.*"] } });
```

- **Its state is its own.** In a module's handlers, `app` and `session` are
  the module's state; it never sees the app's or another module's. Others
  read and change it through its events: `await loop.emit("counter.get")`.
- **Its names are under its own.** Events become `counter.add`, views
  `counter.count`. Two modules with one name, or two events, views or timers
  with one name, are refused when the app is declared.
- **Each event still has one handler.** Modules are wired together by
  configuration that names events (`images({ onReady: "screen.image" })`),
  never by listening for each other's events.
- **Its tools are offered, not given.** The app lists `"counter.*"` (or
  single events) in `turns.tools`. Its `system` text is added only when the
  model gets one of its tools.
- **Order.** The views the model reads come in the app's order, then each
  module's, in the order of `modules`.
- **Hooks.** `resume` runs once the agent starts and the module's state is
  loaded. `close` runs when a chat closes; the module's state for that chat
  is dropped after it. Both are events (`counter.resume`), raised by the
  loop only.

Keep a module's core (the work itself: patching a tree, fetching an image,
summarizing) in plain functions that do not import the loop, so a Pi agent
or a hand-written server can use them too. The module is the thin part that
gives them state, events and views.

## The scene

The scene's HTML gets `window.kit`: the scene kit's API, plus

```js
kit.send(name, args)          // raise an event; resolves with its reply
kit.view(name, fn)            // a view, now and on every change
kit.family(name, fn)          // a family view's members, as (key, value)
kit.onTurn(fn)                // { active, queued } for this chat's model
kit.onTask(fn)                // [{ id, label, status, progress, error }]
kit.cancelTask(id)
kit.onAnswer(fn)              // the agent's chat messages, as text
kit.onCue(name, fn)           // loop.cue, live only
kit.handle(name, fn)          // answer loop.request
```

A scene's frame runs with `sandbox="allow-scripts"`, so a `<form>` never
submits: use a button and the Enter key.

## Testing

```ts
import { testApp } from "@5d-tech/scene-loop/testing";

const t = await testApp(tally, { models: { complete: () => "It is 3." } });
await t.send("add", { by: 3 });
expect(t.view("count")).toBe(3);
expect(t.completions()).toEqual([]); // a button costs no model call
await t.send("ask", { question: "How much?" });
expect(t.turns()).toEqual(["How much?"]);
await t.clock.advance("30m");        // fires timers on the way
console.log(t.explain());            // the event table, with what each did
```

With `runtime` (a fake `RuntimeTools`) and `approvalWait`, `t.blocks()`
lists the block events of tasks' gated calls, and `t.recheck(blockId)`
wakes one, as the host does once the owner decided. `t.close(session)`
closes a chat: its turns, tasks and timers stop.

`fakeModels` scripts completions (text, or tool calls) and decisions (a
choice, a score, or `{ choice, probability }` for an unsure one).

## The examples

They are in [5d-tech/agents](https://github.com/5d-tech/agents), each a
package of its own:

| Example | Shows |
|---|---|
| [`tally`](https://github.com/5d-tech/agents/tree/main/tally) | the smallest app: events, a view, one event that is a turn, the events as the model's tools, and a shell for anything that repeats |
| [`cube`](https://github.com/5d-tech/agents/tree/main/cube) | a cube on a 3D plane (a canvas, no library) that the keys and the model drive with the same events; the model reads the cube's pose; with a shell, a choreography is one model call |
| [`assistant`](https://github.com/5d-tech/agents/tree/main/assistant) | to-dos and reminders in a file; workers on a `fast` alias in tasks; timers derived from state (reminders, a 07:30 briefing in each chat that asked for one); the runtime's calendar from a task; cues; `turn.end` as a view |
| [`triage`](https://github.com/5d-tech/agents/tree/main/triage) | a to-do inbox whose chat box and capture box are routed by Jev: code acts when Jev is sure, the model answers the rest, urgent input interrupts |
| [`croaker`](https://github.com/5d-tech/agents/tree/main/croaker) | a character in a three.js scene: the panel and keys are code, a poke or a message is a turn, and three.js is an asset of the scene, so the scene draws without waiting for the agent |

Each of the first four has a `dev.ts` that serves it in the local scene
host (`tools/scene-host` in 5d-tech/agents), from the example's folder:

```sh
bun run dev -- --fake-model                    # http://localhost:4760
bun run dev -- --fake-model --allow-shell      # tally, cube: the model gets a shell here
OPENROUTER_API_KEY=… bun run dev               # the model agent.json recommends
OPENROUTER_API_KEY=… bun run dev -- --decide-with default   # triage, off the platform broker
```

As axe agents, in a sandbox with the platform's broker: `bun run build`
bundles `main.ts` into `dist/agent.js`, then `aex run . --web`.

Jev is served only through the platform broker. Outside it, `--decide-with`
lets an llm alias stand in, uncalibrated (every probability is 1).

## What this spike does not do

- **Session state is in memory.** `state.session` starts again after a
  restart; only `state.app` is saved, by the app.
- **A turn the loop starts is a prompt sent by the agent** (`promptAsAgent`),
  so the chat shows its input as the agent's. A protocol change would let it
  name the scene input it answers.
- **The model's history is what was said.** Past turns' tool calls are not
  given back to the model, only the messages and notes.
- **A handler that waits holds the queue.** `decide` is short; `request` and
  `emit` from a handler wait in line. Long work belongs in a task.
- **No generated scene types** (`sceneKitTypes` covers the kit's calls, not
  the loop's events and views yet).
- **Background commands do not survive a restart**, and are not started
  again: they may have side effects.
- **Pi agents.** The loop needs its own server, for `promptAsAgent` and the
  prompt handler.
