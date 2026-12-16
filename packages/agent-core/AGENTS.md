# @5d-tech/agent-core

Shared TypeScript code for agents that run their own entrypoint (a manifest
`entrypoint`, which every axe agent has) on the TypeScript Portal SDK. The
kit is what sits beside the SDK in such an agent:
model access through the broker, the runtime (RT) MCP client, the tool loop,
and small Portal helpers. It is bundled into the agent's single-file build.
The npm package is `@5d-tech/agent-core`.

## Modules

```
src/json.ts           isRecord, readString, readNumber, clip (code points, never half an emoji)
src/model.ts          modelAccessFrom, withModelAlias, aliasModelsFromManifest,
                      postChatCompletion (own deadline, fault messages),
                      firstChoice, toolArguments, pendingToolCalls, echoOf, ChatMessage
src/systemone.ts      systemOneAccessFrom, decide: typed decisions from a `systemone` alias
src/images.ts         imageAccessFrom, requestImages: images from an `image` alias, sent with an
                      Idempotency-Key and sent again after the faults the key makes safe
src/speech.ts         speechAccessFrom, requestSpeech: a WAV file from a `speech` alias;
                      speechLimits, voiceFor: what the alias takes, from its request
                      schema; splitSpeechInput, joinWav: a text longer than one request
src/runtime-tools.ts  the runtime's MCP client ($RT_URL/mcp): list and call (text, images, audio,
                      blob resources), approvals
src/runtime-info.ts   readRuntimeInfo: rt://info, with the model aliases, their limits and
                      their request schemas
src/runtime-round.ts  show_tools / use_tool: definitions, catalog, fenced results, approval wait
                      (an in-turn approval block, woken by recheck), and a toolCall event
                      (a tool card) for every call
src/tool-rounds.ts    completeWithToolRounds: the per-turn tool loop
src/turn.ts           say (one chat message), stopOnSignals
src/files.ts          filesRootFrom (FILES_ROOT, ARTIFACTS_ROOT fallback), readSessionFile and
                      waitForSessionFile: a read that waits for a file the host has not fetched
src/files-store.ts    FilesRootStore: the SDK's SessionFileStore over FILES_ROOT, with a
                      host publish hook
src/agrt-files.ts     agrtPull, agrtSync, agrtPublish: the `agrt files` commands (agency.md)
src/publish-spool.ts  followPublishSpool: fileAdded and fileRemoved for the files a host
                      published or removed, from a spool (Agency's
                      .agency-files.published.jsonl)
src/build.ts          the `@5d-tech/agent-core/build` entry, Bun only: bundlePiAgent, a Pi agent's
                      single-file build with Photon's wasm beside it, so Pi can resize images
src/pi/               the `@5d-tech/agent-core/pi` entry, for agents built on Pi:
  agent.ts            createAxeAgent, AxeModule: an agent as an assembly of modules,
                      served with @portal-protocol/core/pi
  modules.ts          runtimeTools, streamRetry, modelFacts, interaction, triggers, models,
                      files, redaction, webFetch
  web-fetch.ts        webFetchTool: one public page as Markdown (turndown)
  context.ts          context(): workspace section, user summary (read before each turn;
                      a `user_summary` tool while it is requestable), memory recall;
                      promptFiles
  decide.ts           decideTool: SystemOne questions as a Pi tool
  generate-image.ts   generateImageTools: an `image` alias as a Pi tool, whose parameters are
                      the alias's request schema; the images become session files
  approvals.ts        ApprovalWatcher: parked calls read from the log, retried, and their
                      outcome given to the model in the next turn that starts (the
                      person's, a trigger's) or in a turn of the agent's own
  runtime.ts          connectPiRuntime: model access and rt://info as a Pi model provider
  runtime-mcp.ts      runtimeMcpExtensions, RuntimeToolsTransport: the runtime tools
                      as a Pi MCP server, through runtime-tools.ts, and the served
                      model's id as a system prompt section; RuntimeToolLists: Pi
                      reads the tool list again before each turn
  stream-retry.ts     brokerStreamRetry: Pi retries a model stream that was cut off
```

The Pi packages (`@earendil-works/pi-*`) are optional peer dependencies:
only an agent that imports `@5d-tech/agent-core/pi` needs them. Nothing outside
`src/pi/` may import them, nor `@portal-protocol/core/pi`.

