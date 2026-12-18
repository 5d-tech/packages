# @portal-protocol/core/pi

Serves a [Pi](https://github.com/earendil-works/pi) agent
(`@earendil-works/pi-coding-agent`) over Portal. Pi owns the agent: its
loop, tools, skills, compaction and retries. This entry point of the SDK maps Portal onto
Pi sessions and does nothing else. It is independent of PIC. For the model broker and the
runtime tools, see `@5d-tech/agent-core/pi`.

## Modules

```
server.ts       createPiAgentServer: one Pi session per Portal session, `hydration: "events"`
turn.ts         runTurn: one Portal turn on a Pi session (prompt, steer, cancel, events, usage)
history.ts      sessionFromHistory: a Pi session manager rebuilt from the Portal log
scenes.ts       sceneTools: show_html, show_scene (with fileAccess), update_scene, scene_view, remove_scene; SceneSlot
files.ts        session files to Pi: attachment notes, files: references in text, image input
file-tools.ts      fileTools: publish_file, for a file the model wrote in the files folder
interaction.ts     interactionTools: ask_user (question request), decline, attach_file (turnEnd.artifacts)
references.ts      fileReferences (files a message names: published, attached), htmlFenceCards
triggers.ts        triggerTools (skip_turn), senderNote, turnSender, restoredQuestion,
                   interruptedQuestionNote
json.ts         jsonObjectFrom: untrusted JSON read as a JSON object
```

## How a turn maps

| Portal | Pi |
|---|---|
| `prompt` (text, and `files:` attachments and references) | `session.prompt`, with a note per file and, for a model with image input, the images |
| `steer` | `session.steer` after a Pi turn ends; a steer left over at the end starts another prompt in the same turn |
| `cancel` | `session.abort` |
| assistant message, text and thinking deltas | `message_start` / `message_update` / `message_end` |
| tool call with input, output and text content | `tool_execution_start` / `tool_execution_end` |
| `notice` | `compaction_start`, and `compaction_end` when it fails |
| `turnEnd.usage` | the sum of assistant and compaction usage (cached input counts as input) |
| `custom` (scene input) | `session.prompt` with the SDK's `sceneInputText` |
| `sceneRejected` | a hidden message to Pi at its next turn (`sceneDeclinedText` / `sceneUnsupportedText`) |

The Portal log is the source of truth. A session the process does not hold
(after a restart, or on another replica) is rebuilt from the log with the
SDK's `transcriptFromEvents`, then handed to the caller's `createSession`.
Pi's own compaction summary is not in the log, so a rebuilt session is
compacted again when it is large.

## Session files

With `files` (the SDK server's store and limits), the agent has session files
(Portal.md, "Files"):

- Each file a prompt names, as a `resource` attachment or as a `files:`
  reference in its text, adds a note to the prompt text. With `localFile`
  (for example `FilesRootStore.localPath` from `@5d-tech/agent-core`), the note
  gives the file's local path, and the turn waits for a file that the host is
  still fetching.
- For a model with image input (`model.input` has `image`), each PNG, JPEG,
  GIF or WebP image a prompt names, up to 5 MiB, is model image input, read
  with `ctx.readFile`. A rebuilt session gets the images of earlier
  attachments back. A steer gets notes only.
- With `filesRoot` (the session's files folder, axe's FILES_ROOT), the
  session gets the `publish_file` tool: the model publishes a file it wrote
  there, so its `fileAdded` comes before the message that names it with
  `files:<path>`. A reference resolves at its place in the log, so a file
  the host publishes later stays a broken reference in that message.
- `show_scene` takes `fileAccess`, the folder prefixes of session files the
  scene may read; a folder's binary files are published as session files.

## Scenes and HTML cards

On unless `scenes: false`. The server passes the scene tools to
`createSession` in `tools`; the caller hands them to Pi as `customTools`. The
card advertises `scene.v1`, a scene's input runs as a turn, and a declined
scene reaches the model at its next turn. The tools write through a
per-session `SceneSlot`, which holds the running turn and the current scene;
a rebuilt session finds its scene in the log. The tool-call event of
`show_html` and `show_scene` keeps the size of `html`, not the markup.

Four hooks let an agent build its own scene on top (see `morphy` in
5d-tech/agents):

- `opening(ctx)` runs the opening turn of every new session without Pi, for
  example to install a scene before the person types. The opening turn is
  left out of the conversation Pi sees.
- `customInput(input)` decides what a scene's input reads as to the model,
  at its own turn and in a session rebuilt from the log (default: the SDK's
  `sceneInputText`).
- `ownInput: { handles, run }` runs some scene input without Pi or the
  model, for example a deterministic save of what the person typed. A turn
  needs only `turnStart` and `turnEnd`; `run` records what it did as a tool
  call. `handles` must depend on the input alone: a rebuilt session uses it
  to leave those turns out of the conversation Pi sees.
- `createSession` gets the session's `SceneSlot`, so the agent's own tools
  can write to the running turn and the current scene.

Tools set their turn's `turnEnd` through `slot.outcome`: a stop reason
(`declined`, `skipped`) and artifacts. A tool that ends the turn returns
`terminate: true`, so Pi stops after its batch. `turnPrompt(ctx, prompt)`
changes what the model reads as a turn's prompt (not the log). A turn
resumed from the log with an unanswered question ends without Pi, with a
`question_interrupted` notice; `interruptedQuestionNote` is the next turn's
note to the model.

Two more options:

- `htmlInputTools`: more tools whose `html` input the log keeps as its size
  only, as for `show_html` and `show_scene`, also inside array items (a list
  of patches). For tools whose markup a scene carries already.
- `checkpoint({ ctx, slot, turnsSince })`: asked at the start of each turn.
  Return `{ summary, harness }` to append a Portal checkpoint through the
  previous turn's end, with the agent's own state as `harness`. A rebuilt
  session starts from the newest checkpoint (the SDK's transcript does
  this), `createSession` gets `request.checkpoint` (its `harness` and the
  events after it), and the SDK accepts cut seeds.

The tool descriptions are brief. The guidance (how to write a card, the
`scene` document API, the limits) is the `scenes` skill at
`.agents/bundle-skills/scenes` in the protocols repository. An agent copies it into its
bundle's `.agents/skills/`. The skill names all five tools: an agent that
removes some of them (as `morphy` does) ships its own skill
instead, or its model calls a tool that is not there.

## Test

The tests are in `tests/pi/` of the SDK package. Run these from `packages/portal-protocol`:

```sh
bun test tests/pi  # a real Pi session over HTTP, against a fake model
bun run typecheck
```

## Rules

- Import only the SDK (`@portal-protocol/core/v1`) and the Pi packages. Nothing in `src/v1` imports from here, so a client that never uses Pi does not load it. No agrt runtime code: that
  belongs in `@5d-tech/agent-core/pi`.
- The Pi packages are optional peer dependencies of `@portal-protocol/core`: the agent picks the Pi version.
- Read what Pi hands over (tool arguments, tool details) as untrusted JSON.
