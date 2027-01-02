# aex

`aex` is the command line for agent authors. It works with axe agents: it
creates an agent source directory, packs it into an agent file, checks and
inspects agent files, runs an agent in a local microVM, opens a terminal
Portal chat with any Portal agent, and publishes agents to an index.

A local run connects a Portal client to an agent in a VM. Its PIC profile
supplies models and context. You can sign in to Agency, configure providers
or connect a custom implementation. The [architecture overview](https://github.com/5d-tech/protocols/blob/main/docs/content/pages/cli/architecture.mdx)
walks through a run with Agency text and OpenRouter images. The
[contributor guide](https://github.com/5d-tech/packages/blob/main/cli/ARCHITECTURE.md) maps each step to the source.

The specifications define the formats.

- `agent.json`, the `files` allowlist and the agent file layout: [axe/specs/file-format.md](https://github.com/5d-tech/protocols/blob/main/axe/specs/file-format.md).
- [How PIC works](https://github.com/5d-tech/protocols/blob/main/docs/content/pages/concepts/pic.mdx) and the [axe specifications](https://github.com/5d-tech/protocols/blob/main/axe/specs/README.md).
- The protocol `aex chat` speaks: [portal/specs/Portal.md](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md).

## Install

The npm package is `@5d-tech/aex-cli`. It installs the `aex` command. Agents it
creates take the SDK from npm. Use Node 22 or later. Setup is three steps:

```sh
npm install --global @5d-tech/aex-cli
aex skills install
aex login
```

`aex skills install` links the build-agent skill into `~/.claude/skills` and
`~/.agents/skills`, so your coding agent can use it. `aex login` signs you in
to Agency.

Using your own model instead? See
[Choose a PIC profile](https://dev.app.agency/docs/cli/aex#choose-a-pic-profile).

Optional: for interactive scenes, run `aex scenes install` once to download
the matching Chromium browser.

To work on `aex` and the SDKs, build from a clone of
[5d-tech/packages](https://github.com/5d-tech/packages): run
`bun install` at the repository root, with
[5d-tech/protocols](https://github.com/5d-tech/protocols) cloned beside it, then
`cli/scripts/build.sh`, which builds `cli/dist/aex.mjs` and links it to
`~/.local/bin/aex`. The aex kit is deprecated: see
[Moving from the kit to npm](#moving-from-the-kit-to-npm).

The built CLI runs under Node 22 or later. Bun is the development toolchain.
To run a command from source without a build, use `bun run index.ts <command>`
in this folder.

## Commands

Run `aex --help` or `aex <command> --help` for the options of your build.

| Command | What it does |
|---|---|
| `aex init <name>` | Creates the source directory of a small chat agent with its own entrypoint. |
| `aex upgrade` | Says how to update aex: the npm command, or on the deprecated kit, how to switch to npm. |
| `aex sdk update [dir]` | Points an agent's SDK dependencies at the versions this aex pins. |
| `aex scenes install` | Installs Chromium for scenes. Add `--dry-run` to preview the download. |
| `aex skills install` | Links the build-agent skill into `~/.claude/skills` and `~/.agents/skills`. Replaces an old link, skips a real folder. Add `--dry-run` to preview, and `--json` with it for a report. |
| `aex docs` | Opens the docs: the hosted site, or a local docs build when there is one. |
| `aex pack <source-dir>` | Packs a source directory into an agent file. |
| `aex check <bundle>` | Checks an agent file against its lockfile. |
| `aex inspect <bundle>` | Prints the lockfile of an agent file. |
| `aex run [agent]` | Runs an agent locally or opens terminal chat with a running Portal agent by URL. |
| `aex chat <url>` | Opens a terminal Portal chat with an agent. |
| `aex setup`, `aex pic` | [Configure your own providers and manage PIC profiles](#local-pic-providers). |
| `aex providers`, `aex credentials` | Manage provider accounts and credentials. |
| `aex sessions` | List, remove or prune saved local sessions. |
| `aex doctor` | Check sign-in, settings, the local VM and scene support. |
| `aex completion <shell>` | Generate shell completions. |
| `aex login` | Signs in to an index. |
| `aex logout` | Signs out of an index. |
| `aex whoami` | Prints the signed-in account. |
| `aex clear` | Archives the signed-in account's local development chats. |
| `aex config` | Shows or changes the CLI configuration. |
| `aex publish <dir-or-bundle>` | Publishes an agent to an index. |

### JSON output for scripts

Append `--json` to an informational command to get one JSON document on
stdout. Check the exit status before using the result. Diagnostics go to
stderr. Both `check` and `doctor` can return a report and exit nonzero when
they find a problem.

```sh
aex pic list --json | jq -r '.defaultProfile'
aex pic list --json | jq -r '.profiles[] | [.name, .kind, (.transport // .agency // "-")] | @tsv'
aex config get image --json | jq '.value'
```

| Command with `--json` | Result |
|---|---|
| `pic list` | `defaultProfile` and `profiles`, including the built-in `agency` profile. Configured profiles have `kind: "local"` and can have `agency` set to `models` or `context`. Custom entries report `transport` (`module` or `http`) and omit paths, URLs and credential references. |
| `providers list` | `adapters` and `providers` plus the same profile report. Account settings are omitted. |
| `credentials list` | `credentials` with the provider, reference, kind and local presence. Presence is `null` for OAuth or an unconfigured account. Secret values are omitted. |
| `whoami` | The signed-in account and its namespaces. |
| `config`, `config get [key]`, `config pic-default` | All preferences and paths, a `key` and `value` pair, or the `defaultProfile`. An unset value is `null` unless it has a built-in default. |
| `sessions`, `sessions ls` | The same array of saved sessions. |
| `check <bundle>`, `inspect <bundle>` | Integrity result with `ok`, or the complete lockfile. |
| `doctor` | An array of diagnostic checks. |
| `scenes install --dry-run` | Browser name and Playwright's preview text. |
| `completion <shell>` | Shell name and script. |
| `--help`, `--version` | Usage, arguments, flags and subcommands, or CLI and kit versions. |

### `aex init <name>`

Creates the directory `<name>` in the current directory. `<name>` is also the
agent's name in `agent.json`, so it must be a valid agent name.

```
<name>/
├── agent.json        # name, version, manifestVersion, about, files, runtime, entrypoint, env
├── package.json      # build script; @portal-protocol/core and @5d-tech/agent-core from npm
├── tsconfig.json
├── .gitignore
├── README.md         # what each file is for, and the steps to build and run
└── src/agent.ts      # the agent: one model call per turn
```

`src/agent.ts` is a Portal server on `@portal-protocol/core` and
`@5d-tech/agent-core`, the shape of
[`one-file/chat.ts`](https://github.com/5d-tech/agents/blob/main/one-file/chat.ts)
in 5d-tech/agents: each turn sends
the conversation so far to the model broker and writes the answer. The
`entrypoint` in `agent.json` is `bun dist/agent.js` (the guest runs Bun) and
its `files` allowlist is `["dist/**"]`, so build before `aex run` or
`aex pack`. After the file list, `aex init` prints the next steps:
`cd <name>`, install, build and `aex run .`, with `bun` in place of `npm`
inside the agents repository.

`package.json` names `@portal-protocol/core` and `@5d-tech/agent-core` from npm, at the exact
versions this aex pins. Where you create the agent determines how it builds.

- **Inside a clone of [5d-tech/agents](https://github.com/5d-tech/agents)**,
  the agent is one more Bun workspace: run `bun install` at the root of the
  clone, then `bun run build`.
- **Anywhere else**, build with `npm install` and `npm run build` (esbuild
  bundles `dist/agent.js`).

### `aex upgrade`

`aex upgrade` makes no request and changes nothing. An aex installed with npm
prints how to update it and exits 0:

```
npm install --global @5d-tech/aex-cli@latest
```

An aex that runs from a kit prints how to switch to npm; see
[Moving from the kit to npm](#moving-from-the-kit-to-npm).

### Update notice

An aex installed with npm says before a command, on stderr, when npm has a
newer version, and prints the command above. About once a day it asks
`registry.npmjs.org` for the latest version of `@5d-tech/aex-cli`, with no
login sent; the next command shows the answer. It keeps the answer in
`$XDG_CACHE_HOME/aex` (default `~/.cache/aex`). Set `AEX_NO_UPDATE_CHECK=1`
to turn it off. It also stays off in CI and when stderr is not a terminal,
and for `aex completion` and `aex upgrade`; `aex upgrade` still makes no
request. The check finds the registry by DNS over IPv4 only and skips
`/etc/hosts`, so some networks never see the notice.

### `aex docs`

Opens the docs in the browser. Without a local docs build, as on an npm install, it opens the hosted docs at `https://dev.app.agency/docs`. An aex run from a clone of 5d-tech/packages serves the clone's docs build once `bun run build` in `vendor/protocols/docs/` has made one, and an aex run from an aex kit serves the kit's `docs/out`. It serves a build on `127.0.0.1` (port 4790, or any free port) with no network and no sign-in; `--port <n>` picks the port and Ctrl+C stops it. `--no-open` only prints the URL.

### `aex sdk update [dir]`

Points the SDK dependencies in the agent's `package.json` at the versions
this aex pins. It touches only the SDK packages the agent already names. An
agent made by an earlier aex took the SDK as tarballs in `vendor/`; the
command deletes those tarballs. Run `npm install` after it.

### `aex pack <source-dir>`

Packs a directory that holds an `agent.json` into an agent file. The file
holds every file that the `files` allowlist admits (or every file, when
`agent.json` has no `files`), plus a generated `ai.lock.json` with the
SHA-256 and size of each file. `node_modules/` and `.git/` are never read.
The same input gives the same bytes, under Node and under Bun. When a file
that `entrypoint` runs is missing from the agent file (for example `dist/agent.js`
before `npm run build`), pack still writes it and prints a warning: the agent
cannot start without that file, and `aex publish` refuses it.

After it writes the file, `pack` prints what `files` kept and dropped. `pack`
fails when `files` drops a file that `agent.json` points at and that exists
on disk (a local `visuals.icon`, a `schedule.promptPath`).

| Option | Meaning |
|---|---|
| `-o, --output <path>` | Output path. The default is `./<name>.axe`, with `<name>` from `agent.json`. |
| `--verbose` | List every path with the decision `files` took for it. |

```sh
aex pack ./my-agent            # writes ./my-agent.axe
```

### `aex check <bundle>`

Checks an agent file: the archive is well formed, it stays within the size
limits, and the SHA-256 of every file matches `ai.lock.json`. `<bundle>` is a
local path or an `http(s)://` URL. It also accepts an agent folder, which it
packs in memory the way `aex run` does and writes nowhere. On a folder the
check covers structure, the manifest and the size caps; the checksums are
made from the same files, so they always match. A folder must also hold the
files its `entrypoint` runs, as `aex publish` requires of an agent file, so
build the agent first; this applies with or without a `files` list, and a
`setup` command in `agent.json` waives it. With `--json`, the result for a
folder also has `folder: true`.

This is an integrity check, not a signature check: a person who changes a
file can also change the lockfile. Agent files are not signed today.

### `aex inspect <bundle>`

Prints the name, version, manifest version, lockfile version and file list
(hash prefix, size, path) of an agent file, without a check. `<bundle>` is a
local path or an `http(s)://` URL.

### `aex run [agent]`

**Connect by URL.** Give `aex run` a Portal base URL or protocol root to
open the same interactive terminal session as [`aex chat`](#aex-chat-url).

```sh
aex run https://bank.examples.agency
aex run https://agent.example.org/portal.v1/ --token-env MY_AGENT_TOKEN
```

The agent stays on its server. You can skip VM setup, model configuration
and `aex login`. URL connections accept `--tui`, `--scene-renderer` and
`--token-env`. Press Ctrl+C twice to disconnect.

**Run locally.** The current folder is the default.
By default, `aex run` boots a runtime image in a
[microsandbox](https://github.com/microsandbox/microsandbox) microVM, copies
the agent file into the VM, and starts it. When the agent answers on its
Portal endpoint, `aex run` prints `Agent ready at http://127.0.0.1:<port>`.
In terminal chat, press `Ctrl+C` twice to stop the run. A headless run stops on one `Ctrl+C`.

Omit [`env.target`](https://github.com/5d-tech/protocols/blob/main/axe/specs/file-format.md#54-the-linuxamd64-glibc-profile)
to let microsandbox choose the native image. If your agent needs x86-64
Linux with glibc 2.36 or newer, set `"target": "linux/amd64-glibc"` in
`env`. `aex run` checks the booted guest before starting the agent,
including when you pass `--image`. It stops if `uname -sm` and
`getconf GNU_LIBC_VERSION` cannot confirm the target. Microsandbox uses the native CPU.

Older versions of `aex pack` wrote this target even when the source omitted
it. Repack portable agents from source to restore automatic selection.

On Apple silicon, run `aex apple-vm install` once to enable automatic selection.
This requires Rosetta, private APFS storage, Docker with Buildx, jq and Zig.
The npm release includes the signed helper. Source-only kits also need Rust,
Cargo and Xcode Command Line Tools. The installer downloads a 697 MB Kata
archive to get the ARM64 kernel. Use `--kernel /absolute/path/to/Image` to
supply your own. See [setup and isolation](https://github.com/5d-tech/packages/blob/main/cli/prototype/vz/README.md).

Portable agents use ARM64 microsandbox. Agents that declare
`linux/amd64-glibc` use Apple Virtualization with Rosetta. Both use the same
pinned OCI release. Offline Apple VMs have no network adapter. When granted,
internet access uses microsandbox's public network policy. The host brokers
model and PIC requests in both modes. Session files stay local. Apple VMs
share `--workspace` and `--mount` directories through VirtioFS. If your
helper predates project mounts, rerun `aex apple-vm install` after updating
the CLI. Custom disk sizes, chat imports and `--pull` remain unsupported.
Set `AEX_VZ_HOME=''` to disable automatic selection for a command.

Some older Bun releases declare both AMD64 and internet access. In terminal
chat, a configured Apple silicon Mac can offer to run a separate local copy
of a downloaded release. Choose **Run a local ARM64 copy with internet** only
if you expect the code to work on ARM64. The CLI removes `env.target` from
the temporary copy and checks its new lockfile. The download stays unchanged.
The copy uses local grants, its own sessions and the original network policy.
The CLI never selects this option automatically, even with `--yes`.

`aex run` sizes the VM from [`env.resources`](https://github.com/5d-tech/protocols/blob/main/axe/specs/file-format.md).
It starts at 1 vCPU and 1024 MiB of memory and raises each to the agent's
minimum. A memory request larger than this machine's memory fails before
the VM starts. `diskMiB` sizes the VM's writable root disk in MiB. Omit it
to keep the microsandbox default. It does not resize the session folders.

The VM has the internet that the manifest's `network` gives it. With
`"none"`, and without `--internet`, the VM reaches only the model endpoint
(`PIC_TOKENS_URL`) and, on an index, the runtime (`PIC_URL`). Agency sessions
with file sync also reach Agency's storage account over HTTPS for signed file
transfers. The runtime bearer stays scoped to the model and runtime hosts.
The run prints `Internet: on` or `Internet: off (…)` as it boots.
`AEX_LIVE_MICROSANDBOX=1 bun test tests/network-live.test.ts` checks this in
a real VM.

A run serves one Portal session, and `aex run` names it: it opens the
session on the agent under its own id (`PUT /sessions/<id>`) before any chat
attaches, and keeps it in a folder with the same id (`AEX_HOME` moves
`~/.aex`):

```
~/.aex/sessions/<session-id>/
  session.json   the agent: name, version, and the sha256 of its agent file
  events.json    the session's event log, saved as it grows
  state-root/    mounted at the agent's STATE_ROOT
  files-root/    mounted at the agent's FILES_ROOT
  run.lock       while a run serves the session (one run at a time)
```

So a session's files and history outlive the VM. When you run an agent that
has saved sessions, `aex run` lists them, newest first, and asks which to
resume, or `n` for a new one. A local agent's sessions are the ones run from
the same path, even if the agent was renamed since; a published agent's are the ones of the same agent on the
index, whichever ref or version you name (`session.json` records it as
`agency://agents/<id>`); a resumed session
hydrates the agent with its saved log, and the terminal chat shows its
history. `--resume` resumes the latest without asking, `--resume <id>` a
given one (of the same agent name or source, so a moved agent finds it), and `--new-session` (or `--yes`, or a run with no terminal) starts
a new one. A session whose agent file has changed since is marked
`agent changed since`; an agent whose new release cannot read the old log
stops the run. An agent that keeps its own sessions (card
`hydration: "none"`) cannot take aex's id: aex creates the session with
`POST /sessions`, records the agent's id as `agentSessionId` in
`session.json`, and a resume reattaches that id, which works only while the
agent still holds the session (a new VM usually does not). The web chat is
told the session id (`sessionId` in its URL) and attaches to the run's
session, so the terminal and the browser share one session and its history.
If the agent no longer holds that session, the web chat starts a new one. A
web chat that reaches the agent through a relay still creates its own
session; only the run's own session is saved.

For a local run, choose one of these inputs.

- an agent file (`.axe`);
- a source directory, which `aex run` packs to a temporary file first;
- a published agent: `@owner/name[@version]` or `agency://agents/<id>[@version]`.
  `aex run` resolves it on the index, downloads it, checks it, and keeps it in
  a cache (`$XDG_CACHE_HOME/aex/bundles`, default `~/.cache/aex/bundles`)
  unless you pass `--no-cache`. Use `./@name` for a local path that starts
  with `@`.

The `microsandbox` package that `bun install` installs starts its own `msb`
process for each VM; you do not start a daemon. It ships binaries for macOS on
Apple silicon, Linux (x64 and arm64, glibc) and Windows. Only macOS on Apple
silicon has been tested. The first run downloads the default image,
`ghcr.io/5d-tech/silver/agrt:latest`: a Linux image with Agency's agrt
daemon, which installs the agent and passes it the PIC settings. Each run checks
the registry for a newer image behind the tag and pulls only what changed, so
the guest keeps up with the protocol. When the registry cannot be reached, the
run boots the cached copy and says so. An image named by digest
(`...@sha256:<hex>`) is used from the cache.

**Model access.** Choose how the agent gets its models and context.

- **Agency.** `agency` is the built-in PIC profile and the default. Run
  `aex login` to sign in to the selected platform. Use `--pic agency` to
  choose it for one run when you have a different default. The platform
  supplies a model broker and the capabilities you grant. The agent runs
  locally. aex keeps the platform session alive and revokes it on exit.
- **Configured PIC.** `--pic personal` uses a [profile](#local-pic-providers)
  named `personal`. You can [use Agency for models or context](#combine-agency-and-local-providers)
  and configure the rest locally. An index login still works for downloads.
- **Custom PIC.** Choose a [trusted module or existing server](#use-a-custom-pic) with a named profile.

**Inference only.** `--api-url <url>` bypasses the default
profile and conflicts with `--pic`. Use an OpenAI v1-compatible base URL
such as `https://api.openai.com/v1`. The VM sees a placeholder for the
API key. Microsandbox substitutes the key on requests to the endpoint's
host. The agent gets no PIC memory or connectors, and `--model-alias`
is unavailable.

When Agency is the default and you are signed out, the terminal offers
**Sign in to Agency** and **Bring your own providers**, followed by your
configured and custom profiles. Choosing a saved profile applies
to this run only. Provider setup asks whether to save a new default.

A configured model adapter runs on the host and can use a loopback address. With `--api-url`, `localhost` inside the VM is the VM. A model server on your machine at
`http://localhost:...` is not reachable; `aex run` warns when `--api-url` is
a loopback address. Use a public URL, or your machine's LAN address if the
server listens on `0.0.0.0`.

**Grants and approvals.** The context provider handles permissions. With
Agency context, owned memory is included. `--grants none` skips optional
grants. Use `--mcp` for specific connector keys. Required connectors still
apply. An interactive launch asks about connectors. Add `--configure`
for the full permissions prompt, including internet access. For local
bundles, grant manifest connectors explicitly even with `--yes`.

During a run, answer approval requests with `/approve` or `/deny` in the
terminal chat. When using `--web` or `--serve`, keep a terminal available
for local approvals. The built-in Agency profile can open a browser
approval page without a terminal.

[Local context](#local-pic-providers) starts with owned memory and lets you
remove it with `--grants none`. Saved permissions depend on the profile
and its provider bindings. A custom HTTP session has its own fixed grants.

| Option | Meaning |
|---|---|
| `--platform <url>` | Index to resolve a published agent on and to get the session from. |
| `--no-cache` | Do not keep a downloaded agent file. |
| `--pic <profile>` | Choose `agency`, a configured profile or a custom profile for this run. |
| `--api-url <url>` | Your own OpenAI v1-compatible endpoint. Bypasses PIC and conflicts with `--pic`. |
| `--model <model>` | Own endpoint: the model name (else `$TOKENS_MODEL`, default `deepseek-v4-flash`). With PIC, request a model for the `default` alias. |
| `--model-alias <alias=model>` | Request a model for another alias that `runtime.model` names. Repeat it, or use a comma-separated list. |
| `--api-token <token>` | Own endpoint: the API key (else `$TOKENS_API_KEY`). |
| `--grants <list>` | Choose from comma-separated `owned`, `shared`, `web:search`, `web:fetch`, `userSummary:read`, `pay:spend`, or `none`. |
| `--internet` | Turn internet on for an agent whose manifest says `network: "none"`. Without it, internet is off: the VM reaches only the model endpoint, runtime and applicable session-file storage. With Agency context, `--configure` can prompt for this at launch. |
| `--mcp <keys>` | Enable manifest MCP requirements by key, separated by commas. |
| `--connector <name-or-id>` | With Agency context, attach one of your connectors that the manifest does not name. Repeat it, or use a comma-separated list. |
| `--configure` | With Agency context, prompt for optional grants, extra connectors and internet before launch. |
| `-y, --yes` | Accept requested Agency grants without prompting. Local manifests need separate connector consent. |
| `--allow-manifest-mcps` | Turn on every MCP connector the manifest declares, without a prompt. |
| `--apple-vz` | Force the experimental Apple VM on a configured Apple silicon Mac, even when the agent omits its target. |
| `--image <ref>` | Runtime image (`--image`, `$AEX_IMAGE`, `aex config set image <ref>`, or default). Cached non-local images boot without waiting on the registry and refresh in the background at most once an hour. `local://<repo>:<tag>` always pulls from a plain-HTTP registry at `localhost:5050`. |
| `--pull` | Check the registry for a newer runtime image before booting. |
| `--port <n>` | Host port. The default is a free port from 18000 to 18999. |
| `--workspace <host-dir>` | Mount this directory read/write at `/workspace` for the agent’s coding tools. |
| `--mount <host-dir:guest-path>` | Bind a writable local directory at an absolute VM path. Repeat for additional folders. |
| `--serve` | Print the local URL and skip terminal chat. Conflicts with `--tui` and `--from-export`. |
| `-v, --verbose` | Show details about the session, capabilities and VM startup. |
| `--tui` | Open terminal chat and scenes. This is the default when both stdin and stdout are terminals unless you pass `--serve`, `--chat` or `--web`. With a pipe or script the default is headless. `--tui` forces terminal chat in either case. Combine it with `--chat` or `--web` to open both clients on the same session. `--from-export` always opens terminal chat, even with `--web`. |
| `--scene-renderer auto\|raw\|png\|pixel\|window` | Select where `--tui` shows scenes. The default, `auto`, tries PixelGUI first on macOS and Linux, and opens a window when the terminal has no Kitty graphics. `window` always opens a desktop window. Also accepts `AEX_SCENE_RENDERER`; `aex config set scene-renderer <mode>` changes the default. |
| `--chat` | Open the agent in a web chat when it is ready. |
| `--web` | The same as `--chat`. |
| `--resume [session]` | Resume a saved session of this agent (`~/.aex/sessions`): the one named, or the latest. Without it, a terminal run of an agent with saved sessions asks. |
| `--new-session` | Start a new session without offering a saved one. |
| `--from-export <file>` | Resume a chat from a chat export (see below). |
| `--export-max-bytes <size>` | The most bytes the unpacked export may hold, such as `4GiB` (`$AEX_EXPORT_MAX_BYTES`). Default: 1.375 GiB, which fits the default quotas (256 MiB of state, 1 GiB of session files). |

`--chat` opens `$AEX_CHAT_URL`, else the `chat` config value, else the
index's own web app, with `?remoteUrl=<agent-url>`. For a local index
(`http://localhost:3000`) the web app is `http://localhost:5173`.

```sh
# your own endpoint, straight from a source directory
aex run ./my-agent --api-url https://api.openai.com/v1 --model gpt-4o-mini --api-token "$KEY"

# signed in: the index gives the model and the grants
aex run @owner/my-agent
aex run @owner/my-agent --grants owned --mcp docs

# open the terminal chat and the web chat on the same session
aex run ./my-agent.axe --api-url https://api.openai.com/v1 --tui --web
```

To edit a local checkout with a coding agent, mount it when starting the run.

```sh
aex run ./coding-agent.axe --workspace "$PWD"
# Choose an arbitrary absolute guest path
aex run ./coding-agent.axe --mount "$PWD:/work/repo"
```

Edits under the mount appear directly on the host. The session’s files and state
and the extracted bundle each keep their own directory. `--workspace` takes
precedence as the coding directory. With only `--mount`, the first mount is
the coding directory. The guest receives its path in `AEX_PROJECT_DIR`.
Agents built with the updated `@5d-tech/agent-core/pi` or scene-loop shell use it as their
tool working directory. A custom or previously packed agent can access the
mount by its absolute guest path. Supply mount flags again when resuming.

For terminal scenes, run an installed copy of aex and its browser runtime
outside the mounted checkout. If a writable mount overlaps the host renderer
or its dependencies, the CLI keeps chat available and explains the overlap
when an agent offers a scene.

In a Kitty graphics terminal, **Scene pending** appears above the message field
with the scene’s name and access details. Press **Ctrl+]** to open it or type
`/decline` to dismiss it. The same shortcut switches between the scene and
chat, preserving your chat draft and the scene’s editor, selection and scroll
position. You can also type `/scene` to open it.
In scene view, click the message field or press **F6**, then type and press
**Enter** to send or **Shift+Enter** to add a line. **Esc** returns focus to the
scene. To copy selected scene text to your system clipboard, click **Copy** in the
footer or press **F7**. Press **Ctrl+C** twice within two seconds to exit from either view.
Use `aex chat http://localhost:PORT` to attach to a local agent that accepts
unauthenticated sessions.

**Scenes in a window.** A terminal without the Kitty graphics protocol (the
macOS Terminal, VS Code's terminal, Windows Terminal) cannot show a scene.
When the chat starts, `aex` asks the terminal whether it shows Kitty
graphics; where it does not, **Scene pending** says the scene opens in a
window, and **Ctrl+]** opens it in a desktop window instead. The chat stays in
the terminal. The window has the same
footer: the message field, approvals and activity. Close it, or press
**Ctrl+]** in it, to set the scene aside; **Ctrl+]** in the chat or
`/scene` brings it back. The window uses the Electron runtime the developer
kit installs, or Chromium where there is none. Over SSH, or on Linux without
a display, there is no window.

To open scenes in a separate window by default for both `aex run` and
`aex chat`, run `aex config set scene-renderer window`. To use a window
only in Herdr, run `export AEX_SCENE_RENDERER=window` in that terminal.
Other terminals such as Ghostty keep their usual setting. An explicit
`--scene-renderer` takes priority over both settings.

A CLI built from source first looks for Electron beside its renderer.
If it is missing, the CLI checks the installed kit in `~/.aex` or the
absolute directory set by `AEX_HOME`. It can use the kit's Electron window
and Pixel presenter. Explicit `AEX_SCENE_RUNTIME`, `SCENE_ELECTRON` or
`SCENE_CHROMIUM` settings disable this lookup. Run `aex doctor` to see
which Pixel installation the CLI found.

On macOS and Linux (arm64 and x64), the developer kit installs PixelGUI and
Electron for terminal scenes. If Pixel cannot start, local macOS Rex tries raw
shared-memory frames next. Chromium PNG is the final fallback. Run `aex scenes install` from any
directory to get the browser version this copy of aex needs. If chat is
already open, run the command in another terminal and press Ctrl+] in chat
to retry. You can also set `SCENE_CHROMIUM` to an existing Chromium executable
before starting aex. Text chat needs no browser.
[Pixel renderer setup](https://github.com/5d-tech/packages/blob/main/tools/terminal-scene/README.md#pixelgui-renderer)

**Resume a chat from an export.** A host can export one chat as a
`.tar.gz`: its event log (`events.jsonl`), its state files with their modes
(`state/`, `state-manifest.json`) and its session files (`files/`; an older
host names the folder `artifacts/`).
`aex run <agent> --from-export <file>` continues that chat locally:

1. It reads and checks the export before it starts anything. It accepts only
   regular files whose paths stay inside `state/`, `files/` or `artifacts/`, the state
   files must match `state-manifest.json`, and the log must hold at least one
   event. Anything else stops the run.
   The unpacked export may hold at most 1.375 GiB, which fits the default
   quotas; for an export from a host with a larger session files quota, raise
   the cap with `--export-max-bytes`.
   A session file whose path clashes with another one (`a` beside `a/b`) is
   left out, with a warning. A `files/` entry wins over an `artifacts/` entry
   at the same path.
2. It writes the state files into `STATE_ROOT` (with their exec bits) and the
   session files into `FILES_ROOT`, before the agent starts.
3. It hydrates the agent with the whole log under the chat's own session id
   ([Portal "Hydration"](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md#hydration)).
4. It opens the terminal chat on that session, with the history shown. The
   next message continues the chat.

The run has no files scope: in index mode, `aex run` asks the index for a
session that keeps no copy of the agent folders, and it stops if the index
does not confirm that. So nothing is restored over the export, and the files
the index keeps for you and the agent are never read or changed. What the
agent saves stays on your computer, in the session's folders under
`~/.aex/sessions/<session-id>/`. The run uses the agent you name, at its
current release; the export does not record which agent or version made it.

- An agent that cannot rebuild a session from its event log (card
  `hydration: "none"`), or that refuses the history (`409
  hydration-insufficient`, for example when its current release cannot read
  an older checkpoint), stops the run with an error.
- `--chat` and `--web` cannot show a resumed chat yet, so they are refused
  with `--from-export`.
- An export whose chat is saved here already (imported before, and perhaps
  continued since) is refused, so it never replaces the newer history and
  files. Continue it with `--resume <session-id>`, or remove its folder to
  import the export again.
- An export made before the host stored exec bits lists every state file as
  `"file"`, so those files come back without their exec bit.
- Links in old messages to the host's artifact downloads still point at the
  host's copies.
- The history can name absolute paths from the sandbox the chat ran in, but
  the files are restored under this run's `$STATE_ROOT` and `$FILES_ROOT`,
  which can be at other paths. An agent should find its files through those
  variables, not through paths it remembers (see
  [The agent folders](https://github.com/5d-tech/protocols/blob/main/axe/specs/agent-process.md#the-agent-folders)).

```sh
aex run @owner/my-agent --from-export ./chat-export.tar.gz
```

### `aex chat <url>`

Opens a full-screen terminal chat with the Portal agent at `<url>` (the
base URL or the full `/portal.v1/` root). It reads the agent card, creates a
session, and sends each message as a turn, until you press `Ctrl+C` twice. Use it
to test a local or remote agent in an interactive terminal.

Use a URL without credentials, a query string or a fragment. To supply a
bearer token, set an environment variable and pass its name with
`--token-env`. The token goes only to the initial agent over HTTPS or to a
loopback server. The client refuses redirects and skips browser sign-in
when using a token. It never selects a model or index credential automatically.

For [Portal OAuth](https://github.com/5d-tech/protocols/blob/main/portal/specs/Portal.md#authentication), chat shows the
agent URL and requested permissions before opening your browser. Type
`/signin` to continue or `/skip` to decline. An agent can ask when you
connect or during a turn. For example, send `Sign in` to
[Example Bank](https://github.com/5d-tech/agents/blob/main/bank-auth/README.md), then enter `/signin` when
prompted. After approving in your browser, ask `Who am I?` in the same chat.
Send `balance` to try a request for additional access. Chat highlights new
permissions and records the grant in the transcript. Type `/permissions` to
check the current grant.

The authorization server must support dynamic client registration for a
native client with a loopback callback. Chat keeps the grant in memory for
this connection and discards it on exit or when you change URLs. Use
`/signout` to exit and revoke the grant when the provider supports it. Signing in
to an index with `aex login` is separate.

| Option | Meaning |
|---|---|
| `--token-env <name>` | Read the agent's bearer token from this environment variable. |
| `--uuid <uuid>` | Client UUID to send when the session is created. |
| `--scene-renderer <mode>` | Choose `auto`, `raw`, `png`, `pixel`, or `window` for scenes opened with `/scene`. The default is the `scene-renderer` config value, else `auto`. |

The default is `auto`, which prefers PixelGUI on macOS and Linux. Use
`--scene-renderer pixel` to require Pixel and see any runtime startup error.
In a terminal without Kitty graphics, `auto` opens scenes in a window (see
below); `--scene-renderer window` always does.
[Pixel renderer setup](https://github.com/5d-tech/packages/blob/main/tools/terminal-scene/README.md#pixelgui-renderer)

Each agent message has its own speaker label. Replies stream as they arrive.
The terminal renders Markdown in agent replies, including headings, tables,
links, and fenced code. The transcript follows new output until you scroll up.

| In chat | Action |
|---|---|
| Enter | Send the draft, or connect while editing the URL |
| Shift+Enter | Insert a line break. Alt+Enter also works in transcript view on terminals that send Shift+Enter as plain Enter. Pasting multiple lines also keeps them together in one draft. |
| ↑ / ↓ or Page Up / Page Down | Scroll by line or page. In a multiline draft, ↑ / ↓ move the cursor. |
| End while reading history | Jump to the latest message and follow new replies |
| Esc | Stop the current response, or leave the connection editor |
| Tab | Edit the agent URL or return to the draft |
| Ctrl+] | Open the pending scene or return to the current scene |
| Ctrl+A / E / U / W | Move to the start or end, clear the draft, or delete the previous word |
| Ctrl+C twice | Quit. The first press shows a hint for two seconds. Typing another key dismisses it. |

Type `/` to see commands available in this chat. Use ↑/↓ to select, Tab to
complete and Enter to submit. Scene commands name the installation, and
approval commands appear for the current request. Esc closes the picker.

Tool calls appear inline with elapsed time. Use `/tool N` to expand or collapse
the input and result. Failures show the end of the output and the exit code
when supplied. The scene footer shows tool activity, queued messages, and
approvals. The bar belongs to the terminal host and stays visible below every
scene. Press F6 to focus it and type `/` for commands. Use `/tool N` to open
the call in chat, or resolve a pending approval directly in the bar.
For a connector call, `/allow-all-tools` allows that connector’s non-destructive
tools for this chat. Destructive calls still require individual approval.

Enter during a turn queues a follow-up. Queued messages run in order after
the active turn. `/edit N` withdraws an unsent message into the composer.
`/drop N` removes it. The queue belongs to the open chat and clears on exit
or a change of agent URL.

When the agent supports steering, `/steer <message>` sends input to the
active turn.

Type `@filename` anywhere in the chat draft and press Tab to insert a match.
For a range, type e.g. `@chatUi:20-45` before Tab. Local runs search the coding
directory in the VM. Agents advertising Portal files also offer their published
session files, inserted as `files:` references. Chat uses native
terminal text selection. In scene view the browser receives the mouse.

### `aex clear`

Archives the signed-in account's local development chats on a host that supports
this command. The chats leave the sidebar, their saved history is kept, and
running agents keep running. The command prints the number archived.

Use `--platform <url>` to select the same platform used by `aex login`. The
default follows `AEX_PLATFORM_URL`, then `aex config get platform`, then the
default platform.

### `aex login`, `aex logout`, `aex whoami`

An index hosts published agents and can run them. These commands use the
index API that Agency serves. The default index is `https://app.agency`.

- `aex login` signs in with the OAuth authorization code grant and PKCE. It
  opens a browser, and after you sign in and approve, the index sends the
  browser back to `aex` on `127.0.0.1`. On a machine without a browser (for
  example over SSH), use `--no-browser`: `aex` prints the URL, you open it on
  any machine, and you paste the login code that the page shows. A login
  also sets the `platform` config value to that index. After sign-in it
  shows your welcome credit when you have not spent any of it. The notice
  then says that a `--public` or `--open` publish gives an invite link, and
  links the builder Discord.
- `aex` refreshes its short-lived access token by itself. The refresh token
  changes on each refresh; when a used refresh token is sent again, the
  index ends the login, and you must run `aex login` again.
- `aex logout` revokes the login on the index and deletes the stored
  credential. It deletes the local credential also when the index does not
  confirm the revocation.
- `aex whoami` prints the account and the namespaces (personal and teams)
  that you can publish into.

Each takes `--platform <url>`. The index for a command is the first of:
`--platform`, `$AEX_PLATFORM_URL`, the `platform` config value, then
`https://app.agency`.

Credentials are stored per index origin, one file for each, in
`~/.config/aex/credentials/` (mode 0600). `aex` sends a credential only to
the index that issued it.

### `aex config`

Shows or changes preferences in `$XDG_CONFIG_HOME/aex` (default `~/.config/aex`).
The PIC default lives with the profiles in `runtime.json`. Other preferences
live in `config.json`.

| Command | Meaning |
|---|---|
| `aex config [--json]` | Print every value and the file path. |
| `aex config get [key]` | Print one value (default key: `platform`). |
| `aex config set <key> <value>` | Set a value. |
| `aex config unset <key>` | Clear a value. |

| Key | Meaning | Overridden by |
|---|---|---|
| `pic` | PIC profile for runs. Defaults to `agency`. | `--pic`, `--api-url` |
| `platform` | The default index. `aex login` sets it. | `--platform`, `$AEX_PLATFORM_URL` |
| `chat` | The web chat page that `aex run --chat` opens. | `$AEX_CHAT_URL` |
| `image` | The runtime image that `aex run` boots. | `--image`, `$AEX_IMAGE` |
| `scene-renderer` | The default `--scene-renderer` for `aex chat` and `aex run --tui`: `auto`, `raw`, `png`, `pixel` or `window`. | `--scene-renderer`, `$AEX_SCENE_RENDERER` |

`aex config set` rejects a value it can't use, such as an unknown renderer.

### `aex publish <dir-or-bundle>`

Publishes an agent to an index. `aex publish` packs a directory first, and
uses an agent file as it is. It checks the file locally, uploads it, and
prints the published name, version, namespace, id, visibility, a link to the
agent's page (`/@<namespace>/<name>`), and a link to manage the agent (the page with `?edit=1`). After a public publish, when the index returns an invite link and the agent has invites left, it also prints that link and how many are left; whoever signs up with the link skips the waitlist. A public or open publish with no invite link prints no invite line. After a private publish it prints a gray hint to publish with `--public` or `--open` to get an invite link. You must be signed in (`aex login`).

When the platform asks you to approve the publish, `aex publish` prints a
link, opens it in your browser, and waits. Approve the publish on that page. `aex publish` checks every 3 seconds and stops after 15
minutes with "not approved in time; run aex publish again". Nothing is
published until you approve.

The local check refuses an agent file that lacks a file its `entrypoint`
runs, such as `dist/agent.js` in `bun dist/agent.js`, unless the manifest has
a `setup` command that may build it. Such an agent would exit as soon as it
started. Build the agent before you publish it.

| Option | Meaning |
|---|---|
| `--public` | Make the agent public: listed, and anyone can use it on the platform. Only members of its namespace can download its bundle. The default is private. |
| `--open` | Make the agent open: public, and anyone can also download its bundle (for example with `aex run @owner/name`). |
| `--to <handle>` | Publish into a team namespace (a handle from `aex whoami`). The default is your personal namespace. |
| `--note <text>` | A release note for this version (plain text, up to 2000 characters). The index stores it with the version and may show it, for example on a public agent's release post. |
| `--platform <url>` | Index to publish to. |

## Moving from the kit to npm

The aex kit is deprecated. If `aex` runs from a kit, every command prints
`the aex kit is deprecated — run aex upgrade to see how to switch to npm` on
stderr (`aex upgrade` and `aex completion` don't). `aex upgrade` on a kit
prints these steps and downloads nothing:

```
the aex kit is deprecated. to switch to npm, run:

  rm ~/.local/bin/aex
  npm install --global @5d-tech/aex-cli

then open a new terminal and run:

  aex skills install

your login, settings and sessions carry over.
keep ~/.aex: aex keeps your sessions and local memory there.
```

The `rm` line names the link you start aex from, usually `~/.local/bin/aex`,
the one the kit installer made. A path with a space or other special
character is quoted, with `~/` left outside the quotes so the shell still
expands it (`rm ~/'my bin/aex'`). If you start the kit through a wrapper
script, or run its `aex.mjs` directly, there is no link to name, so that line
says to first remove the aex command you start the kit with. Watch for these:

- Remove the link first. If npm's global folder is `~/.local`,
  `npm install --global` fails with `EEXIST` while the link is there.
- Open a new terminal afterwards, because bash remembers the old path.
- `aex skills install` points `~/.claude/skills/build-agent` and
  `~/.agents/skills/build-agent` at the npm copy of the skill; without it,
  coding agents keep the kit's old copy.
- Your login and settings (`~/.config/aex`) carry over.
- Keep `~/.aex`: the npm aex keeps its sessions, local memory and runtime state
  there too. If `AEX_HOME` names a custom folder, keep that folder instead. A
  leftover `~/.aex/aex` does no harm once the link is gone.
- If `npm install --global` fails with `EACCES`, your npm prefix needs admin
  rights; see npm's guide to fixing permissions.
- If `aex` is then not found, add `$(npm prefix -g)/bin` to your `PATH`.

## Development

- `bun test` runs the tests. `bun run typecheck` runs the type check.
- `bun run smoke:node` builds `dist/aex.mjs` and runs it under Node: version,
  init, pack, check, inspect and the chat TUI. It also checks that a pack
  under Node and a pack under Bun give the same bytes.
- [AGENTS.md](https://github.com/5d-tech/packages/blob/main/cli/AGENTS.md) has the rules for code in this folder.

## Local PIC providers

Personal Intelligence and Context (PIC) combines model access with memory,
connected accounts and other capabilities you grant the agent. You can use
the same profile with several agents. Provider credentials stay on your
computer. The agent talks to the local model broker and runtime MCP service.

Use `aex login` for Agency. Use `aex setup` to create a local profile with
your own credentials. Choose an existing account or add OpenRouter, Vercel AI
Gateway or a custom OpenAI-compatible endpoint. Type part of a model name or
ID to filter the live catalog. Arrow keys move, Enter selects, Ctrl+U clears
the search and Esc cancels. The picker shows input/output prices in USD per
million tokens when the provider supplies both.

```sh
aex pic add                        # choose Agency, configured or custom PIC
aex setup                          # go straight to provider configuration
aex pic add work                   # create another profile
aex pic edit work                  # change models, maintenance and memory
aex pic edit work --no-maintenance # disable maintenance without prompts
aex pic list
aex pic use work                   # default for future runs
aex pic use agency                 # restore Agency
aex credentials configure          # configured accounts, then optional services
aex credentials configure --all    # every installed credential-capable adapter
aex providers list
aex run ./my-agent --pic work
```

To use a separate web client, set `AEX_CHAT_URL` to a trusted Portal client
that understands the aex launch URL. Run this in a terminal so you can
respond to approvals.

```sh
AEX_CHAT_URL=http://localhost:3000 aex run ./my-agent --pic work --chat
```

The client receives `remoteUrl` and `sessionId` in the query and the agent's
run token in the URL fragment (`agentBearer`). Keep this link private. The
client can talk to the agent while aex supplies PIC and handles approvals.
The URL printed by `--serve` alone omits the run token.

Editing a configured profile keeps existing aliases, connectors, wallets and spending limits.
Editing an account with `aex credentials configure` affects every profile that
uses it. Resuming a conversation under another PIC or changing its provider
bindings requires fresh permissions. Profiles can share a memory directory.
Choose separate memory accounts and directories to keep their data separate.

To use a model installed on your computer, start Ollama and pick a model ID
from `ollama list`. The `ollama` adapter connects to `http://127.0.0.1:11434`
on the host. It needs no API key. Pass `--base-url` to use another server.

```sh
aex providers add ollama --name ollama
aex providers use ollama --for models --profile local --model qwen3.5:4b
aex run ./my-agent --pic local
```

Use the Ollama adapter for agents that need tools or vision. It checks each
model with `/api/show` before launch. If you already have a generic
OpenAI-compatible account called `ollama`, choose a new account name in both
commands.

You can keep several accounts and services configured at once.

```sh
aex providers add openrouter --name personal
aex credentials configure personal --env OPENROUTER_API_KEY
aex providers use personal --for models --profile personal --model <model-id>
aex providers add vercel-ai-gateway --name work
aex credentials configure work --env AI_GATEWAY_API_KEY
aex providers use work --for models --profile work --model <model-id>
aex config set pic work
aex config get pic                  # work
aex run ./my-agent --pic agency     # use Agency once
aex run ./my-agent                  # still uses work
aex config unset pic                # restore agency
```

`providers use` creates a model profile with local file memory when necessary.
Use `--alias <alias> --model <id>` to bind another provider to a model alias in
an existing profile. `--default` selects that profile as the launch default.
Omit `--model` in a terminal to search. Filter an alias by `--type`
(`llm`, `image`, `speech` or `systemone`) and `--capability`. Explicit IDs
skip interactive discovery and are checked at launch.

```sh
aex providers use personal --for models --profile personal --alias art --type image
aex providers use work --for models --profile work --alias review --capability tool_use vision
```
Provider choice does not determine the model: select a model id from that
provider's catalog. Required manifest capabilities must be present in the
catalog; optional unresolved aliases remain unavailable.

`providers configure <instance>` edits an account's settings. Changing a custom
endpoint clears its credential binding. `providers remove <instance>` refuses
to remove an instance still used by a profile. `credentials list` shows status
without secret values; `credentials remove <reference>` removes stored material
and reports affected instances. Credentials can be entered in a hidden prompt,
referenced through environment variables, or read noninteractively with
`credentials configure <instance> --secret-file <path> --store files`.
Private file storage is explicit and relies on filesystem permissions; it is not
encrypted. These commands do not change Agency login credentials.

Profiles live in the XDG-aware AEX config directory in `runtime.json`, with
credential references only. File secrets live separately under
`provider-credentials/`. Memory defaults to `$AEX_HOME/memory` (normally
`~/.aex/memory`). Each owner/agent scope is enforced by the runtime.

`aex pic list` shows `agency` and your configured and custom profiles.
`aex providers list` also shows the adapters and named provider accounts. The name `agency` is reserved. Both `aex config set pic agency` and
`aex config unset pic` restore the built-in default and keep your local
profiles. The setup wizard, `providers use --default` and `aex config pic-default`
all use this same preference. Signing in leaves your PIC choice alone.

An explicit `--pic` conflicts with `--api-url`.
Without an explicit profile, an endpoint takes precedence over the saved PIC
choice. Without either, aex uses the saved profile or falls back to `agency`.

Third-party adapters register from an explicitly trusted executable module:
`aex providers register ./my-providers.mjs`. They participate in the same setup
wizard. Select an external memory backend with `providers use <instance> --for
memory --profile <profile>`, or add a tool/resource component with `--for tools`.
See [@pic-protocol/core](https://github.com/5d-tech/packages/blob/main/packages/pic-protocol/README.md) for public interfaces,
server assembly, storage guarantees and current implementation limits.

The independent default implements chat models and durable memory. Additional
components supply grant-gated tools/resources; terminal and TUI approval surfaces
handle requests from interactive runs. `--grants none` removes initial memory
access, and `--grants shared` allows reading other agents' memories for the same
local owner. Headless runs advertise no requestable capabilities. Gateway image/speech routes and direct MCP connectors are described below.
Background scheduling remains outside this implementation. The existing agrt guest image still starts
the agent; the model and memory service runs independently on the local host.

### Combine Agency and local providers

Run `aex pic add work` or `aex pic edit work` to choose who supplies models and context. Sign in with `aex login` for profiles that use Agency. The built-in `agency` profile uses Agency for both.

```sh
aex pic add work
aex run . --pic work
aex pic use work      # make it the default
aex run .
```

For scripts, `aex pic add mixed --models agency` creates a profile with Agency models and local file memory. With an existing local model profile, `aex pic edit personal --context agency` switches memory, tools and approvals to Agency. Use `--context local` or `--models local` to restore saved bindings for that side. These switches belong to `pic add` and `pic edit`. To use Agency for both, select the built-in `agency` profile. Profile edits persist. To switch for one run, select another profile with `--pic`.

| Agency supplies | Your profile supplies |
| --- | --- |
| `models` — model aliases and inference | Memory, connectors and other runtime tools, including any configured memory maintenance |
| `context` — memory, connectors, other runtime tools and their approvals | Model aliases and inference |

Each run uses one Agency session. The agent sees one PIC credential. Context stays together, so you cannot mix individual connectors from both sides. Use `--mcp` for local connector bindings when Agency supplies models. The `--connector` flag requires Agency context.

The model provider sees whatever the agent includes in prompts, including memory or connector results. Local memory controls where facts are stored. It does not keep those facts out of prompts.

If you created `mixed` without a local model account, use `aex pic edit mixed` to choose one before switching to local models. Agency still checks published manifests. If a published agent requires connectors and you want local context, run its local bundle.

### Use a custom PIC

Running `aex pic add` without a name offers Agency sign-in, provider configuration and a custom implementation. All three use the same profile selection commands. For example, run `aex pic use lab` to make `lab` the default, or `aex run . --pic lab` to try it once.

#### Load a module

```sh
aex pic add lab --module ./my-pic.mjs
aex run . --pic lab
```

The module exports an async `launch(input)` function. It runs on the host with your account's permissions. Register only code you trust. AEX saves an absolute file path and loads the module only at launch. You can change the path with `aex pic edit lab --module ./another.mjs`.

#### Connect to an existing server

```sh
aex pic add external --url https://pic.example.org --token-env MY_PIC_TOKEN
aex run . --pic external
```

Set `MY_PIC_TOKEN` in the host environment to a session credential scoped to this agent. AEX stores only the variable name and the server URL. Use HTTPS or a loopback HTTP address. The server supplies the model broker at `/tokens` and runtime MCP at `/rt/mcp` under that base URL. It can be written in any language.

The server owns the session's grants, approvals, renewal and release. AEX checks model aliases at launch and issues a separate credential for its local relay. Closing the relay leaves the upstream session intact. AEX rejects `--model`, `--model-alias`, `--grants` and `--mcp` for these sessions. Use a module if you need fresh credentials or grants for each launch.

See the [public session API](https://github.com/5d-tech/packages/blob/main/packages/pic-protocol/README.md#write-a-custom-pic-module) and [Agency with OpenRouter images](https://github.com/5d-tech/packages/blob/main/cli/examples/agency-images.mjs). The example needs `aex login`, `OPENROUTER_API_KEY`, `PIC_ART_MODEL` and a local agent with an `art` image alias. In a source checkout, bundle it for Node before registering it.

```sh
bun build cli/examples/agency-images.mjs --target node --outfile ./my-pic.mjs
aex pic add artwork --module ./my-pic.mjs
aex run ./my-agent --pic artwork
```

### Share a PIC profile over localhost

Start the model broker and runtime MCP without a bundle or VM. For example,
with a model already installed in Ollama and an HTTP MCP server on port 9000:

```sh
aex providers add ollama --name local-models
aex providers use local-models --for models --profile work --model qwen3.5:4b
aex providers add remote-mcp --name tasks --url http://127.0.0.1:9000/mcp
aex providers use tasks --for connectors --requirement tasks --profile work
aex pic serve --profile work
```

Use the two URLs printed by the command. A local client needs no key or pairing.
For a Streamable HTTP MCP client such as Codex, configure the server URL directly.

```sh
curl http://127.0.0.1:8749/pic/tokens/models
curl http://127.0.0.1:8749/pic/tokens/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"default","messages":[{"role":"user","content":"Hello"}]}'
codex mcp add work --url http://127.0.0.1:8749/pic/mcp
```

The model base is `/pic/tokens`. It serves models, chat completions, SystemOne,
image generation, image edits and speech with the profile's configured aliases.
Use `--model <id>` for a one-run override and `--port 0` for an available port.
The default port is 8749. Without `--profile`, select a saved local default first.
Use a configured profile or the built-in `agency` profile. Custom modules and
pre-authorized HTTP profiles are for agent runs.

**Any process that can reach this port can use both services**, including the
selected connectors and any paid model access. Do not forward this port.
Each configured local connector call requires approval in the terminal running
aex. Run interactively for these calls. A headless listener refuses local calls
that need approval. Memory, profile data, payments, scheduling and session
resume are excluded. Stop the listener with Ctrl+C to end shared access.

On a host that supports standalone sessions, sign in with `aex login`. Select
a profile that uses Agency explicitly. Use `--connector <names-or-ids...>` to select
account connections for this run. An empty selection shares no account tools.
For example, keep the local model and replace the local context with Agency:

```sh
aex pic edit work --context agency
aex pic serve --profile work --connector "Linear"
```

For a direct hosted connection, use the provider's HTTPS runtime MCP URL with
OAuth. Choose the connections for that app in the provider's owner controls.
Direct MCP access grants no model usage. A client can send tool results to
its own model provider.

### Exa web search

Add Exa to an existing PIC profile:

```sh
aex providers add exa --name search
aex credentials configure search                 # hidden prompt or environment reference
aex providers use search --for tools --profile personal
aex run ./my-agent --pic personal
```

For scripts, bind an environment variable with
`aex credentials configure search --env EXA_API_KEY`. Interactive runs ask for
approval on the first `web_search` call. For a headless run, explicitly allow it
with `--grants owned,web:search`. Search runs on the host, so the guest does not
need internet access. Approved capability grants survive a resume of the same
local owner, agent and conversation; an explicit `--grants` choice replaces the
saved launch defaults.

The adapter uses [Exa Search](https://exa.ai/docs/reference/search), requests
highlights rather than full pages, and returns the standard RT text result.
Domain filters accept DNS hostnames, match the hostname and its subdomains, and
are enforced again locally; exclusions win. Dates are best-effort. Searches
return at most 20 results, with at most 2,000 excerpt characters each. Requests
have a 30-second deadline and a 2 MiB response limit, with no automatic retries.
`web_fetch` is a separate capability and is not supplied by the search adapter.


### Fetch, payments and maintenance

Direct HTTP `web_fetch` is included in local profiles. HTML is extracted on the
host without executing scripts. Interactive approval can allow one hostname or
all public hosts; private network addresses remain blocked in either case.
Redirect destinations are checked independently.

Configure either or both x402 wallets:

```sh
aex providers add x402-base --name base
aex credentials configure base --env BASE_PRIVATE_KEY
aex providers use base --for payments --profile personal
aex providers add x402-solana --name solana
aex credentials configure solana --env SOLANA_PRIVATE_KEY
aex providers use solana --for payments --profile personal
aex config payment-limit personal 1
```

Base uses a hex private key; Solana uses a base58-encoded 64-byte keypair.
The hidden credential prompt also supports explicitly selected private file
storage. Wallet adapters accept an optional `--rpc-url` when added. Only x402 v2
exact USDC on these mainnets is supported initially. Each purchase displays its
amount and recipient for approval; the default maximum is USD 1. The first
anonymous request obtains the offer. No signed purchase is retried automatically.
Service discovery is initially empty; agents must supply an explicit HTTPS URL.

Select a model for memory synthesis and context compaction independently of the
agent's model aliases:

```sh
aex providers use personal --for maintenance --profile personal --model deepseek/deepseek-v4.1-flash-1017
```

OpenRouter can recommend DeepSeek Flash when it appears in the catalog.
You can accept the suggestion, use the default model, search for a different
one or disable maintenance. If a saved maintenance model becomes unavailable,
aex warns and skips it for that run. The saved selection stays intact.
Without maintenance, memory synthesis remains extractive and compaction is
unavailable.

### Direct remote MCP servers

Bind an account to the key declared in the agent's `runtime.mcp`:

```sh
aex providers add remote-mcp --name calendar --url https://mcp.example.com/calendar
aex credentials configure calendar --env CALENDAR_MCP_TOKEN
aex providers use calendar --for connectors --requirement calendar --profile personal
aex run ./my-agent --pic personal --mcp calendar
```

Omit credentials for a public server. The configured URL must match the manifest
requirement. Required and explicitly selected servers attach at launch; optional
servers can request attachment interactively. Attachment lasts for the run, and
each remote tool call requires its own approval. Credentials never enter the
guest. Streamable HTTP supports bearer tokens and OAuth. To authorize a connector:

```sh
aex credentials configure calendar --oauth
aex credentials logout calendar
```

The interactive credential wizard also offers browser sign-in. Open the printed
URL and approve at the service. Tokens are stored under the AEX configuration
folder in private files (not encrypted), refreshed on the host, and never placed
in PIC profiles. Public client registration is discovered automatically; for
a pre-registered client, add `--client-id <id> --issuer <https-url>`.
Use `--callback-port <port>` with SSH port forwarding when the terminal and browser
are on different computers. OAuth discovery requires public HTTPS endpoints;
local logout removes tokens, while service-side revocation is done at the service.
Adding accounts during an approval is not implemented.

### Image, speech and System One model aliases

Bind image and speech aliases to models from either configured gateway, and
System One aliases to OpenRouter decision models:

```sh
aex providers use personal --for models --alias art --model <image-model-id> --profile personal
aex providers use work --for models --alias narrator --model <speech-model-id> --profile personal
aex providers use personal --for models --alias triage --model typesafe/jev-1.14 --profile personal
```

Declare matching `image`, `speech` and `systemone` aliases in the agent manifest. Available
models and schemas come from the gateway adapter. Current speech support requires
a known voice default and PCM16 WAV output. OpenRouter image controls include
catalog-backed image counts, reference counts, resolution tiers and aspect ratios;
speech speed is configurable where supported. Vercel retains one output and one
inline edit image. Image idempotency records live under
`$AEX_HOME/generations` and survive runtime restarts. See the
[runtime media and payment extension guide](https://github.com/5d-tech/packages/blob/main/packages/pic-protocol/README.md)
for adapter boundaries and current limits.
