# @portal-protocol/core/pi

Serves a [Pi](https://github.com/earendil-works/pi) agent over Portal. Each
Portal session gets one Pi session. Prompts, steers and cancels go to Pi,
and Pi's messages, tool calls, compaction and token usage come back as
Portal events. The server advertises `hydration: "events"`: a session the
process does not hold is rebuilt from the Portal log.

You create the Pi session. The package passes you a Pi `SessionManager` that
holds the conversation so far, and the tools it adds: `show_html`,
`show_scene`, `update_scene`, `scene_view` and `remove_scene`, for HTML cards and scenes
(turn them off with `scenes: false`). Ship the
[`scenes` skill](https://github.com/5d-tech/protocols/blob/main/.agents/bundle-skills/scenes/SKILL.md) in your agent so
the model knows how to use them.

```ts
import { createAgentSession } from "@earendil-works/pi-coding-agent";
import { createPiAgentServer } from "@portal-protocol/core/pi";

const agent = createPiAgentServer({
  name: "my-agent",
  cwd: process.cwd(),
  model,
  async createSession({ sessionManager, tools }) {
    const { session } = await createAgentSession({
      model, sessionManager, customTools: tools, /* ... */
    });
    return session;
  },
});

Bun.serve({ port: 8082, fetch: agent.fetch });
```

Two more tool sets map Portal features, for an agent to add to its
session's tools:

- `interactionTools(slot, filesRoot?)`: `ask_user` (a `question` request,
  answered with `respond`), `decline` (ends the turn as `declined`), and with
  a files folder `attach_file` (a file on `turnEnd.artifacts`).
- `triggerTools(slot)`: `skip_turn`, which ends a host's scheduled turn
  (sender `trigger`, handle `cron` or `resume`) as `skipped`. With
  `turnPrompt` and `senderNote`, the model is told who sent a prompt that
  was not the person's.

A turn resumed from the log with a question no one answered ends at once,
with a `question_interrupted` notice: it can no longer take a `respond`,
so the answer comes in a message. `interruptedQuestionNote` tells the
model, at the next turn, that the message may answer its question.

An agent with its own long-lived scene can install it in the opening turn
(`opening`), decide what the scene's input reads as (`customInput`), handle
some scene input itself without the model (`ownInput`), and write to the
scene from its own tools through the `slot` that `createSession` gets. It
can keep its scene markup out of the log (`htmlInputTools`) and write
Portal checkpoints with its own state (`checkpoint`), so a long session is
rebuilt, or resumed from a cut seed, without its whole log. A `beforeTurn`
hook runs before each turn reaches Pi, for example to read the run's model
facts again when the host can switch the model between turns.

With `files` (a session file store), prompts can attach files: each becomes
a note for the model, and an image becomes model image input for a model
that takes images. `filesRoot` adds a `publish_file` tool for files the
model writes in the session's files folder. See [AGENTS.md](AGENTS.md).

To use the PIC APIs in an axe sandbox (the model broker and the runtime
tools), add [`@5d-tech/agent-core/pi`](../../../agent-core). See
[morphy](https://github.com/5d-tech/agents/tree/main/morphy) for a whole agent.

Nothing is published to npm yet. A package in this repository's Bun
workspace can depend on it with `"@portal-protocol/core/pi": "workspace:*"`.
