# Context for coding agents

This repository holds the TypeScript SDKs for the Portal and axe protocols.
The protocols themselves (specs, conformance vectors, the `aex` CLI, the
docs site) are in [5d-tech/protocols](https://github.com/5d-tech/protocols);
example agents are in [5d-tech/agents](https://github.com/5d-tech/agents).
`CLAUDE.md` is a link to this file. Some packages have their own `AGENTS.md`,
which adds to this one and wins where they differ.

## Packages

| Folder | npm name | What it is |
|---|---|---|
| `packages/portal-protocol` | `@portal-protocol/core` | Portal client and server, and `@portal-protocol/core/pi` to serve a Pi agent |
| `packages/axe-protocol` | `@axe-protocol/core` | Manifest parser, packer, checker, agent refs |
| `packages/agent-core` | `@5d-tech/agent-core` | Model access, RT client and tool loop for an agent |
| `packages/scene-loop` | `@5d-tech/scene-loop` | An agent with a scene written as an event loop |
| `packages/pic-protocol` | `@pic-protocol/core` | The local PIC provider that `aex run --pic` uses |

## The specs are in a submodule

`vendor/protocols` is the protocols repository, pinned to a commit. The
tests read the conformance vectors from there, so the SDK is tested against
the spec it claims. After cloning, run:

```
git submodule update --init
```

A wire or format change lands in protocols first (spec and vectors
together). Then a change here moves the pin and implements it:

```
git -C vendor/protocols fetch && git -C vendor/protocols checkout <commit>
```

Never edit files under `vendor/`.

## Commands and checks

Run from the repository root:

```
bun run format        # Biome writes fixes, then the anti-slop gate runs
bun run typecheck
bun run test
bun run pack:npm      # builds the npm tarballs into dist/npm
```

**Done means** `format`, `typecheck` and `test` pass. Say which checks you
ran.

## Releasing

Every package has its own `version`. To release, bump the versions that
changed (and the ranges of packages that depend on them), merge to main,
then run the **Publish** workflow from the Actions tab. It skips a version
npm already has. Consumers (protocols' `aex`, the agents) then bump their
pins.

## Conventions

- **`@axe-protocol/core` and `@pic-protocol/core` run under Node** inside `aex`. Their `src`
  uses `node:` modules, never the `Bun` global or the `bun` module. Biome
  enforces this. Tests may use Bun.
- **One deflate.** Agent file bytes are written only through
  `packages/axe-protocol/src/bundle/deflate.ts`, so the same input packs to
  the same bytes under Node and Bun.
- **The person**: whoever you are working for. Use it in docs and comments
  instead of "the user".
