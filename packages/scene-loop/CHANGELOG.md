# @5d-tech/scene-loop changelog

Changes to the package's API, newest first. The package is a spike; each
entry says what an app must change.

## Unreleased

### A turn can limit how long the model thinks

- **New.** `turns.reasoningEffort` (`none` to `xhigh`) and
  `turns.maxTokens` go with every model call of a turn, as
  `reasoning_effort` and `max_completion_tokens` (ModelBroker.md). Without
  them the request is as before. An agent that answers in real time should
  set a low effort: some models otherwise reason for minutes over a short
  answer. `t.completions()` in `@5d-tech/scene-loop/testing` shows both.

### A task gets the images a runtime tool returns

- **New.** `RuntimeResult.images`: the image parts of a runtime call's
  result, base64, as @5d-tech/agent-core's `RuntimeImage`. A task that fetches an image
  with `web_fetch` now gets its bytes. Nothing to change in an app.

### Long timers wake a sleeping sandbox

- **New.** An `at` or `daily` timer two minutes or more away is also stored
  in the runtime with `schedule_resume` (RuntimeMCP.md, "Scheduled
  resumes"). The runtime's `trigger` prompt (`handle: "resume"`) runs the
  timer's event in the chat that set it and ends the turn `skipped`. The
  local clock still fires it while the agent runs; the first of the two
  runs the event once. The loop cancels the resume when the timer goes
  away, and reads the pending resumes again after a restart. Nothing to
  change in an app. To skip the owner's question, request
  `runtime.schedule: ["resume"]` in `agent.json`.
- **New.** `isResumeTrigger(history, turnId)`, and `t.resume(text)` in
  `@5d-tech/scene-loop/testing` to deliver a resume in a test.

### Tasks and timers belong to a chat

The app never names a session; the loop does.

- **Changed.** A task belongs to the session of the event that starts it.
  `loop.task(label, work, { key? })` takes no session, and
  `Task.sessionId` is a `string`. An event of no session (a module's
  `resume`) cannot start a task: `loop.task` throws there. Before, a task
  started by a timer had no session.
- **Breaking.** Timers are per session. The loop works out `timers` for
  each open chat (with that chat's `session` state and `sessionId`), and
  fires each timer into its own chat. A chat gets its timers when it opens,
  and they stop when it closes. With no open chat, no timer fires; a timer
  that came due meanwhile fires when a chat opens. A timer from `app`
  state is in every open chat, so its handler must do its work once (a
  task `key`, or state that the first run changes). Before, timers had no
  session and fired once with no chat open.
- **New.** A task's runtime call that waits for the owner's approval is a
  block of no turn in the task's chat (Portal.md, "Blocks"). The
  `blocked` event carries the runtime's card unchanged, a `recheck` wakes
  the next retry, and `unblocked` carries the outcome. The agent's card
  lists `blocks`.
- **Changed.** A task's approval wait has a budget, as a turn's has
  (`DEFAULT_APPROVAL_WAIT`: a retry every 5 s, 2 min per task). When it
  runs out, `task.runtime.use` returns an error result. Before, a task
  waited for ever.
- **New.** `serveApp` and `testApp` take `approvalWait`. `testApp` takes
  `runtime`, and has `t.blocks()`, `t.recheck(blockId)` and
  `t.close(session)`.
- **New.** After a restart, an open block that no task of the process
  waits on is closed as `expired`.
