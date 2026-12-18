# Build with Agency

This folder has everything you need to build agents that run on Agency.

If you're reading this, you're part of our builder preview. We're very
excited to build with you!

Everything here will be open source in a few weeks. Until then, please keep
it to yourself and don't share the code: we're still adjusting parts of the
design. The beauty of an open protocol is that, if it works, you never meet
most of the people who use it; it just exists, and people build on it. The
drawback is that once it's out in the wild, it's very hard to change. So we
want to get it right the first time, and your feedback is how we do that.

This folder contains:

| | |
|---|---|
| `aex` | The command line for agents: make, run, chat with, pack and publish them. It's already built: `aex/aex.mjs`, one Node program |
| Docs and specs | The guides (`docs/content/pages/`) and the Portal and axe specs |
| A skill | `build-agent`, which walks a coding agent such as Claude Code or Codex through building an agent |

Two things live elsewhere:

- **The SDK is on npm**: `@portal-protocol/core` (the Portal client and server),
  `@5d-tech/agent-core` (models, runtime tools, Pi modules, scenes), `@axe-protocol/core`
  (reads, packs and checks agent files) and `@5d-tech/scene-loop`. Its
  source is in [5d-tech/packages](https://github.com/5d-tech/packages).
- **The examples**, twelve complete agents, are in
  [5d-tech/agents](https://github.com/5d-tech/agents).

## Portal and axe: two protocols for open agents

**Portal is how a client talks to an agent.** It's built for rich
conversations between agents and the apps people use to reach them: visual,
interactive, auditable and secure. It is JSON over HTTP, with Server-Sent
Events for streaming. A client opens a session, sends the person's messages
as turns, and reads back an event log: text as it streams, tool calls,
files, and the HTML cards and scenes the agent shows. The log is the record,
so a client can reconnect and pick up where it left off. Any server that
speaks Portal is an agent a client can use, wherever it runs
(the `bank-auth` example runs on its own servers). The spec is
`portal/specs/Portal.md`.

**axe is how an agent is packaged and run.** It has two parts, packaging and
a runtime. It makes agents portable and gives every agent a floor of
functionality to build on.

- **Packaging.** If you've built a mobile app, you know a built app is just
  a special zip file. An `.axe` file is too: a zip file made for agents, with
  an open format. `agent.json` declares the agent: its name, which files it
  includes, how to start it (`entrypoint`), and what it needs from the host
  (models, memory, web search, the person's connected services). `aex pack`
  turns the folder into one `.axe` file.
- **Runtime.** A phone gives every app the same APIs (the camera, contacts,
  location). axe's runtime, **agrt**, does the same for agents. A host,
  such as Agency or `aex run` on your laptop, boots the `.axe` file in a
  sandbox and gives it a model broker (OpenAI-compatible, for tokens), the
  runtime tools (RT, an MCP server for memory, web access, connectors,
  payments and the owner's approvals), and its environment.

Right now `axe` is primarily used to serve agents that speak `Portal`, but
there is no reason why agents built on `axe` couldn't run `A2A` or other protocols
in the future.

The specs are in `axe/specs/`.

**They meet in one place: a running axe agent serves Portal.**

```
client ── Portal ──▶ host ──▶ your agent, in a sandbox (from the .axe file)
(web, app,          (an index,      │
 aex chat)           or aex run)    ├──▶ model broker: the models it asked for
                                    └──▶ RT: memory, web, connectors, approvals
```

Portal carries the conversation **out** to the person; the broker and RT
carry the agent's requests **in** to the host. A client never needs to know
how the agent is packed or hosted, and the agent never holds the person's
credentials: the host does that work and applies the owner's grants. The
guides start at `docs/content/pages/index.mdx`.

## What you need

- **macOS on Apple silicon**, or Linux (x64 or arm64). Only macOS on Apple
  silicon has been tested.
- **Node 22 or later**, with npm. `aex` runs on Node.
- **Bun 1.3 or later**, to build agents. Every example and every agent with a
  Pi harness or a scene builds with Bun. Install it with
  `curl -fsSL https://bun.sh/install | bash`. (The plain chat agent from
  `aex init` also builds with npm alone.)
- **pnpm**, only for `the-repercussion-machine`, whose scene is a separate
  app. Install it with `npm install --global pnpm`.
- **An LLM.** Either an Agency account (`aex login`), or any
  OpenAI-compatible endpoint and its key (ex: OpenRouter).

## Install

1. Sign in to Agency and download the kit from
   **https://app.agency/aex/kit/download**.
2. Unzip it. Safari unzips it for you, into `~/Downloads/aex-kit`;
   otherwise run `unzip ~/Downloads/aex-kit-*.zip -d ~/Downloads`.
3. Run the installer inside it:

   ```sh
   bash ~/Downloads/aex-kit/install.sh
   ```

The installer:

- copies the kit to `~/.aex` (set `AEX_HOME` to choose another folder)
- installs the CLI dependencies, including `microsandbox` for local VMs
- installs PixelGUI on macOS and Linux (arm64 or x64). The kit includes the
  presenter and native binding. The installer downloads the matching Electron
  release from GitHub, verifies its SHA-256 checksum, and caches the archive
  under `$XDG_CACHE_HOME/aex/electron` (default `~/.cache/aex/electron`).
- links `~/.local/bin/aex` to `~/.aex/aex/aex.mjs`
- links the `build-agent` skill into `~/.claude/skills` and
  `~/.agents/skills`, so coding agents find it in any project

Then you can delete the download. Check it:

```sh
aex --version
```

If the shell can't find `aex`, add `~/.local/bin` to your `PATH`.

In Rex or another Kitty graphics terminal, run `aex run ./my-agent`.
When **Scene pending** appears, press **Ctrl+]** to open the scene or return
to chat. The runtime runs on the host and is shared by your agents.

## Upgrade

The aex kit is deprecated: run `aex upgrade` to see how to switch to npm.

To install another kit over this one, stop local runs and leave them stopped
until the upgrade finishes, then download the new kit and run its `install.sh`.
Keep `AEX_HOME` outside the download. The installer refuses symlinks at
`AEX_HOME` and `$AEX_HOME/sessions`.

The installer sets up the renderer and copies saved sessions before it
switches kits. It prints the path to the previous kit, including its sessions.

Run `aex run ./my-agent --resume` to continue the latest session saved from
that path. To resume a specific session, run `aex sessions ls --json` and
copy the full `meta.sessionId`. Use it in place of `<id>` in
`aex run ./my-agent --resume <id>`.

Remove the backup once you've checked the sessions you need.

If the copy fails, the old kit stays in place. If the switch or a link fails,
the installer tries to restore the old kit and sessions. It leaves any links
already changed outside the kit as they are.

If the installer stops during the switch and the kit is missing, move the
printed backup back to `$AEX_HOME` (default `~/.aex`) before retrying. Remove
a leftover `$AEX_HOME.install-lock` directory only after the installer exits.

Keep your own agents outside the kit. Run `aex sdk update` in each agent
to move it to the SDK versions the new `aex` pins, then `npm install`.

## Make your first agent

Run this in any folder outside `~/.aex`:

```sh
aex init my-agent
cd my-agent
npm install
npm run build          # writes dist/agent.js
```

`aex init` writes a small chat agent:

- `agent.json`: the manifest (name, what the agent asks the host for, how
  it starts)
- `src/agent.ts`: a Portal server that calls a model once per turn
- `package.json`: the SDK from npm, at the exact versions this `aex` pins

## Run it

`aex run` boots the agent in a small local VM, the same way an index runs it.
The first run downloads the runtime image. Give the agent a model in one of
two ways:

```sh
# Your own OpenAI-compatible endpoint:
aex run . --api-url https://openrouter.ai/api/v1 --api-token "$OPENROUTER_API_KEY" --model deepseek/deepseek-v4-flash

# Or sign in to Agency, and use its models and capabilities:
aex login
aex run .
```

- In a terminal, `aex run` opens a chat in the terminal.
- `--web` opens a chat in the browser instead. Add `--tui` to open both.
- `--serve` only prints the agent's URL; talk to it with
  `aex chat <url>`. When stdin or stdout is not a terminal (a pipe, a script),
  `aex run` does the same, unless you pass `--tui`.

A model URL on `localhost` doesn't work, because inside the VM `localhost`
is the VM.

## Pack and publish

```sh
aex pack .                  # writes <name>.axe
aex check <name>.axe        # checks the file against its lockfile
aex publish .               # to the index you signed in to; private until you add --public
```

## Build with a coding agent

The installer links the **build-agent** skill for Claude Code, Codex and
other agents that read `~/.claude/skills` or `~/.agents/skills`. Ask yours
to "build an agent that …". The skill takes it from the idea, through the
agent's shape, a brief, mockups and the scene, to a tested and packed agent.
The paths the skill names are in this kit, in
[5d-tech/agents](https://github.com/5d-tech/agents), or in the SDK packages
under `node_modules/`.

## Examples

The examples are in [5d-tech/agents](https://github.com/5d-tech/agents),
one folder each. Clone it and install once at its root:

```sh
git clone https://github.com/5d-tech/agents
cd agents
bun install
(cd croaker && bun run build)
aex run croaker --web --api-url … --api-token … --model …
```

To start your own agent from an example, work in the clone, or copy the
example's folder out and run `aex sdk update` in the copy, then
`npm install`.

| Example | What it shows | Build |
|---|---|---|
| `one-file` | Four agents of one file each, to start from: `echo.ts` (no model), `chat.ts` (the model broker), `pi.ts` (a Pi coding agent) and `scene.ts` (a scene app) | `bun run build:chat` (or `:echo`, `:pi`, `:scene`) |
| `bank-auth` | **A remote Portal server.** Portal is plain HTTP, so an agent can be any web server, not only an agent file. A bank's agent that signs users in mid-conversation, with an authorization server and a host | None: run its parts with `bun` (its README). Not run with `aex` |
| `tally` | The smallest scene-loop app: a counter whose buttons are code, whose model uses the same events as tools, and whose model can write a shell command that drives it ("add the Fibonacci numbers every 5 seconds") | `bun run build`; `bun run dev -- --fake-model` to try it |
| `cube` | A cube on a 3D plane that the keys and the model drive with the same events | `bun run build` |
| `assistant` | To-dos and reminders: timers from state, background model calls, the runtime's tools from a task | `bun run build` |
| `triage` | A to-do inbox where a decision model routes free text: code acts when it's sure, the model answers the rest | `bun run build` |
| `croaker` | A character in a 3D scene, on `@5d-tech/scene-loop`: the panel and keys are code, a chat message or a poke is a model turn, and the model performs with the same event the buttons use | `bun run build` |
| `morphy` | A full Pi coding agent behind Portal, with a canvas scene that shows the images it publishes | `bun run build` |
| `mayday` | A scene-first agent: a cockpit simulator in the browser while the agent, as air traffic control, talks you down | `bun run build` |
| `desktop` | A retro desktop where the model designs apps and a fast model builds them | `bun run build` |
| `the-repercussion-machine` | A Pi agent made of skills, with a React scene | `bun run build` (needs pnpm) |
| `chalk/black-board-agent` | A streaming scene: the model draws on a blackboard in chalk, one SVG element at a time | `bun run build` |

The scene-loop apps `tally`, `cube`, `assistant` and `triage` also run
without a sandbox, in a local page that hosts the scene
(`tools/scene-host`): `bun run dev -- --fake-model` in the example's
folder, then open http://localhost:4760.

## What's in the kit

The kit keeps the layout of
[5d-tech/protocols](https://github.com/5d-tech/protocols), where the specs,
guides and skills come from, so a link in a spec or a README works here too.

| Path | What it is |
|---|---|
| `docs/content/pages/` | The guides, in Markdown: start with `index.mdx` and `tutorials/first-agent.mdx`. `aex docs` opens them as a site, from `docs/out` |
| `portal/specs/Portal.md` | The Portal spec: sessions, turns, the event log, HTML cards and scenes |
| `axe/specs/` | `agent.json` and the agent file (`file-format.md`), and the APIs a running agent can call (`RuntimeMCP.md`, `ModelBroker.md`, `agent-process.md`). `axe/specs/README.md` is the index |
| `tools/scene-host/` | A local page that hosts a scene, for trying an agent without a sandbox |
| `.agents/skills/build-agent/` | The skill for coding agents |
| `bundle-skills/` | Skills for an agent's own model (scenes, artifacts), to copy into its bundle |
| `aex/` | The `aex` program |
| `install.sh`, `VERSION` | The installer, and this kit's version |

## Commands

| Command | What it does |
|---|---|
| `aex init <name>` | Makes a new chat agent folder |
| `aex sdk update [dir]` | Points an agent's SDK dependencies at the versions this `aex` pins |
| `aex run <dir-or-file>` | Runs an agent in a local VM |
| `aex chat <url>` | Chats with a running agent in the terminal |
| `aex docs` | Opens the docs site, served from the kit on this machine |
| `aex pack <dir>` | Packs an agent file |
| `aex check <file>`, `aex inspect <file>` | Checks an agent file, or prints its lockfile |
| `aex login`, `aex logout`, `aex whoami` | Signs in to an index (Agency by default) |
| `aex publish <dir-or-file>` | Packs, checks and publishes an agent |
| `aex config` | Shows or changes settings, such as the index URL |

`aex <command> --help` lists every option.

## Uninstall

```sh
rm -rf ~/.aex ~/.local/bin/aex ~/.claude/skills/build-agent ~/.agents/skills/build-agent
```

This is for the kit. If you switched from the kit to npm, do not run it: `~/.aex`
holds the npm aex's sessions and local memory too. Remove that aex with
`npm uninstall --global @5d-tech/aex-cli` and keep `~/.aex` unless you want to
delete your sessions.

Uninstalling leaves previous kit backups and their saved sessions in place.
The installer prints each backup location during the upgrade.

`aex` keeps sign-ins in `~/.config/aex`. Remove that folder too to sign out
everywhere.
