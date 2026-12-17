# Portal and axe SDKs

TypeScript packages for building agents that speak
[Portal](https://github.com/5d-tech/protocols/tree/main/portal) and run in
[axe](https://github.com/5d-tech/protocols/tree/main/axe).

```sh
bun add @portal-protocol/core @axe-protocol/core @5d-tech/agent-core
```

| Package | For |
|---|---|
| [`@portal-protocol/core`](packages/portal-protocol) | Portal clients and servers |
| [`@axe-protocol/core`](packages/axe-protocol) | Reading, packing and checking agent files |
| [`@5d-tech/agent-core`](packages/agent-core) | An agent's model access, runtime tools and tool loop |
| [`@5d-tech/scene-loop`](packages/scene-loop) | An agent with a scene, written as an event loop |
| [`@pic-protocol/core`](packages/pic-protocol) | A local PIC provider |
| [`@5d-tech/aex-cli`](cli) | `aex`, the command line to build, pack, check, run and publish agents |

The repository also builds the [aex kit](kit) and holds
[`tools/terminal-scene`](tools/terminal-scene), the scene renderer built into
`aex`.

Example agents are in [5d-tech/agents](https://github.com/5d-tech/agents).
To work on the SDKs or `aex`, see [AGENTS.md](AGENTS.md).