The specs: [RuntimeMCP.md](https://github.com/5d-tech/protocols/blob/main/axe/specs/RuntimeMCP.md) (the runtime tools),
[ModelBroker.md](https://github.com/5d-tech/protocols/blob/main/axe/specs/ModelBroker.md) (the broker and SystemOne), and
[file-format.md](https://github.com/5d-tech/protocols/blob/main/axe/specs/file-format.md) (`agent.json`).

## Model aliases and SystemOne

An agent's `agent.json` can name several models under `runtime.model`
(`default`, `fast`, ...; see `axe/specs/file-format.md`).

- `withModelAlias(access, "fast")` aims a `ModelAccess` at an alias. Through
  the model broker (in a sandbox) the alias name is the request's `model`,
  and the broker serves the model it pinned for that alias at launch. On a
  developer's machine (OpenRouter direct) the alias is looked up in the
  table passed to `modelAccessFrom`, usually the manifest's first
  `recommended` model per alias (`aliasModelsFromManifest`); an alias with no
  entry throws.
- `decide(systemOneAccessFrom(env), { alias, state, questions }, options)`
  asks a `systemone` alias typed questions (`noul`, `choice`, `score`) and
  reads the answers with their probabilities. SystemOne models are served
  only through the broker (`POST $TOKENS_URL/systemone`,
  `axe/specs/ModelBroker.md`): with no broker, `decide` throws and says why.
- `requestImages(imageAccessFrom(env), { route, body, idempotencyKey },
  options)` asks an `image` alias for images (`axe/specs/ModelBroker.md`,
  "Image routes"). `body` is the request the alias's request schema allows
  (`runtime.info.models[alias].requestSchemas[route]`, from `rt://info`):
  read the valid sizes, qualities and formats there, do not assume them. Use
  one key for one request: with the same key and body the broker makes the
  images once, so the client sends the request again after a network fault,
  `409`, `429` and `5xx`. A refusal throws an `ImageRequestError` with the
  broker's `type` and the field at fault (`param`). An input image of
  `images/edits` is a base64 `data:` URL of a PNG, JPEG or WebP image: a
  broker takes no other URL and fetches nothing. Image models are served only
  through the broker.
- `requestSpeech(speechAccessFrom(env), body, options)` asks a `speech` alias
  to speak a text (`axe/specs/ModelBroker.md`, "The speech route"). `body`
  has `model` (the alias) and `input`, which is all a request needs, and any
  other field the alias's request schema allows. The answer is always a WAV
  file with 16-bit PCM; `format` has its sample rate and its number of
  channels, which are the model's: read them, do not assume them. With
  `timestamp_granularities: ["word"]` the answer also has `words`.
  - `speechLimits(runtime.info.models[alias])` reads the schema into plain
    limits: `maxInputChars`, `voices`, `defaultVoice`, `speed`,
    `instructions`, `timestamps`. Read them at each turn start, with the
    other model facts. `voices` is undefined when the client cannot choose a
    voice: send no `voice` then.
  - `voiceFor(limits, "de")` names a voice that speaks a language, or nothing.
  - For a text over `maxInputChars`, `splitSpeechInput(text, max)` cuts it at
    sentence ends, and `joinWav(clips)` makes one file of the clips of one
    alias.
  - The route has no `Idempotency-Key`. The client sends a request again
    after a network fault, `429` and `5xx`. A refusal throws a
    `SpeechRequestError` with the broker's `type` and the field at fault
    (`param`).
  - To let the person hear it, write the WAV under `FILES_ROOT`, publish it,
    and name it in a `resource` block with `mimeType: "audio/wav"`. Speech
    models are served only through the broker.

## Test

Run these in this folder:

```sh
bun test           # the unit tests in tests/
bun run typecheck  # tsc --noEmit
```

## Rules

- Keep agent-specific things out: tools other than `show_tools` /
  `use_tool`, prompts, scene contracts, and default models stay in the agent.
  An agent passes its own `show_tools` description, its "no runtime" hint,
  and its result cap.
- Everything read from a model, a tool, or a scene is untrusted: read it
  with the `json.ts` readers, and fence tool output with `untrustedText`.
- Never log the bearer of a `ModelAccess` or a `RuntimeAccess`.
- Every tool call an agent runs is a `toolCall` event in the session's log
  (`TurnVoice.toolCall` is the SDK's `ctx.toolCall`). A card shows the
  result plain, cut to `resultMaxChars`; the model gets it fenced. An
  agent's own tools do the same.
- A change here changes every agent that bundles the kit. The example
  agents in [5d-tech/agents](https://github.com/5d-tech/agents) take it
  from npm, so they see a change only once it is published and they bump
  the version. Before a release, run `morphy`'s tests there against the
  packed tarball (`bun run pack:npm` here).
