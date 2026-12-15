# Portal and axe SDKs

TypeScript packages for building agents that speak
[Portal](https://github.com/5d-tech/protocols/tree/main/portal) and run in
[axe](https://github.com/5d-tech/protocols/tree/main/axe).

```sh
bun add portal-protocol axe-protocol axe-kit
```

| Package | For |
|---|---|
| [`portal-protocol`](packages/portal-protocol) | Portal clients and servers |
| [`axe-protocol`](packages/axe-protocol) | Reading, packing and checking agent files |
| [`axe-kit`](packages/axe-kit) | An agent's model access, runtime tools and tool loop |
| [`@5d-tech/scene-loop`](packages/scene-loop) | An agent with a scene, written as an event loop |
| [`pic-kit`](packages/pic-kit) | A local PIC provider |

Example agents are in [5d-tech/agents](https://github.com/5d-tech/agents).
To work on the SDKs, see [AGENTS.md](AGENTS.md).
