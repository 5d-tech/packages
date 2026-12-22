# Context for coding agents

This repository holds the TypeScript SDKs for the Portal and axe protocols,
`aex` (the command line for agent authors, built on the SDKs), the aex kit,
and `tools/terminal-scene`, the scene renderer built into `aex`. The
protocols themselves (specs, conformance vectors, the docs site) are in
[5d-tech/protocols](https://github.com/5d-tech/protocols); example agents are
in [5d-tech/agents](https://github.com/5d-tech/agents). `CLAUDE.md` is a link
to this file. Some folders have their own `AGENTS.md`, which adds to this one
and wins where they differ: `cli/`, `kit/`, and some packages.

## Packages

| Folder | npm name | What it is |
|---|---|---|
| `packages/portal-protocol` | `@portal-protocol/core` | Portal client and server, and `@portal-protocol/core/pi` to serve a Pi agent |
| `packages/axe-protocol` | `@axe-protocol/core` | Manifest parser, packer, checker, agent refs |
| `packages/agent-core` | `@5d-tech/agent-core` | Model access, RT client and tool loop for an agent |
| `packages/scene-loop` | `@5d-tech/scene-loop` | An agent with a scene written as an event loop |
| `packages/pic-protocol` | `@pic-protocol/core` | The local PIC provider that `aex run --pic` uses |
| `cli` | `@5d-tech/aex-cli` | `aex`, the command line for agent authors ([cli/README.md](cli/README.md)) |

`kit/` builds the aex kit: a zip of `aex` and a copy of selected paths from
the protocols repository. The comment at the top of `kit/make-kit.ts` lists
what goes in.
`tools/terminal-scene` is the scene renderer that `aex` builds in.

## The specs are in the protocols repository beside this one

This repository expects a checkout of
[5d-tech/protocols](https://github.com/5d-tech/protocols) beside it, at
`../protocols`, or wherever `PROTOCOLS` points. `bun install` links
`vendor/protocols` to it (`scripts/link-protocols.ts`). The tests read the
conformance vectors from there, so the SDK is tested against the spec it
claims. There is no pin: CI clones protocols on the branch with the same name
as the pull request's if one exists, otherwise `main`
(`scripts/clone-sibling.sh`).

A wire or format change is made in both repositories on branches with the same
name, so CI tests them together. The protocols pull request merges first (spec
and vectors together), then this one.

Never edit files under `vendor/`: they are the protocols checkout.

## Commands and checks

Run from the repository root:

```
bun run format        # Biome writes fixes, then the anti-slop gate runs
bun run typecheck
bun run test
bun run pack:npm      # builds the npm tarballs into dist/npm, @5d-tech/aex-cli last
bun run smoke:node    # builds aex and drives it under Node
bun kit/make-kit.ts   # builds the aex kit
```

Run `bun run smoke:node` when you change `cli/` or a package `aex` bundles.
CI runs it. `bun kit/make-kit.ts` takes the specs, docs and skills from
`vendor/protocols`, so clone protocols beside this repository first.

**Done means** `format`, `typecheck` and `test` pass. Say which checks you
ran.

## Releasing

Every package has its own `version`. To release, bump the versions that
changed (and the ranges of packages that depend on them), merge to main,
then run the **Publish** workflow from the Actions tab. It skips a version
npm already has. `@5d-tech/aex-cli` is published last. `aex` bundles the SDKs from
this workspace, and `aex init` and `aex sdk update` write the SDK versions
from each package's own `package.json`, so `aex` and the SDKs release
together. Consumers (the agents) then bump their pins.

## This repository is public

Anyone can read everything pushed here: code, comments, docs and tests, and
also branch names, commit messages, pull request titles and descriptions, and
review replies. Deleting something later doesn't take it back.

- Don't name private repositories, their paths or their code.
- Don't use internal ticket numbers (Linear issue IDs) or links to internal
  trackers, chat or documents, in a branch name either.
- Describe a change by what it does in this repository. When it was made for a
  private project, leave that reason out.

## Conventions

- **`aex` runs under Node.** Code in `cli/src` and `cli/index.ts` uses
  `node:` modules, never the `Bun` global or the `bun` module. Biome enforces
  this. Tests may use Bun. Template text that `aex init` writes for a guest
  agent may name Bun, because that code runs under Bun in the guest
  (`cli/src/cli/init.ts`).
- **`@axe-protocol/core` and `@pic-protocol/core` run under Node** inside `aex`. Their `src`
  uses `node:` modules, never the `Bun` global or the `bun` module. Biome
  enforces this. Tests may use Bun.
- **Do not run `cli/scripts/build.sh` without asking the person.** It
  replaces `~/.local/bin/aex`.
- **One deflate.** Agent file bytes are written only through
  `packages/axe-protocol/src/bundle/deflate.ts`, so the same input packs to
  the same bytes under Node and Bun.
- **The person**: whoever you are working for. Use it in docs and comments
  instead of "the user".
