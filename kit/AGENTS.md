# The aex kit: context for coding agents

This folder is the aex kit, installed at `$AEX_HOME` (default `~/.aex`). It
holds `aex`, the Portal and axe specs, the guides and skills. The SDK comes
from npm, and the examples are in
[5d-tech/agents](https://github.com/5d-tech/agents).
[README.md](README.md) has what's in it and the commands. `CLAUDE.md` is a
link to this file.

## Rules

- **Don't edit files here.** An upgrade replaces the kit and carries over
  `sessions/`. Create agents outside it: `aex init <name>` works in any
  folder. To start from an example, clone 5d-tech/agents and work in the
  clone, or copy an example's folder out and run `aex sdk update` in the
  copy, then `npm install`.
- **To build an agent, follow the build-agent skill**
  (`.agents/skills/build-agent/SKILL.md`). The installer links it into
  `~/.claude/skills` and `~/.agents/skills`.
- **Start with the guides** in `docs/content/pages/` (`tutorials/first-agent.mdx`,
  `index.mdx`), then the skill.
- **The specs are the source of truth**: `portal/specs/Portal.md` for the
  wire protocol, `axe/specs/file-format.md` for `agent.json` and the agent
  file, `axe/specs/RuntimeMCP.md` and `axe/specs/ModelBroker.md` for what a
  running agent can call. Read a spec before you guess at a field or an
  endpoint.
- **The SDK comes from npm.** `aex init` names the exact versions of
  `@portal-protocol/core` and `@5d-tech/agent-core` that this aex pins. After an upgrade,
  `aex sdk update` in an agent moves it to the versions the new aex pins
  (and removes SDK tarballs that an earlier aex put in `vendor/`); then run
  `npm install`. To check a function's real name and options, read the
  installed package's types in `node_modules/<name>`. The source is in
  [5d-tech/packages](https://github.com/5d-tech/packages).
- **Tools.** `aex` and the `aex init` chat agent need Node 22 and npm. Every
  other agent shape and every example builds with Bun 1.3 or later;
  `the-repercussion-machine` also needs pnpm. Check before you start, and ask
  the user before you install either.
- **Ask the user first** before you replace an existing `~/.local/bin/aex`,
  before `aex publish`, and again before `--public`. Never ask for passwords
  or tokens, and never print the files under `~/.config/aex/`.
