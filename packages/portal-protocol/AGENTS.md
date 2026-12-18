# @portal-protocol/core

Context for coding agents in this package. The TypeScript SDK for
**portal.v1** — the Portal client to agent protocol (JSON + SSE):
sessions as resources, command/event model, events-mode hydration, forking.
Import from `@portal-protocol/core/v1` (the portable surface). Node and Bun
agents can also import `@portal-protocol/core/v1/node` (`src/v1/node.ts`):
`gzipEventStream`, the `compressEvents` hook for the server, and
`sceneFilesFromDirectory`, which reads a built web app into a scene bundle. Normative spec:
`portal/specs/Portal.md` in the protocols repository, checked out at
`vendor/protocols`; schema source: `portal/specs/main.tsp` (TypeSpec).

## Layout

```
vendor/protocols/portal/specs/main.tsp   portal.v1 schema source (TypeSpec → OpenAPI)
src/v1/                      SDK: types, sse, client, server, fixture, conformance
src/v1/index.ts              public surface (import via @portal-protocol/core/v1)
src/v1/node.ts               Node/Bun-only helpers (import via @portal-protocol/core/v1/node)
src/v1/scene-bundle.ts       scene bundle rules: paths, content types, limits
src/v1/v1.test.ts            conformance + regression tests (real Bun.serve, no mocks)
src/v1/conformance.ts        runConformance: the black-box suite for any live endpoint
src/v1/transcript.ts         transcriptFromEvents: rebuild model input from the log (transcript-vectors.json)
```

Examples built on the SDK are in [5d-tech/agents](https://github.com/5d-tech/agents):
`prototype` (a standalone agent, an LLM agent, a CLI and cross-process
tests), `codex` (a real-tool agent on the SDK server engine) and `resume`
(an events-mode harness that survives a restart).

## Conventions

- `src/v1/types.ts` is hand-maintained in lockstep with `portal/specs/main.tsp`;
  on disagreement, `portal/specs/main.tsp` + `portal/specs/Portal.md` win.
- The server engine (`src/v1/server.ts`) owns every spec invariant
  (sequencing, idempotency, one-active-turn, replay/catch-up, adoption);
  brains implement only `runTurn(ctx)`. Fixture (`fixture.ts`) is the
  deterministic reference brain; `prototype/llm-agent.ts` in
  5d-tech/agents is the real-model one.
- `runConformance` (`src/v1/conformance.ts`) is the black-box adherence
  suite — run it against any base URL; keep it green when touching the
  engine or client.
- Tests spin real HTTP servers (`Bun.serve({ port: 0 })`); no transport
  mocks.
- The SDK is portable across browsers, Bun, and Node 18+ (with `fetch` and
  `ReadableStream`). Keep runtime dependencies minimal.
  The narrow exception is `@noble/hashes`: synchronous portable SHA-256 binds
  checkpoint capture to source content under the engine mutation guard. It works
  in browser and server bundles without Node-only imports or custom cryptography.
  Node-only code goes in `src/v1/node.ts` and never in a module that
  `index.ts` reaches.

## Common commands

Run from this package (or use `bun --filter @portal-protocol/core <script>` from the root):

```bash
bun run typecheck    # tsc --noEmit
bun test             # SDK tests
```

## Editing the protocol

Schema changes start in `portal/specs/main.tsp`, get mirrored into `src/v1/types.ts`,
and land in the spec prose (`portal/specs/Portal.md`) in the same change.
Prefer additive changes (new event payload types, new optional fields) —
consumers MUST ignore unknown envelope fields, which is what keeps v1 clients
alive across additions. The specs also own the shared vectors
(`portal/specs/*.json`); a wire change updates them in the same change.

## Bun-first

This package uses Bun for development: `bun install`, `bun test`,
`bun run <script>`. If you add tests, use
`bun:test`, not jest/vitest.
