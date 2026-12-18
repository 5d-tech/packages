# @5d-tech/agent-core

TypeScript helpers for an agent that runs its own entrypoint (every axe agent
does) on the TypeScript Portal SDK
([`@portal-protocol/core`](https://github.com/5d-tech/packages/tree/main/packages/portal-protocol)). The kit gives such an
agent what a host does not: model access through the model
broker ([ModelBroker.md](https://github.com/5d-tech/protocols/blob/main/axe/specs/ModelBroker.md)), a client for the
runtime tools ([RuntimeMCP.md](https://github.com/5d-tech/protocols/blob/main/axe/specs/RuntimeMCP.md)), the per-turn
tool loop, and small Portal helpers. You bundle the kit into the agent's
single-file build. The npm package is `@5d-tech/agent-core`.

The modules are listed in [AGENTS.md](https://github.com/5d-tech/packages/blob/main/packages/agent-core/AGENTS.md).

## Add it as a dependency

Install it from npm, with the Portal SDK beside it:

```sh
npm install @5d-tech/agent-core @portal-protocol/core @axe-protocol/core
```

In this repository's Bun workspace, a package can depend on it directly with
`"@5d-tech/agent-core": "workspace:*"`.

## Usage

Read the host's [PIC compatibility date](https://github.com/5d-tech/protocols/blob/main/axe/specs/agent-process.md#runtime-version)
before making a request, even on a run without runtime tools.

```ts
import { runtimeVersionAtLeast, runtimeVersionFrom } from "@5d-tech/agent-core";

const version = runtimeVersionFrom(process.env);
const supportsBaseline = runtimeVersionAtLeast(version, "2026-12-11");
```

Use [PIC information](https://github.com/5d-tech/protocols/blob/main/axe/specs/RuntimeMCP.md#pic-information) through
`readPicInfo(access, signal)` for pinned v3 with a legacy fallback. Use
`info.models` and `info.requestable` for the normalized aliases and keys,
`info.actions` for v3 descriptors and `info.document` for the original response.
`readRuntimeInfo` still reads v2 directly.

After either read, use `runtimeVersionFrom(process.env, info)` to
check both declarations. The RT server's date is `info.runtimeVersion`.

The access helpers read `PIC_TOKENS_URL`, `PIC_URL` and `PIC_AUTH_TOKEN` (see [agent-process.md](https://github.com/5d-tech/protocols/blob/main/axe/specs/agent-process.md)). On a developer's machine, set `OPENROUTER_API_KEY`
instead; the agent then calls OpenRouter directly and has no runtime tools.

```ts
import {
  createRuntimeTools,
  firstChoice,
  modelAccessFrom,
  postChatCompletion,
  runtimeAccessFrom,
} from "@5d-tech/agent-core";

const signal = new AbortController().signal;

// Model access: through the broker in a sandbox, OpenRouter on a laptop.
const model = modelAccessFrom(process.env, "deepseek/deepseek-v4-flash");
if (model) {
  const body = await postChatCompletion(
    model,
    { messages: [{ role: "user", content: "Say hello." }] },
    { signal, timeoutMs: 60_000 },
  );
  console.log(firstChoice(JSON.parse(body))?.message.content);
}

// Runtime tools: only in a sandbox.
const runtime = runtimeAccessFrom(process.env);
if (runtime) {
  const tools = createRuntimeTools(runtime);
  for (const tool of await tools.listTools(signal)) console.log(tool.name);
  const outcome = await tools.callTool("web_search", { query: "acme" }, signal);
  if (outcome.awaitingApproval) console.log("waiting for the owner");
  else console.log(outcome.text);
}
```

For a whole turn with tools, see `completeWithToolRounds` in
`src/tool-rounds.ts` and `createRuntimeRound` in `src/runtime-round.ts`.

## Session files

An axe host names the session's files folder in `FILES_ROOT`
([agent-process.md](https://github.com/5d-tech/protocols/blob/main/axe/specs/agent-process.md#session-files-in-files_root)): user
uploads under `uploads/`, the agent's own files anywhere else. The host may
still be fetching a file when the agent wants it, so read through the kit:

```ts
import {
  FilesRootStore,
  filesRootFrom,
  followPublishSpool,
  readSessionFile,
} from "@5d-tech/agent-core";

const root = filesRootFrom(process.env); // FILES_ROOT, or ARTIFACTS_ROOT
const pdf = await readSessionFile(root, "uploads/q3.pdf"); // waits for a fetch

// The SDK server's file store over the folder. `publish` gives a file the
// agent wrote to the host before its fileAdded (on Agency:
// `agrt files publish <path>`).
const store = new FilesRootStore(root, { publish: agrtPublish });
const server = createAgentServer({ files: { store }, ...rest });

// fileAdded for the files the host published on its own (Agency's watcher),
// and fileRemoved for the agent files it removed (`agrt files remove`).
followPublishSpool({ file: spoolPath, server });
```

`FilesRootStore` serves one session: the folder is the session's.

## Agents built on Pi

`@5d-tech/agent-core/pi` connects a Pi agent (`@earendil-works/pi-coding-agent`)
to the runtime. Serve the agent with
[`@portal-protocol/core/pi`](https://github.com/5d-tech/packages/tree/main/packages/portal-protocol/src/pi):

```ts
import {
  connectPiRuntime,
  createAxeAgent,
  modelFacts,
  runtimeTools,
  streamRetry,
} from "@5d-tech/agent-core/pi";

// The broker (or OpenRouter on a laptop) as a Pi model provider, with the
// model's limits from rt://info.
const runtime = await connectPiRuntime(process.env, manifest);

// The agent: its prompt and runtime, and the modules it picks, in order.
// The card's name, description, version, requires, links and icon come from
// agent.json in BUNDLE_ROOT.
const agent = createAxeAgent({
  runtime,
  systemPrompt,
  cwd,
  agentDir,
  modules: [modelFacts(), runtimeTools(), streamRetry()],
});
```

A module (`AxeModule`) gives some of: tools and Pi extensions for each
session, a hook before each turn, the tools whose `html` the log keeps as its
size, and server hooks (`opening`, `customInput`, `ownInput`, `sceneCalls`,
`checkpoint`, `blockOf`, `onRecheck`), each of which only one module of an
assembly may give. Extensions load
and tools follow in module order, after Pi's tools and the server's.

The Portal card's `agent` block comes from the agent's `agent.json`, in
`bundleRoot` (default: `BUNDLE_ROOT`, then `WORKSPACE_ROOT`, then `cwd`):
`name`, `displayName`, `about.summary` as the description, `version`,
`runtime` as `requires` (the PIC profile, the `runtime.mcp` entries that
have a URL, and the runtime grants), and `repo` and `documentation` as links.
A `visuals.icon` that is a bundle file is served at `<root>/icon` when it is a
PNG, JPEG or WebP image of at most 1 MiB; one that is a URL becomes
`links.icon`. Your `name`, `description` and `card` options win over these
values, link by link. `cardFromManifest` and `readManifestCard` give the same
facts to an agent that builds its own server. A module says what it adds to
the card with `features` (`runtimeTools()` adds `blocks`).

See [morphy](https://github.com/5d-tech/agents/tree/main/morphy) for a whole agent.

### Scene apps (proof of concept)

`sceneApp()` installs one scene in each session and answers it: calls that
code handles at once, even mid-turn (`defineCall` with TypeBox schemas,
checked on both sides); input for the model (`asks`); keyed slots; notes the
model reads before its next input; background jobs; cues; and patches. It
departs from Portal.md on purpose: see
[Scenes](https://github.com/5d-tech/protocols/blob/main/docs/content/pages/concepts/scenes.mdx). The scene gets the
client as `window.kit`, or imports it from `@5d-tech/agent-core/scene` (React
hooks: `@5d-tech/agent-core/scene/react`). `sceneKitTypes()` writes the
scene's types from the contract. After a change under `src/scene/`, run
`bun run build:scene-kit`: it rebuilds the script `sceneApp` adds to a
scene, and a test checks that it is up to date.

[one-file/scene.ts](https://github.com/5d-tech/agents/tree/main/one-file/scene.ts) is the
smallest; [morphy](https://github.com/5d-tech/agents/tree/main/morphy) is a whole one.

The kit's core needs no Pi: `createSceneKit` (from `@5d-tech/agent-core`) wires
into the SDK's `createAgentServer` as its `sceneCalls`, `onSessionLoaded`,
`onSessionClosed` and `onSceneRejected`, with `install` and `beforeTurn` in
its `runTurn`. It adds what an agent without a model loop needs:
`kit.request(name, data)` asks the scene to do something and waits for its
answer (`kit.handle` in the scene), once the scene is mounted and approved;
`kit.file` publishes a session file and returns its reference; `assets`
(files the document loads by relative URL) makes the scene a bundle whose
assets the kit publishes before it installs the scene, pinned by their
SHA-256, so the host serves them without the agent; `scene()`
declares egress and file access, and `refresh` installs the scene again
when they grow; `sessions()` and `kit(sessionId)` reach every open chat.
In the scene, the kit tries again an `<img>`, `<video>` or `<audio>` whose
session file (`files/<path>`) fails to load, after 0.5, 1, 2 and 4 seconds
and when the file is announced, because a host can announce a file a moment
before it can serve it. `data-kit-file` (`retrying`, then `failed`) marks
where it is; `createKit(scene, contract, { retryFiles: false })` turns it
off. [desktop](https://github.com/5d-tech/agents/tree/main/desktop) is built on it.

## Test

`@5d-tech/agent-core/testing` serves an agent and a fake model broker on local
ports, and drives a scene app as its scene would (`openScene`).

Run these in this folder:

```sh
bun test
bun run typecheck
```
