# How aex runs an agent

Start with the [architecture overview](https://github.com/5d-tech/protocols/blob/main/docs/content/pages/cli/architecture.mdx) for a worked example, or the [command reference](README.md) to set up a profile. This page follows the code behind `aex run`.

## A launch has two interfaces

AEX acts as the host. It boots a VM from the selected image and connects the agent to its intelligence and context. AEX can also act as the Portal client. Those responsibilities meet at launch, then the client and agent communicate directly.

```mermaid
flowchart LR
  subgraph Host
    A["aex run"]
    C["Terminal or web client"]
    L["Local PIC listener"]
  end
  subgraph VM["Local VM"]
    D["agrt"]
    G["Agent"]
    D -->|starts| G
  end
  A -.->|boots| D
  A -.->|attaches| C
  A -.->|opens when needed| L
  C <-->|Portal| G
  G -->|configured or custom| L
  G -->|built-in profile| P["Agency PIC"]
  L -->|optional upstream| P
  L --> S["Providers or existing PIC server"]
```

Dotted arrows show setup. Solid arrows from the agent show alternative request paths. A direct `--api-url` run skips the PIC paths and sends model requests to the specified endpoint.

## Follow a run

| Step | Where to start | What to look for |
| --- | --- | --- |
| Parse | [index.ts](index.ts), [runMode.ts](src/cli/runMode.ts) | Commands and options, direct endpoint conflicts, saved default and sign-in. |
| Prepare | [bundleSource.ts](src/cli/bundleSource.ts), [bundleStaging.ts](src/cli/bundleStaging.ts), [runSession.ts](src/cli/runSession.ts) | Resolve the bundle and its manifest. Choose a conversation and the files to resume. |
| Open PIC | [`openRunPic` in run.ts](src/cli/run.ts) | Turn a profile into a `RunPic` handle. This is where AEX owns lifetime, approval polling and any upstream Agency session. |
| Boot | [run.ts](src/cli/run.ts), [health.ts](src/cli/health.ts) | Prepare the VM, scope secrets to their destinations, start the guest and wait for health. |
| Attach | [runSession.ts](src/cli/runSession.ts), [chat.ts](src/cli/chat.ts), [approvalPoller.ts](src/cli/approvalPoller.ts) | Open the Portal session, attach clients to its ID and route approval requests to the active surface. |

Keep the conversation ID, the Portal bearer and PIC access separate. A saved conversation can outlive the VM. A client gets a bearer for the running agent. The VM uses host-scoped credentials for requests to the model broker and runtime MCP.

## Where to extend PIC

- **Agency.** [runtimeSession.ts](src/cli/runtimeSession.ts) mints, renews and releases the upstream session. The built-in profile uses its endpoints directly.
- **Configured.** [runtimeConfig.ts](src/cli/runtimeConfig.ts) saves account and profile choices. [localRuntime.ts](src/cli/localRuntime.ts) assembles providers, resolves grants and serves the session. [composePic](../packages/pic-protocol/src/hybrid.ts) delegates either all model traffic or all context traffic to Agency. Context determines who handles approvals.
- **Custom.** [customPic.ts](src/cli/customPic.ts) loads a trusted host module or attaches to a provisioned HTTP session. It checks returned model aliases against the manifest. [The image example](examples/agency-images.mjs) delegates just one alias to another provider.

The public extension point is [`PicSession`](../packages/pic-protocol/src/session.ts). Configured and custom implementations share the local listener. Keep CLI concerns such as terminal prompts and the VM lifecycle in AEX. For a new routing policy, start with the [module guide](https://github.com/5d-tech/protocols/blob/main/docs/content/pages/sdks/pic-protocol.mdx#write-a-custom-pic-module).

## Lifetime and failure paths

A module may call `input.openProfile("agency", …)` once per launch. AEX owns that upstream even if the module throws. A module must clean up any other partially opened resources if it fails before returning a session. After handoff, AEX calls `dispose()` on shutdown or failed boot. For an existing HTTP server, closing the local relay leaves the provisioned server session under its operator's control.

When changing these boundaries, exercise [profile selection](tests/run-mode.test.ts), [configuration](tests/runtime-config.test.ts), [local grants](tests/local-runtime.test.ts), [composition and cleanup](tests/hybrid-pic.test.ts) and [Portal session reuse](tests/run-session.test.ts). See [AGENTS.md](../AGENTS.md) for the repository checks.
