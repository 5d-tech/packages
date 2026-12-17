# cli (`aex`)

Context for coding agents that work in this folder. `aex` is the command line
for axe agents: init, pack, check, inspect, run, publish, login/logout/whoami,
config, and the terminal Portal chat client. Command implementations live
under `src/cli/`, the command tree in `index.ts`. The user-facing reference is
[README.md](README.md); keep it in step with `aex <command> --help` when you
change a command or an option.

## Runtime: Node, not Bun

The shipped CLI runs under **Node** (`engines.node >= 22`). `bun run build`
bundles `index.ts` and the SDK packages it imports into `dist/aex.mjs`
with a `#!/usr/bin/env node` shebang; that file is the package's `bin`.
The source workspace stays private. `bun run pack:npm` at the root
packages `@5d-tech/aex-cli` for npm. Its executable is `aex`.
Keep it installable with npm and Node alone. Bun builds and tests it.

The SDK packages (`@axe-protocol/core` and the others) are workspace
packages in this repository, under [`../packages`](../packages), and the
build bundles them in. `aex init` and `aex sdk update` write their versions
into an agent.

Rules for runtime code (`index.ts` and `src/**`):

- **No `Bun.*` and no `bun:*` imports.** Biome's `noRestrictedGlobals` /
  `noRestrictedImports` override in the root `biome.json` fails the build on
  either. Reach for the Node module instead:
  - files: `node:fs/promises` (`readFile`, `writeFile`, `copyFile`, `open`,
    `stat`); a byte range is a positional `handle.read`
  - hashing: `createHash("sha256")` from `node:crypto`
  - processes: `spawn` from `node:child_process`
  - ports: `createServer` from `node:net`
  - sleeping: `setTimeout` from `node:timers/promises`
  - compression: never `node:zlib` to WRITE bundle data. Node and Bun ship
    different zlib builds, so the bytes differ. `@axe-protocol/core` writes the
    canonical stream the format spec pins (§3.3), through
    [`../packages/axe-protocol/src/bundle/deflate.ts`](../packages/axe-protocol/src/bundle/deflate.ts).
    Inflating with `node:zlib` is fine.
  - globs: `compileGlob` from `@axe-protocol/core` (Bun.Glob's rules, see
    [`../packages/axe-protocol/src/lock/glob.ts`](../packages/axe-protocol/src/lock/glob.ts))
- **Heavy and native dependencies load lazily.** `microsandbox` (a native
  N-API addon) is imported inside `run.ts` when a sandbox boots, and the chat
  TUI (`chatUi.tsx`: React + Ink) is imported inside `runChat()`. Neither may
  be imported at module top level: every command would pay for them at
  startup. Ink is plain JavaScript, so `aex chat` and `aex run --tui` run
  under Node like everything else. Do not add a TUI or other library that
  needs `bun:ffi` or a Bun-only native binding.
- **The build is `scripts/build.ts`**, not a `bun build` command line, because
  Ink's optional `react-devtools-core` peer must resolve to a stub. Left
  external, Bun hoists it to a static import and every command fails at
  startup without the package.
- **`dependencies` lists only what the bundle leaves external**
  (`microsandbox`). Everything the build inlines, including the SDK
  packages, belongs in `devDependencies`. The SDK packages are
  `workspace:*`, so `aex` always builds against the SDK source beside it.
  `aex init` and `aex sdk update` write each SDK's version from its own
  `package.json` (`src/cli/sdk.ts`), so `aex` and the SDKs release together.
  Check a manifest change with `npm pack` and an install of the tarball into
  a scratch `--prefix`.
- **`fetch`, `ReadableStream`, `crypto.randomUUID`, `TextEncoder` are fine**:
  they are Node globals. A streaming request body needs `duplex: "half"`,
  which Node's fetch honors.

Tests (`tests/**`, `*.test.ts`) run under `bun test` and may use `bun:test`
and Bun helpers such as `Bun.serve` for fixtures; they are excluded from the
guard.

## Working on it

- Run from source: `bun run index.ts <command>`.
- `./scripts/build.sh` builds the Node entry and replaces `~/.local/bin/aex`
  with a link to it. Ask the person before you run it: it overwrites the
  `aex` they use.
- `bun run smoke:node` (here or at the root; CI job "Checks")
  builds the bundle and drives it with `node`: version, init, pack, check,
  inspect, and the chat TUI in a pseudo-terminal. It is the only check that
  runs the shipped code under Node; extend it when you add a command that
  needs no backend.
- Smoke-test a change under Node, not only under Bun:
  `bun run build && node dist/aex.mjs pack ./some-agent`. For the chat TUI,
  run `node dist/aex.mjs chat <url>` in a real terminal.
- The chat TUI keeps its logic out of the components: session state in
  `chat.ts` (`ChatSessionController`), field editing and transcript wrapping
  in `chatInput.ts` (pure, unit-tested), layout and key routing in
  `chatUi.tsx`. Ink has no text input or scroll box; do not add a dependency
  for either.
- Tests: `bun test`. Typecheck: `bun run typecheck`.

## Configuration files

`aex` keeps its config and credentials in `$XDG_CONFIG_HOME/aex` (default
`~/.config/aex`), the remote agent cache in `$XDG_CACHE_HOME/aex/bundles`, and
the last update check (`src/cli/updateCheck.ts`) in
`$XDG_CACHE_HOME/aex/update-check.json`.
`src/cli/configHome.ts` owns the config directory and the one-time copy from
`~/.config/silver`, which earlier versions used. Every read or write of a
file in that directory calls `prepareConfigDir()` first. Tests set
`XDG_CONFIG_HOME` to a temp directory; never let a test touch the real one.

## Agent bundles

`agent.json` is an environment declaration (no harness config). Every bundle
names its own `entrypoint`; a manifest without one does not parse. Schema:
`AgentManifestSchema` in `@axe-protocol/core`; spec:
[`axe/specs/file-format.md`](https://github.com/5d-tech/protocols/blob/main/axe/specs/file-format.md) §5.
`aex init` writes a small chat agent with its own entrypoint
(`src/cli/init.ts`); `tests/init.test.ts` builds it, runs a turn and packs it.
