# @portal-protocol/core — the portal.v1 SDK

`portal.v1` is a protocol for talking to agents over plain HTTP: JSON
requests, Server-Sent Events for streaming, sessions as resources. This
package is its TypeScript SDK — a client, a server engine, a deterministic
fixture agent, and a black-box conformance suite. Its one runtime
dependency is `@noble/hashes` (portable SHA-256), and it is portable:
browsers, Bun, and Node 18+ (anything with `fetch` and `ReadableStream`).
Node-only helpers are in `@portal-protocol/core/v1/node`.

```ts
import { AgentClient, createAgentServer } from "@portal-protocol/core/v1";
```

This README is the practical guide. The documents around it:

| Document | Role |
| --- | --- |
| `portal/specs/Portal.md` | The normative spec — every MUST/SHOULD lives there |
| `portal/specs/main.tsp` | Schema source of truth (TypeSpec; see `portal/specs/README.md`) |
| [`portal/specs/HTML_SNIPPETS.md`](https://github.com/5d-tech/protocols/blob/main/portal/specs/HTML_SNIPPETS.md) | Guide to HTML cards (non-normative; the rules are in `Portal.md`) |
| [Repository examples](https://github.com/5d-tech/agents/tree/main) | Runnable agents and clients including [prototype](https://github.com/5d-tech/agents/tree/main/prototype), [Codex](https://github.com/5d-tech/agents/tree/main/codex), and [resume](https://github.com/5d-tech/agents/tree/main/resume) |
| [`AGENTS.md`](https://github.com/5d-tech/packages/blob/main/packages/portal-protocol/AGENTS.md) | Package conventions, for coding agents |

## The model in five ideas

**Sessions are resources.** An agent lives at a base URL; appending
`/portal.v1/` reaches the protocol deterministically. `GET /` returns the
agent card (identity, capabilities, hydration mode), `POST /sessions`
creates a session, and everything else happens under `/sessions/{id}`.

**Clients send commands; agents emit events.** A command (`prompt`,
`steer`, `cancel`, `respond`) is a request the agent may refuse. An
accepted command produces a cascade of events — starting with exactly one
*input echo* mirroring the command — delivered on the session's SSE stream.
Commands carry a client-generated `commandId` and are idempotent: retrying
an indeterminate send with the *same* id replays the original ack instead
of double-executing.

A client can add `expiresAt` to limit how long a command can wait before the
server accepts it. After that time, `GET
/sessions/{sessionId}/commands/{commandId}` distinguishes an accepted command
from a command that never entered the session ledger. This lets a durable client
recover an uncertain dispatch without using elapsed time as proof.

**Durable vs transient events.** Durable events carry a contiguous
`sequence` and form the session's permanent log: echoes, turn boundaries,
final messages (`messageEnd`), tool calls, requests. Transient events
(`textDelta`, `thinkingDelta`, `catchUp`) carry no sequence — they exist
only to animate a live rendering, and the durable log is complete without
them (`messageEnd` content supersedes assembled deltas). `isDurable(event)`
is the discriminator.

**The log is the session.** In the default `hydration: "events"` mode, the
agent is a pure function over its durable log. The server keeps no
authoritative state: if the process dies, any client holding the log
reconstitutes the session with a single `PUT` and continues — mid-turn
prefixes included. This is the property everything else stands on.

**Forking is creation with history.** `POST /sessions` with an `events`
array creates a *new* session that adopts the given log. Truncate the log
before sending and you have time-travel; send it to a different agent
instance and you have migration. Crash recovery and forking are the same
adoption machinery.

## Quickstart

An agent is one async function. The engine owns every protocol obligation
(sequencing, idempotency, replay, one-active-turn, hydration); the brain
just narrates its work through the turn context:

```ts
import { createAgentServer, promptText } from "@portal-protocol/core/v1";

const server = createAgentServer({
  name: "greeter",
  description: "Greets whoever prompts it.",
  runTurn: async (ctx) => {
    const message = ctx.message();
    message.text(`Hello, ${promptText(ctx)}!`); // streams a transient delta
    message.end(); // durable messageEnd, content = accumulated deltas
  },
});

Bun.serve({ port: 8787, fetch: server.fetch, idleTimeout: 30 });
```

Talking to it:

```ts
import { AgentClient } from "@portal-protocol/core/v1";

const client = new AgentClient({ baseUrl: "http://localhost:8787" });
const session = await client.createSession({ platform: "cli" });

for await (const event of session.prompt("world")) {
  if (event.payload.type === "textDelta") {
    process.stdout.write(event.payload.text);
  }
}

await session.close();
```

Or skip the streaming and take the outcome:

```ts
const { text, turnEnd } = await session.promptAndWait("world");
```

## Building agents

### `createAgentServer(options)`

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | — | The card's `agent.name` (required) |
| `displayName`, `description`, `version`, `features`, `requires` | — | The rest of the card's `agent` block. `capabilities` is a deprecated alias of `features`; the retired hint values are left out |
| `identifier`, `publisher` | — | The card's `endpoint.identifier` and `endpoint.publisher` |
| `hydration` | `"events"` | `"events"` = pure function over the log; `"none"` = server-authoritative, sessions die with the process |
| `links` | — | The card's `links.repo`, `links.documentation` and `links.icon` |
| `icon` | — | The bytes of a PNG, JPEG or WebP icon, served at `GET <root>/icon`; the card then points `links.icon` at it. Any other image, or one over `ICON_MAX_BYTES`, is not served |
| `otherInterfaces`, `bundle` | — | The card's `links.otherInterfaces` and `links.bundle` |
| `bearerToken` | — | When set, every route except the card and the icon requires `Authorization: Bearer <token>`; failures get the spec's 401 challenge. The card lists a `bearer` sign-in method |
| `basePath` | `"/portal.v1"` | Mount prefix |
| `retryHintMs` | `1000` | SSE `retry:` hint sent on attach |
| `heartbeatMs` | `5000` | SSE comment heartbeats keeping quiet streams alive through proxy/host idle timeouts (Bun.serve severs at 10s by default — raise `idleTimeout` in `Bun.serve` too). `0` disables |
| `runTurn` | — | The brain (required) |

The returned `AgentServer` exposes `fetch` (a standard `Request →
Response` handler — mount it in `Bun.serve` or anything fetch-compatible),
`card()`, `promptAsAgent(sessionId, content)` (starts a turn the agent
injected to continue its own work, with the sender `agent`; `undefined`
while a turn is active or for a session the process does not hold; a
`TypeError` for content that is not well-formed Unicode), and
`dropSessionState(sessionId)` (test helper: simulate a crash by forgetting
in-memory state without closing the session). The `onSessionLoaded(sessionId,
history)` option is called once a `PUT` loaded a session from its log.

### The turn context

`runTurn(ctx)` is called once per accepted prompt, with the turn already
running; everything it emits lands in the cascade:

```ts
runTurn: async (ctx) => {
  // Elicitation: emit a request event, suspend until a respond command
  // answers it (rejects if the turn is cancelled while waiting).
  const answer = await ctx.request("question", {
    question: "Proceed?",
    options: ["yes", "no"],
  });
  if (answer.decision !== "yes") return { stopReason: "declined" };

  // Tool calls: created `pending` with complete input, then driven
  // through their lifecycle. Every status change is a durable event.
  const call = ctx.toolCall("search", { query: promptText(ctx) }, "Searching");
  call.inProgress();
  const hits = await search(promptText(ctx));
  call.complete({ count: hits.length });

  // Steering: content sent with `steer` commands mid-turn queues up here.
  for (const blocks of ctx.takeSteering()) {
    /* fold into the next model call */
  }

  const message = ctx.message();
  message.text(`Found ${hits.length} results.`);
  message.end();

  // Shape the terminal turnEnd: artifacts are the turn's explicit
  // return value for automation; usage feeds metering.
  return {
    artifacts: [{ name: "results", content: [textBlock(JSON.stringify(hits))] }],
    usage: { inputTokens: 100, outputTokens: 50 },
  };
},
```

The rest of the context: `ctx.signal` aborts when a cancel command is
accepted (check it in long loops); `ctx.history` is the durable log up to
and including this turn's prompt echo — for an events-mode agent it is the
*entire* memory, so derive conversation state from it, never from
variables that die with the process; `ctx.prompt` is the prompt's content
blocks; `ctx.notice(kind, message, level?)` emits out-of-band durable
notices.

Returning nothing is an ordinary `endTurn`. Throwing produces a terminal
`turnEnd` with `stopReason: "error"` — and the engine closes out anything
left dangling (e.g. a tool call abandoned mid-flight gets a terminal
`failed` status). To keep the tokens a failed turn already spent on that
`turnEnd`, throw `TurnFailedError` with `usage`:
`throw new TurnFailedError("model call failed", { usage })`. Brains never
write protocol events directly.

### Blocks

A block is a wait for something outside the conversation, such as an
owner's approval on the host ([Portal.md, "Blocks"](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md#blocks)).
List `blocks` in `features` when the agent emits them.

- In a turn: `call.block(blockId, kind, payload?)` blocks a tool call, and
  `ctx.block(...)` opens a block of no call. `ctx.waitForRecheck(blockId,
  ms)` waits for a `recheck` (or `ms`), and `ctx.unblock(...)` closes it.
- Outside a turn (background work): `server.block(sessionId, { blockId,
  kind, payload? })` opens a block of no turn, which changes how no turn
  ends. `server.waitForRecheck(sessionId, blockId, ms, signal?)` waits for
  its `recheck`, and `server.unblock(sessionId, { blockId, outcome,
  result? })` closes it.
- `onRecheck` is called for each accepted `recheck`; `server.openBlocks`
  lists the open blocks.
- A `result` that is not a valid `BlockResult` is left out of the
  `unblocked` event, and the server logs it. The block still closes.

### Invalid events

The server checks each durable event before it writes it. When the agent's
code emits one that is not valid Portal (a tool output that is text, for
example), the call throws `InvalidEventError` and nothing is written, so a
client never gets an event it cannot read. If the turn does not catch it, the
turn ends with `stopReason: "error"`.

### Authentication

Set `bearerToken` and the engine enforces the spec's challenge behavior:
bare `WWW-Authenticate: Bearer` when credentials are absent,
`error="invalid_token"` when they are wrong. The card stays public — it is
discovery surface — and lists a `bearer` method in `endpoint.auth`. For
cookie or richer auth, wrap `server.fetch` in your own handler.

For user sign-in ([Portal.md, "Authentication"](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md#authentication)),
set `auth: { required, resourceMetadata }`. The engine puts it on the card
as an `oauth` sign-in method and adds `resource_metadata` to its `401` challenges. It does not verify user
tokens, publish the metadata, or bind sessions to subjects; do that in front
of `server.fetch` (see [`bank-auth`](https://github.com/5d-tech/agents/tree/main/bank-auth) in 5d-tech/agents).

The engine never percent-decodes a session ID in a route path: a segment
outside the session ID rule gets `404 session-not-found`.

Helpers for both sides, each pinned by
[`auth-vectors.json`](https://github.com/5d-tech/protocols/blob/main/portal/specs/auth-vectors.json): `parseBearerChallenge`
and `bearerChallenge` (which forms one, for a layer that checks user tokens),
`protocolRoot`, `protectedResourceMetadataUrl`,
`authorizationServerMetadataUrls` (the order a client tries), `resourceMatches` (the
client's check before it signs in), `parseCardAuth` (the card's
`endpoint.auth`), `parseLegacyCardAuth` (the deprecated flat `auth`),
`parseAuthorizationRequest`, and `isValidSessionId`.

### The card, and fronting another agent

The card has an `agent` block (what the agent is) and an `endpoint` block
(how this root serves it), plus `links`
([Portal.md, "Agent card"](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md#agent-card)). During the
deprecation window `card()` also writes the old flat members, and
`parseAgentCard` reads each block, falling back to the flat members only
for a block that is absent. The server sends an `ETag` with the card and
answers a matching `If-None-Match` with `304`.

A host that serves the protocol root of an agent behind it builds its card
with `intermediaryCard(engineCard, { endpoint, links })`: it copies the
engine's `agent` block (unknown members included), `links.repo` and
`links.documentation`, and takes everything else from the host. Add the
flat members with `withLegacyCardFields(card, { maxTotalBytes })`.

## Building clients

### `AgentClient`

```ts
const client = new AgentClient({
  baseUrl: "https://agents.example.com/@acme/helper", // postfix appended automatically
  bearerToken: token, // optional
  sender: { kind: "user", handle: "@erik" }, // attached to every command
  fetch: customFetch, // optional injection (tests, proxies)
});

const card = await client.card(); // { protocol, agent, endpoint, links? }
const session = await client.createSession({ platform: "web", uuid: deviceId });
```

### `AgentSession`

The session object owns the client half of the protocol: it maintains the
SSE subscription (auto-reconnecting from the last consumed cursor, deduping
at-least-once redelivery), accumulates the durable log, and retries
indeterminate commands with the same `commandId`.

- `session.log` — the durable events consumed so far. **Persist this**; it
  is the hydration payload (see the recipes below).
- `session.lastSequence` — the resume cursor; `session.state` — the latest
  server-reported `SessionState`; `session.id`.
- `session.connect()` — opens the subscription and resolves once the
  server has acknowledged it. `prompt()` awaits this internally, so you
  only call it yourself when you want events before your first prompt
  (e.g. after forking, to drain the adoption cascade).
- `session.onEvent(listener)` — every event, durable and transient;
  returns an unsubscribe function. This is the firehose for renderers and
  multi-device mirrors; `prompt()`'s iterator only yields the *current
  turn's* cascade.
- `session.prompt(content, { turnId? })` — async generator yielding the
  turn's events through `turnEnd`; its return value is a `TurnOutcome`
  (`{ turnEnd, text }`). Pass your own `turnId` when you need it for
  `steer`/`cancel` while the turn runs. `promptAndWait(content)` is the
  run-to-completion convenience.
- `session.steer(turnId, content)` / `session.cancel(turnId)` — mid-turn
  commands.
- `session.respond(requestEvent, { content?, decision? })` — answer an
  elicitation:

  ```ts
  for await (const event of session.prompt("ask")) {
    if (event.payload.type === "request") {
      await session.respond({ ...event, payload: event.payload }, { decision: "yes" });
    }
  }
  ```

- `session.close()` — DELETE the session, then tear down locally (local
  teardown runs even if the DELETE fails). `session.dispose()` tears down
  the subscription without touching the server — use it when you intend to
  resume later.

### Errors

Typed refusals throw `PortalError` with `status` (HTTP) and `code` (the
spec's taxonomy: `turn-in-progress`, `session-not-found`,
`idempotency-conflict`, `hydration-insufficient`, …). Transport failures
are retried by `sendCommand` (same `commandId`, per the idempotency
contract) before surfacing.

When the response carries a `Retry-After` header (mostly with
`503 unavailable`), the error's `retryAfterMs` holds the delay in
milliseconds; otherwise it is `undefined`. The client never retries a
refused request on its own: on `unavailable` from `createSession`, the
caller decides whether and when to try again.

```ts
try {
  await session.promptAndWait("hi");
} catch (error) {
  if (error instanceof PortalError && error.code === "turn-in-progress") {
    // another client is mid-turn; subscribe and watch instead
  }
}
```

## Recipes

### Crash recovery (kill-and-rehydrate)

Persist `session.log` wherever you keep state. When the agent process is
gone (a command or subscribe returns `session-not-found`), reconstitute:

```ts
const session = await client.resumeSession(sessionId, persistedLog);
```

If the log you send leaves out events you hold — a platform that keeps
`thinkingEnd` traces in its store but does not replay them — say where you
stand, so the agent's counter continues from your high-water mark rather
than from the last event it received:

```ts
const session = await client.resumeSession(sessionId, seedLog, {
  lastSequence: storedHighWaterMark,
});
```

For an events-mode agent this rebuilds *everything* from the log —
conversation memory, the command-idempotency table, even an open turn: a
log whose last prompt has no `turnEnd` resumes that turn (the spec's
Adoption policy — recovery events like failed dangling tool calls are
emitted as ordinary events, so subscribe and render them like any others).
For `hydration: "none"` agents, `resumeSession(id)` without events merely
reattaches to a still-live session.

### Forking

```ts
// Time-travel: fork from a prefix of an existing session's log.
const fork = await client.createSession(undefined, session.log.slice(0, cutoff));
await fork.connect(); // drain the adoption cascade, if any
```

The fork is a new identity — new sessionId, no link to the original — and
the seed primes the client-side log and cursor, so the two sessions evolve
independently from the shared prefix. The same `{ lastSequence }` option
applies when the seed omits events you hold. Any *valid* durable log is adoptable
(strictly increasing sequences, at least one event); it does not have to
end on a turn boundary.

## An agent that speaks first

Set `openingPrompt` to make the agent start the conversation. A session that is
created fresh (no history) then runs one turn at once, under the fixed turn and
command ID `OPENING_TURN_ID` (`"opening"`) and the sender
`{ kind: "system", handle: "runtime" }`, so a client does not show the prompt as
the user's words. A seeded create, an adoption, and a reattach never open, and a
host can pass `suppressOpening: true` on the hydration request that creates the
session. `runTurn` recognizes the turn by `ctx.turnId === OPENING_TURN_ID`; an
agent that wants an instant greeting answers it with no model call.

## Scene protocol helpers

An agent can offer an immutable HTML document and exchange bounded JSON with it.
Advertise `scene.v1` only when the agent implements this contract. Host approval,
isolated document hosting, and the browser bridge are separate application work;
the SDK does not execute HTML.

```ts
const agent = createAgentServer({
  name: "scene-example",
  features: ["scene.v1"],
  runTurn(ctx) {
    ctx.setScene({ sceneId: ctx.newSceneId(), html: "<main>Hello</main>" });
  },
  runCustomTurn(ctx) {
    // Input is a durable custom command; normal message/tool helpers also work.
    ctx.custom(ctx.input.sceneId, "result", { received: ctx.input.data });
  },
  onSceneRejected(ctx) {
    // Replayed callbacks must use idempotent application effects.
    if (ctx.currentSceneId === ctx.input.sceneId) ctx.removeScene(ctx.input.sceneId);
  },
});
```

`setScene`, `custom`, `setSceneView`, and `removeScene` also exist on
`AgentServer`, with `sessionId` as their first argument, for output between
turns. Each installation needs a fresh ID. Custom output, view changes, and
removal require the current ID. `setSceneView(sceneId, "chat")` returns the user
to the conversation and keeps the installation; `setSceneView(sceneId, "scene")`
shows it again. `setScene` takes an optional `view` for the first view. Turn helpers
expire when their turn ends; rejection helpers expire when the callback ends.

Clients call `session.custom(sceneId, name, data, { commandId, expiresAt })` or
`session.rejectScene(sceneId, { commandId, expiresAt })`. Persist both retry
fields before sending a durable user decision. Custom input starts a normal turn
and requires an idle agent; rejection does not start a turn and can arrive during
one. Both inputs use the standard durable `echoCommand` envelope. A custom
handler is opt-in, and `runTurn` continues to receive text prompts unchanged.

A scene's source is one document (`html`) or a bundle (`entry` + `files`, a
built web app whose files are each `{ text }` or `{ file }`, a `files:`
reference to a session file). Node and Bun agents read a build directory with
`sceneFilesFromDirectory(dir, { publishFile })` from
`@portal-protocol/core/v1/node`. It publishes the binary files as session files
(see [Session files](#session-files)) and sends small text inline. With
`publishFile`, a text file over 64 KiB (`inlineTextMaxBytes`), the entry
included, is published too, and so are the largest text files while the inline
text is over 256 KiB (`inlineTextBudgetBytes`). Session files belong to one
session, so call it for each session with that session's `publishFile`:

```ts
import { sceneFilesFromDirectory } from "@portal-protocol/core/v1/node";

const files = await sceneFilesFromDirectory("app/dist", {
  publishFile: (path, bytes) => ctx.publishFile(path, bytes),
});
ctx.setScene({ sceneId: ctx.newSceneId(), entry: "index.html", files });
```

A scene can also read the session's current files under folders it declares
with `fileAccess` (for example `["renders/"]`), at the relative URL
`files/<path>`. A host forwards each file event under those folders as a
`fileAdded` or `fileRemoved` bridge message (`sceneMessageForEvent` decides
which message an event becomes), and the scene listens with
`window.scene.onFileAdded` and `onFileRemoved`. `resolveSceneBundle` gives a
host the version each `{ file }` entry names.
While a scene is live, a host may also forward each `textDelta` with
`sceneMessageForTransient(event, generation)`. Only a handler registered with
`scene.onEvent(fn, { transient: true })` receives it.

A host runs an approved installation with the SDK's host side of the bridge,
so every host applies the same rules (Portal.md, "Scene host requirements").
In a browser, `mountSceneFrame(container, scene, options)` makes the
sandboxed iframe and its channel, from `options.documentUrl` or, for a
one-document scene, a `srcdoc` with its own policy. A host that keeps the
session outside the page (a terminal client, say) calls
`createSceneBridgeHost(options)` and relays the port: it takes `post` and
gives `receive`. Either way the host supplies `replay`
(`sceneReplay(installation, session.log)`), `send` (usually
`session.custom`), and optionally `minimize`, `saveFile` and `openLink`; the
bridge host runs the handshake, checks each message with `parseSceneToHost`,
and enforces the size, rate and request limits. `currentSceneInstallation(log)`
finds the installation to show, and `sceneMessageForInstallation` turns each
live event into the message the scene receives, if any.

HTML is limited to 1 MiB, measured on its JSON string encoding. A bundle holds
at most 512 files and 1 MiB of `text`, with paths and extensions limited as the
spec says; a `{ file }` entry document is at most 32 MiB
(`SCENE_ENTRY_FILE_MAX_BYTES`, checked by `resolveSceneBundle`). One serialized
new scene event never exceeds `SCENE_EVENT_MAX_WIRE_BYTES` (2 MiB). A stored
log keeps the earlier limits: `parseAgentEvent(value, { stored: true })` checks
against the `SCENE_STORED_*` values (10 MiB of HTML or text, about 15.2 MB for
one event). Pass `compressEvents:
gzipEventStream` (also from `@portal-protocol/core/v1/node`) to `createAgentServer`
to gzip the event stream for clients that accept it. Initial state and custom data are finite
JSON, limited to 64 KiB and 32 container levels. IDs and event names are limited
to 128 UTF-8 bytes. See the scene contract ("Scenes" in
[Portal.md](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md)) for replay, rejection recovery, and host approval requirements.

## Session files

Commands and events carry no bytes. A file (an upload, an image, a video the
agent made) is a path in the session, and content names it with a `files:`
reference ("Files" in [Portal.md](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md)).

An agent has files when it passes a store to the server:

```ts
import { DiskFileStore } from "@portal-protocol/core/v1/node";

const agent = createAgentServer({
  name: "renderer",
  files: { store: new DiskFileStore("data/files") }, // or new MemoryFileStore()
  runTurn: async (ctx) => {
    await ctx.publishFile("renders/chart.png", pngBytes); // then fileAdded
    ctx.message().end([
      textBlock(`Here it is: ![](${formatFileReference("renders/chart.png")})`),
      fileResource("renders/chart.png", { mimeType: "image/png" }),
    ]);
    return undefined;
  },
});
```

The card then carries `endpoint.files`, and the server serves the three file routes
(upload, list, and read with `Range`), accepts `addFile` and `removeFile`,
and refuses a command whose `resource` attachment does not resolve.
`server.publishFile(sessionId, path, bytes)` publishes outside a turn,
`ctx.readFile(path, sha256?)` reads a version back, and `ctx.removeFile(path)`
(or `server.removeFile(sessionId, path)`) removes one of the agent's own
files. When bytes reach the store another way (a host that publishes the
agent's files folder, say), `server.announceFile(sessionId, { path, sha256,
size, mimeType })` emits their `fileAdded`; `server.sessionIds()` and
`server.listFiles(sessionId)` say which sessions are open and which files
they hold. `SessionFileStore` is the interface to implement for another
store; its `put` gets the path for a published file, so a store that keeps
files by path can write them there.
An agent run by an axe host keeps its files in `FILES_ROOT` with
`@5d-tech/agent-core`'s `FilesRootStore`.

A client uploads with `session.uploadFile(bytes, { name })`, which posts the
bytes and then sends `addFile`; after it returns, a prompt can attach the file
with `fileResource(file.path)`. `listFiles`, `readFile`, `removeFile`, and
`fileUrl` cover the rest. To show a reference, resolve it at the position of
the event that holds it with `resolveFileReference(log, sequence, reference)`;
`parseFileReference` and `formatFileReference` read and write the reference
itself, and `findFileReferences(text)` finds the references in plain text,
such as a user's prompt.

## Resuming sessions

An events-mode agent can lose its process at any time and be rebuilt from its
log. Three things make that correct, and the SDK gives you each one:

- `transcriptFromEvents(eventsBeforeTurn(ctx.history, ctx.turnId), ctx.fileBase)`
  rebuilds the model input from the log. After a cut seed, `ctx.fileBase`
  holds the file versions that the checkpoint recorded, so an attachment to
  a file added before the checkpoint stays in the transcript. Any other
  implementation of the rebuild should pass the same vectors
  (`portal/specs/transcript-vectors.json`).
- `ctx.captureCheckpoint` and `ctx.appendCheckpoint` with
  `data: encodeCheckpointData(capture)` write a checkpoint. With no
  `restoreCheckpoint` hook, the server restores this SDK codec itself and
  accepts cut seeds (a resume that leaves out the covered prefix).
- `newTurnId`, `newCommandId`, and `newSceneId` make the time-ordered IDs that
  let checkpoint state stay a constant size. In a turn, `ctx.newSceneId()`
  stamps a scene ID after the session's ID floor.
- `AgentClient` learns each engine's clock and ID floor from that engine's
  refusals, and keeps them per client: one engine's facts never move the
  IDs sent to another. For a turn or command ID that you pass in yourself,
  use `session.newTurnId()` or `session.newCommandId()`, which use that
  clock. The free helpers above use a process clock that only
  `observeEngineClock` teaches; a writer with its own transport, or one
  `EngineClock` per engine, uses those.

The [resume example](https://github.com/5d-tech/agents/tree/main/resume) is a complete harness.

## Testing your agent

**Conformance.** `runConformance` drives any live endpoint through the
protocol's observable obligations (28 black-box checks run against the
fixture agent: echo/cascade
shape, delta/messageEnd consistency, replay, catch-up, cancellation,
idempotency, multi-device fan-out, …):

```ts
import { createFixtureAgent, runConformance } from "@portal-protocol/core/v1";

const server = Bun.serve({ port: 0, fetch: createFixtureAgent().fetch, idleTimeout: 30 });
const report = await runConformance({ baseUrl: `http://localhost:${server.port}` });
// report: { passed, failed, skipped, results: [{ name, status, detail? }] }
```

The prompt hints default to the fixture's trigger vocabulary; for your own
agent, pass prompts that provoke each behavior (`streamPrompt`,
`longPrompt`, `toolPrompt`, `elicitPrompt`, `declinePrompt`,
`artifactPrompt`) — or pass `undefined` explicitly to skip a capability
your agent doesn't have.

**Fixture.** `createFixtureAgent(overrides?)` is the deterministic
reference brain — every protocol feature has a trigger word (`echo`,
`slow`, `tool`, `ask`, `decline`, `artifact`, `error`, `toolcrash`,
`count`; see `src/v1/fixture.ts`). Use it as the counterparty when testing
clients, and `server.dropSessionState(id)` to exercise recovery paths. The
package's own tests (`src/v1/v1.test.ts`) run against real
`Bun.serve({ port: 0 })` instances — no transport mocks; follow that
pattern.

## Wire-level utilities

`parseSseStream(body)` / `serializeSseFrame(frame)` expose the SSE codec,
and `types.ts` exports the full wire vocabulary (`AgentEvent`,
`CommandRequest`, `ContentBlock`, `isDurable`, `textBlock`, `contentText`,
`PROTOCOL_PATH`, …) for anyone implementing either side from scratch — the
conformance suite is the referee.

## SDK behavior the spec leaves to implementations

The spec (`portal/specs/Portal.md`) states wire rules only. This section
describes how this SDK meets them where it adds its own API or its own
choices. None of it changes the wire contract.

### Scene handlers

The engine keeps existing `runTurn(ctx.prompt)` handlers and adds opt-in
`runCustomTurn(ctx.input)` for scene input. Both contexts expose guarded
`setScene`, `custom`, `setSceneView`, and `removeScene` helpers.
Session-scoped helpers on `AgentServer` provide idle output through the same
synchronous sequencing path. Scene writes from completed contexts or from
closed or replaced session records are rejected.

`onSceneRejected` is the non-turn notification for an accepted
`sceneRejected`. Per-session callbacks run in order without blocking new
command acceptance or active-turn output. A failure does not undo acceptance:
the engine reports a generic durable notice and continues with later
callbacks. Context write authority ends when the callback finishes. Its
`currentSceneId` getter lets a handler recheck the live binding before a
deliberate removal; its history snapshot is not a permission grant. Events-mode
adoption can deliver a recorded rejection again (the callback's `replayed`
flag is true), so make side effects idempotent by session and command ID.

### Checkpoint restoration

The SDK provides local `CheckpointCapture` and `EngineCheckpointState` types.
During a turn, `ctx.captureCheckpoint(sequence)` returns engine state for a
completed prefix with no unresolved request or tool. The SDK requires capture
and restoration to cover a `turnEnd`, because its local snapshots contain only
settled engine bookkeeping; the wire contract allows any boundary. Serialize
the captured state into the harness data before starting an asynchronous
summary request. `ctx.appendCheckpoint(capture, candidate)`
checks session identity, execution generation, source content, and the
previous checkpoint before appending. The caller supplies a unique ID, the
summary, and optional opaque data.

The captured `EngineCheckpointState` is `{ idFloor, currentSceneId?,
pendingRejections }`: the ID floor, the installation current at the boundary,
and the covered `sceneRejected` commands whose callbacks had not finished, each
as `{ commandId, sceneId, reason }`. Its size does not grow with the session. A
state written before the ID floor (`{ commands, usedTurnIds }`) still restores,
with a floor raised to its own IDs.

**The codec.** The SDK has one data format for this state:
`{ codec: "portal.checkpoint.v1", sourceDigest, engine, harness? }`, written
by `encodeCheckpointData(capture, harness?)`. A harness that writes it needs no
restore code: a server with no `restoreCheckpoint` hook decodes it, checks that
its `sourceDigest` matches, and refuses forks. A server with no hook also turns
cut seeds on. `harness` is the harness's own opaque state, read back with
`decodeCheckpointData`.

**The hook.** Configure `restoreCheckpoint(checkpoint, context)` to decode and
validate harness data and return the engine state. The context supplies the
source and target session IDs, `isFork`, a cloned covered `sourceEvents` list,
and `sourceDigest`; a successful return explicitly approves that reuse. Absent
or unsupported state refuses hydration unless the operator selected
`checkpointFallback: "fullHistory"`, which emits a `checkpoint-fallback`
notice. Summary-only harnesses can use their own state store through the same
hook. The SDK does not fabricate empty acknowledgement state for existing
commands.

**`sourceDigest`.** The SDK's value is `sha256:` plus lowercase hex of SHA-256
over the canonical UTF-8 JSON (spec: "Canonical JSON and command identity") of
a **source window**, with original source session IDs. The previous checkpoint
is the newest checkpoint event in log order before the new one. The window is
that event and every durable event after its `throughSequence` through the new
`throughSequence`, in sequence order. The previous event can sit after the new
boundary (after a cut resume, a new checkpoint can cover less than the seed's
newest checkpoint sequence); it is in the window all the same. It carries its
own digest, so the digests form a chain, and an engine that holds only a cut
seed computes the same value as one that holds the full log. On a full seed,
the SDK checks the recorded value against this window and refuses a mismatch
with `409 hydration-insufficient`. For a checkpoint without `sourceDigest`, the
context digest covers every event at or before `throughSequence`. Capture
exposes the same bounded digest. `sourceEvents` is always the whole covered
prefix, so for a checkpoint with `sourceDigest` it holds more than the digest
covers: a hook that checks the binding itself hashes the window
(`checkpointSourceDigest(sourceEvents, throughSequence)`), not the list. For a
cut seed, `sourceEvents` is empty and `sourceDigest` is the checkpoint's
recorded value.

### Content-block checks

`parseCommandRequest` refuses a command whose content breaks the spec's
content-block rules, or holds a block of a type v1 does not have, so the
server answers `400 invalid-command`. `contentBlockViolation(block)` returns
the reason for one block, for hosts that check blocks themselves. Decoding
events does not apply these checks, so agent output and logs written before
them still read; a block of an unknown type in an event (such as the removed
`image` block) is dropped from its content. Whether a `files:` attachment
resolves needs the log: the server checks it, not the decoder. `parseAgentEvent(value)`
checks an event as a new one; `parseAgentEvent(value, { stored: true })`
reads a stored log, which may hold a `setScene` with an old `{ base64 }`
bundle entry (the client's subscription and the server's hydration read this
way). `resolveSceneBundle` refuses such a bundle, so a host answers
`bundle-unsupported`, and `sceneSessionFileType` gives the type a host serves
for a session file in a scene.

### Session file storage

The server keeps an upload's record and bytes in its `SessionFileStore`
until an `addFile` names them; the accepted `addFile` deletes the record.
Pending uploads count toward the quota (the `files.maxTotalBytes` option). An upload path is `uploads/`
and the segment that `uploadNameSegment(query)` makes by the spec's upload
name rule, or `upload` and an extension for the type when the name gives
none; a taken path gets `-1` to `-63` before the extension, and then a
time-ordered ID, so the search under the file lock stays short. The
list cursor is the encoded path of the last entry; a page holds 100 entries
by default and 1,000 at most. After a removal, the server deletes the bytes
that no current version and no pending upload names. Uploads, publishes, and
these deletions run one at a time per session. Checkpoint state holds every
version that a later reference can resolve to, so an engine restored from a
cut seed resolves references, pins to older versions included, as an engine
with the whole log does.

`addFile` asks the store for the pending upload: `store.upload(sessionId,
path)` returns the record, and `store.has(sessionId, sha256)` checks the
bytes. This is the hook for a host that serves the upload route itself (the
spec's "A host that serves the upload route"): its store returns the
uploads that the host stored for that session, and never one of another
session. The server still refuses an upload that an accepted `addFile`
named or whose path holds a current file. On hydration it rebuilds the
claims from the log, so a restarted agent refuses a second `addFile` of an
upload whose record the store still keeps.

### Legacy flat echoes

`convertLegacyAgentEvent` is a compatibility helper, not part of the protocol.
Logs written before the wrapped `echoCommand` form recorded an accepted command
as a flat event (`{ type: "prompt", ... }` as the payload). `parseAgentEvent`
wraps such an event once, keeping its envelope and unknown fields, so old logs
still hydrate. It never produces the flat form.
