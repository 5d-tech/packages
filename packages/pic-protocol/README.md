# @pic-protocol/core

`@pic-protocol/core` supplies Personal Intelligence and Context (PIC) to an axe agent
through the model broker and runtime MCP profile (RT). A host can assemble a
provider from this Node-compatible library, as `aex run --pic personal` does
for a profile named `personal`. For CLI setup, run `aex setup`, then
`aex pic list` to see the saved choices. The [CLI guide](https://github.com/5d-tech/packages/blob/main/cli/README.md#local-pic-providers)
covers provider accounts, credentials and scripted configuration.
The [AEX architecture overview](https://github.com/5d-tech/protocols/blob/main/docs/content/pages/cli/architecture.mdx)
shows how a host uses a single session with multiple providers.

The host launches the agent and gives it access to PIC. The agent serves
Portal to a client of the person's choice. The library has no dependency on
a CLI, sandbox, guest SDK or Agency service.

This implementation provides authenticated RT discovery/resources/tool dispatch,
run credentials and grants, durable owner approvals, chat model alias routing,
file memory, Exa search, direct HTTP fetch, pluggable x402 payments, compaction,
direct MCP connectors, gateway image/speech routes, person profiles and
provider and credential configuration. Support for optional PIC capabilities
varies by provider.
The normative interfaces are [RT](https://github.com/5d-tech/protocols/blob/main/axe/specs/RuntimeMCP.md) and
[the broker](https://github.com/5d-tech/protocols/blob/main/axe/specs/ModelBroker.md).

The [@pic-protocol/core guide](https://github.com/5d-tech/protocols/blob/main/docs/content/pages/sdks/pic-protocol.mdx)
walks through a local server you can test without an API key. It lists a
model alias, discovers the session format and reads the pinned resource
before revoking the run.

## Assemble a server

```ts
import { createRuntime, fileRuntimeStore, serveRuntime } from "@pic-protocol/core";
import { fileMemory } from "@pic-protocol/core/files";
import { environmentCredential } from "@pic-protocol/core/credentials";
import { openAICompatibleModels } from "@pic-protocol/core/providers";

const provider = openAICompatibleModels({
  gateway: "openrouter",
  baseUrl: "https://openrouter.ai/api/v1",
  credential: environmentCredential("OPENROUTER_API_KEY"),
});
const runtime = createRuntime({
  runtimeVersion: "2026-12-11",
  store: fileRuntimeStore("/var/lib/my-host/runtime"),
  memory: fileMemory({ directory: "/var/lib/my-host/memory" }),
  models: new Map([["models", provider]]),
});

// A host chooses pins after checking its agent's manifest against this catalog.
const catalog = await provider.catalog({
  signal: AbortSignal.timeout(30_000), requestId: "launch",
}, new Set(["llm"]));
const model = catalog.find((entry) => entry.id === process.env.MODEL_ID);
if (!model) throw new Error("Choose a model from the provider's catalog");

// Only trusted owner-authorized code calls control. It is not an HTTP endpoint.
const run = await runtime.control.launch({
  ownerId: "person-1", agentId: "agent-1", conversationId: "chat-1",
  grants: ["memory:owned"],
  aliases: { default: { provider: "models", model, type: "llm" } },
});
const listener = await serveRuntime(runtime, { host: "127.0.0.1", port: 8787 });
// For a local agent, set PIC_TOKENS_URL=http://127.0.0.1:8787/tokens,
// PIC_URL=http://127.0.0.1:8787/rt, PIC_VERSION=2026-12-11 and
// PIC_AUTH_TOKEN=run.token. Mirror these into the process contract aliases.
// Keep the token out of logs. The host owns its delivery and renewal.
// On shutdown: await listener.close(); await runtime.control.revoke("person-1", run.runId);
```

Follow the [agent process contract](https://github.com/5d-tech/protocols/blob/main/axe/specs/agent-process.md) for the
environment aliases and credential delivery. A sandbox needs a reachable
host address and a host-managed credential mechanism.

The local MCP listener accepts native requests without an `Origin` header.
For a browser, pass the exact allowed origins in `serveRuntime`'s
`trustedOrigins` option. The default list is empty. A host that embeds
`runtime.fetch` must check supplied origins before removing that header.

`runtime.fetch(Request)` can instead be mounted in another HTTP server. No
listener starts at import or construction. Components are caller-owned; their
host is responsible for closing any external connections they create.

`control.touch`, `control.revoke`, `control.revokeGrant`, `control.approvals` and
`control.resolve` are owner operations. A networked owner interface must
authenticate the person before calling them. The agent's bearer cannot call
these methods. Approvals execute the stored request once, even when a retry
supplies different arguments. A crash after redemption leaves the operation
consumed: the runtime does not blindly retry an external side effect.

## Write a custom PIC module

AEX calls the named export `launch(input)` once per run. A minimal module can use the signed-in Agency session directly.

```js
// my-pic.mjs
export async function launch(input) {
  return input.openProfile("agency")
}
```

The `PicLaunch` input includes the manifest, agent and conversation IDs, runtime version, internet and interactive settings, and requested model and permission choices. Treat the manifest as untrusted data. Only load code and credentials that the person selected.

Return a `PicSession` with a `fetch` endpoint, a run token, pinned model aliases, grants and an async `dispose()` function. A session can also expose approval controls. AEX owns the listener and calls `dispose()` on shutdown or a failed boot. Your module owns any resources it opens before returning the session.

- `launchPic(runtime, options)` uses the same options as `runtime.control.launch`. It renews the run, scopes approvals to it and revokes it on disposal.
- `connectPic({ modelsUrl, runtimeUrl, token })` attaches to an existing session with a separate local credential. The upstream owner manages its lifetime.
- `withModelAliases(primary, extra)` adds distinct model aliases from a second session and combines discovery and PIC information. The primary supplies context, approvals and the default model. Disposing the combined session closes both.

### Delegate an image model

For a local agent with an image alias called `art`, use `await input.openProfile("agency", { exceptModels: ["art"] })` for the primary session. Launch a second session that pins `art` to an image provider and return `withModelAliases(primary, images)`. The agent still addresses `art`. The OpenRouter key stays with the image provider.

AEX currently exposes only the built-in `agency` profile through `openProfile`, once per launch. AEX releases that session even if module startup fails. The default model stays with Agency. For a published reference, Agency checks the whole released manifest. Run the local bundle to delegate individual aliases.

See [the complete OpenRouter example](https://github.com/5d-tech/packages/blob/main/cli/examples/agency-images.mjs) and [AEX registration instructions](https://github.com/5d-tech/packages/blob/main/cli/README.md#use-a-custom-pic).

## Combine two PIC providers

A host can use `composePic` to route one run through a local runtime and an upstream PIC session. For example, to keep the local model pins and use upstream memory and tools, replace the listener setup above with the following code. The host obtains `session` from its upstream provider.

```ts
import { composePic, serveRuntime } from "@pic-protocol/core";

const combined = composePic(runtime, run.token, {
  provides: "context",
  modelsUrl: session.tokensUrl,
  runtimeUrl: session.runtimeUrl,
  token: session.runtimeToken,
});
const listener = await serveRuntime(combined, { host: "127.0.0.1", port: 8787 });
```

Pass the listener URLs and `run.token` to the agent. Keep the upstream token on the host. Use the base URLs for the model broker and runtime, without `/models` or `/mcp`. The upstream must support HTTPS or run on loopback.

Set `provides` to `"models"` to reverse the split. The context provider handles all runtime tools and approvals. PIC information keeps its identity and grants and reports the model provider's aliases. The host manages approval prompts, session renewal and shutdown for both providers. Revoking the local run blocks access through the combined listener.

## Replace memory

Implement `MemoryBackend` from `@pic-protocol/core/contracts`, then pass it as `memory`.
Storage/search code receives trusted owner/agent scopes, never an agent-selected
owner. It need not know MCP, model APIs, approval UI, or how AEX launches a guest.
A Turbopuffer implementation can own embeddings, namespaces, indexes and record
storage behind this interface. No Turbopuffer SDK or implementation is bundled.

The service uses backend capture, ranked search, and stable ordered listing.
It frames results as data and optionally uses a supplied `MemorySynthesizer`.
Without one, synthesis is extractive and cites the retrieved records.

Run `assertMemoryContract(backend)` from `@pic-protocol/core/testing` against a fresh
backend in your test suite. Also test your backend's restart persistence,
concurrent writers and failure behavior. An eventually consistent index needs
an authoritative store or visibility overlay to meet capture visibility.

The default file backend has a 16 MiB snapshot and 10,000-record limit per owner,
16,384 characters per memory, lexical search, keyset pagination and atomic
snapshot replacement. It keeps data outside conversation files, in hashed owner
directories. It is intended for one machine and local filesystems. Writers use
an exclusive lock; a crashed writer leaves a lock that must be removed only
after establishing that the writer is no longer running. It never steals a
lock from a potentially live writer. Changing backends does not migrate data.

## Register providers in AEX

A provider definition describes a role (`models`, `memory`, `tools`, `payments`, or `connectors`), setup
fields, credential requirements, and a factory. The `tools` role returns a
`RuntimeComponent` with tools and/or resources. All pass through the runtime's
schema and grant checks. A tool can require approval on every call with
`approval: "always"`. Headless runs fail such calls rather than waiting forever.

Create a trusted JavaScript module exporting `register(registry)`:

```js
import { myMemoryBackend } from "my-memory-package";

export function register(registry) {
  registry.register({
    id: "my-memory", name: "My memory service", contractVersion: 1,
    role: "memory",
    fields: [{ name: "namespace", label: "Namespace", required: true }],
    credential: {
      label: "Service API key", environment: "MY_MEMORY_KEY",
      help: "Create a key for your memory service.",
    },
    create(settings, credential) {
      return myMemoryBackend({ namespace: settings.namespace, credential });
    },
  });
}
```

Then `aex providers register ./my-providers.mjs`. This explicitly trusts and
executes that module on the host; it is never taken from an agent manifest.
Its provider appears in `providers list` and `credentials configure --all`.
Add an instance, configure credentials, and select it with
`providers use <instance> --for memory --profile <profile>`.

`ModelProvider` supplies catalog descriptors and executes pinned requests.
`RuntimeTool`/`RuntimeResource` implementations receive trusted identity and
cancellation. The host selects schemas, descriptions and grant keys. Standard
capability names must follow the linked RT specification. Implementations are
trusted host code, not a security sandbox. Native SDK dependencies belong in
adapter packages, not in the runtime core.

## Credentials and configuration

`CredentialStore` has versioned writes, metadata listing and deletion. Provider
factories receive only a bound `CredentialResolver`. It resolves the current key
for each call, so rotation does not change profiles. Built-in gateways reject
redirects to prevent forwarding credentials to a different destination.

AEX currently supports environment references and explicitly selected private
files. File directories are mode 0700 and records 0600; they are not encrypted.
Connector OAuth has a built-in browser setup and private-file refresh-token store.
OS keychains, external secrets managers and workload identity can be supplied by host integrations. Agency
login remains separate and unchanged. Profile configuration contains references,
not secrets. Credential configuration does not change the default profile.

## Limits and current coverage

The listener bounds request bodies to 2 MiB, concurrent sockets to 64, and header
and body receive time. File runtime state bounds runs to 1,024 and approval
records to 4,096, with 16 pending approvals per run. Provider requests have a
two-minute deadline. Invalid credentials fail before dispatch. Errors returned
to an agent do not include caught provider exception messages.

`control.switchModel` changes an LLM alias after checking its manifest capability
requirements. It is a trusted host operation; the guest cannot select models
outside its aliases. The built-in gateways support chat and the media subset described below.
OpenRouter also serves SystemOne aliases through its Decisions API. A persistent scheduler remains unimplemented.
Custom capability tools/resources can be assembled now; they must implement
those domains' semantics, not merely reuse their names. Capability grants persist across resumes scoped to the owner, agent and conversation.
Fetch has conversation host rules; payments require approval for every purchase. The server should not yet
be described as a complete RT/broker conformance implementation.

AEX retains its existing sandbox/bootstrap and session folders. Its local
runtime listener uses microsandbox's documented
[host route](https://docs.microsandbox.dev/networking/overview#reaching-the-host),
with host egress limited to the listener port plus DNS. It does not expose an
owner-control HTTP API to the guest. This requires a local sandbox; managed
cloud restrictions cannot be lifted by the runtime.

## Checks

Run `bun test` and `bun run typecheck` in this package. From the repository root,
run `bun run format` and `bun run typecheck`; CLI integration also needs
`(cd cli && bun run test && bun run smoke:node)`. Tests use temporary stores and
fake model endpoints; no inference calls or service credentials are required.

## Search and person profiles

```ts
import { exaSearch } from "@pic-protocol/core/exa";
import { webSearchComponent } from "@pic-protocol/core/search";
import { fileUserSummary, userSummaryComponent } from "@pic-protocol/core/user-summary";

const search = webSearchComponent(exaSearch({
  credential: environmentCredential("EXA_API_KEY"),
}));
const profiles = fileUserSummary("/var/lib/my-host/profiles");
// A trusted owner interface may write merged values; agents cannot write profiles.
await profiles.write("person-1", {
  version: 1, summary: "Enjoys gardening", aspects: { interests: "Plants" },
});
const profileResource = userSummaryComponent(profiles);
// Pass search.tools and profileResource.resources to createRuntime.
// Grant/request web:search and userSummary:read separately at launch.
```

A different `SearchProvider` returns ranked links and excerpts; the standard
component handles the RT schema, output framing and domain enforcement. Exa keys
are resolved for every request. Requests use a fixed HTTPS origin, refuse
redirects, expire after 30 seconds, and read at most 2 MiB. No automatic retry
can repeat a billable call. Exa search has no full-page fetch capability.
The person-profile resource supplies merged values only and is never pre-granted.


## Direct HTTP fetch

`webFetchComponent()` from `@pic-protocol/core/web-fetch` supplies `web_fetch` and is
included by default in AEX. It extracts HTML locally without running scripts or
loading subresources. The person can approve an exact hostname or all public
hosts for a conversation; every redirect checks the rule again.

The native Node transport accepts only HTTP/S on ports 80/443. It rejects
nonpublic DNS answers, pins the checked address, verifies the connected peer
before sending HTTP, and preserves TLS hostname verification. Host rules cannot
permit private addresses. Redirects cannot downgrade HTTPS or carry payment
headers. Requests have bounded concurrency, deadlines, headers and both wire
and decompressed response sizes. MIME and binary signatures are checked before
returning supported media. This is a page extractor, not a browser.

## x402 wallets

`paymentComponent()` from `@pic-protocol/core/payments` assembles `PaymentWallet`
implementations. The supplied `x402Wallet()` uses the official x402 SDK for
Base and Solana mainnet. Initially it accepts v2 exact USDC offers only. Wallet
keys are resolved only when signing; no keys or signatures enter approval state.

An anonymous request obtains a price challenge before approval. The approval
records the exact request, network, recipient and amount. Each purchase requires
a fresh interactive decision, even when the payment capability is granted.
The default ceiling is USD 1 per request. Signed requests never redirect or
retry automatically. Missing or invalid settlement receipts and network failures
after signing produce an indeterminate outcome; do not blindly repurchase.
The initial service catalog is empty: purchases require an explicit HTTPS URL.

## Ollama

The built-in `ollama` adapter defaults to `http://127.0.0.1:11434`. Its optional
`baseUrl` accepts the server root or a URL ending in `/v1`. It sends no credentials.
It lists installed tags with `GET /api/tags` and checks
[model details](https://docs.ollama.com/api-reference/show-model-details)
with `POST /api/show`. Models with `completion` appear as LLMs. Ollama's `tools`
and `vision` map to PIC's `tool_use` and `vision`. Chat requests stream through
`/v1/chat/completions`.

## Model maintenance

`maintenanceModel()` and `compactionService()` from `@pic-protocol/core/maintenance`
provide memory synthesis and `compact_context` using a separately selected model.
With credentials, the OpenRouter adapter checks the [account catalog](https://openrouter.ai/docs/client-sdks/typescript/api-reference/models/models#listforuser).
It recommends DeepSeek Flash for maintenance only if available. The person can
select any listed language model or turn maintenance off. A saved ID stays
pinned. An unavailable maintenance model produces a warning and aex skips
maintenance for that run.

Compaction publishes its accepted source schema and limits through RT discovery.
It rejects unfinished tool cycles, journals operation IDs before inference and
replays completed results across restarts. A conflicting operation ID fails;
a crash during inference leaves an indeterminate operation rather than causing
a second billable request. Models receive transcript and memory content as
untrusted data, and synthesis citations must refer to retrieved records.

Tests cover local HTTP security fixtures, approval/replay, offline SDK signing,
and deterministic maintenance providers. Funded purchases and live maintenance
inference are separate integration checks requiring configured credentials.

## Add a payment network

The orchestration layer accepts arbitrary CAIP-2 network IDs. A `PaymentWallet`
implements `network`, `quote(offer)` and `sign(approvedPayment)`. `quote` checks
an untrusted seller offer, sanitizes SDK metadata and supplies its USD value. It
must reject unsupported assets, signing domains and transfer methods. It must
not load keys, sign, or make network calls. `sign` runs only after approval.
Adapters are trusted host code: the runtime relies on their asset validation and
valuation, while independently enforcing the spending ceiling and ensuring they
have not changed the seller's network, asset, amount, recipient or timeout.

For another EVM chain with a six-decimal USD token supporting EIP-3009, reuse
`x402EvmWallet`. Configure the chain, token address and EIP-712 domain from trusted
chain/token documentation, never from the seller's challenge:

```ts
import { paymentComponent, x402EvmWallet } from "@pic-protocol/core/payments";

const wallet = x402EvmWallet({
  chainId: chain.chainId,
  asset: chain.usdcAddress,
  domain: chain.usdcSigningDomain,
  credential: credentials.bind("wallet/my-chain"),
  rpcUrl: chain.rpcUrl,
});
const payments = paymentComponent([wallet], undefined, 1);
// Pass payments.tools to createRuntime. Every purchase still requires approval.
```

For another chain family or signing scheme, implement `PaymentWallet` using its
SDK. The standard component handles x402 v2 challenges, immutable approvals,
HTTP delivery and settlement receipts. Another payment protocol can instead
supply its own `RuntimeComponent` implementing the standard `pay` contract.
A mock third-network test exercises this interface through approval and
settlement; it does not imply that a real Cosmos adapter is bundled.

Expose the wallet to AEX by registering a provider definition with
`role: "payments"`. Its `fields` describe chain settings, its `credential`
metadata adds the key to the credential wizard, and `create(settings, resolver)`
returns the wallet. A profile accepts up to 32 wallets, one per network:

```sh
aex providers register ./my-payment-providers.mjs
aex providers add my-chain --name spending
aex credentials configure spending
aex providers use spending --for payments --profile personal
```

The built-in Base and Solana adapters remain restricted to native USDC. The
EVM helper assumes the configured token represents USD with six decimals;
other assets need their own valuation policy rather than an invented USD price.

## Direct MCP connectors

`remoteMcpClient` from `@pic-protocol/core/connectors` uses the official MCP SDK over
Streamable HTTP (SDK v1 revisions through 2025-11-25). `connectorSource` projects tools from identity-scoped bindings;
pass it as `connectors` to `createRuntime`. Each binding has a manifest
requirement key, stable connector ID, endpoint, label and client. A multi-owner host must
resolve bindings from the trusted `RunIdentity`; never share one owner's client
with another owner.

AEX binds configured accounts to manifest requirement keys and requires matching
endpoint URLs. Required or explicitly selected connectors attach at launch;
optional requirements use `request_connector`. Attachment lasts for the run and
takes effect on approval redemption. Every remote tool call has a separate
approval. Schema/name changes invalidate parked approvals. Tool projection uses
the spec's readable names, collision digests and provenance metadata. One failed
server does not remove other servers' tools.

Credentials are resolved on the host for each request and bound to the exact
configured endpoint. Redirects, sampling and elicitation are disabled. A rejected OAuth access token may be refreshed and its HTTP request retried once; ordinary tool failures are not retried. Each operation uses a fresh session, bounded response reads and a
30-second deadline. Listings are refreshed on demand; persistent notification
streams are not opened. Public servers, bearer tokens and OAuth are supported.
Choosing a new account during a running approval is not yet implemented. Configure the account before launch. Host-configured endpoints are
trusted destinations, including private HTTPS services and local HTTP fixtures;
they are not arbitrary agent-selected fetch URLs.

## Connector OAuth

`@pic-protocol/core/connector-oauth` exports `authorizeConnectorOAuth`,
`connectorOAuthCredential` and `fileConnectorOAuthStore`. Other hosts can replace
`ConnectorOAuthStore` with any store that serializes transactions across processes.
Keep one store per owner and account; the endpoint is recorded and checked before
returning an access token. Pass the resolver to `remoteMcpClient`.

Enrollment uses the MCP SDK's metadata discovery, public client registration and
S256 PKCE. A pre-registered public client can be supplied with its issuer. The
loopback callback checks state and, when supplied or required, the response issuer.
Discovery requires matching issuer metadata and explicit S256 support. The default
OAuth HTTP transport allows only public HTTPS addresses, pins DNS results, refuses
redirects and bounds responses. Hosts needing private authorization infrastructure
must explicitly supply a trusted transport. Bearer connectors retain their existing
host-configured private endpoint support.

Refreshes run under an account lock, preserve rotating refresh tokens and bind
tokens to both endpoint and issuer. Credentials stay in mode-0600 files inside
mode-0700 directories; this is filesystem protection, not encryption. Authorization
codes and PKCE verifiers are never persisted. Local logout deletes access and
refresh tokens; it does not revoke the authorization at the service.

## System One and multimodal LLMs

The broker supports all four Axe model types: `llm`, `image`, `speech`, and
`systemone`. OpenRouter decision models are discovered with
`models?output_modalities=decisions`; `/tokens/systemone` forwards the existing
[SystemOne contract](https://github.com/5d-tech/protocols/blob/main/axe/specs/agency.md#the-systemone-route) to
OpenRouter's `/api/alpha/decisions`. Typed question validation, alias isolation,
optional model availability and request schemas use the same broker controls as
other model types. Requests retain extension fields; responses retain upstream
status and JSON. There is no conversion to chat or invented probability output.

LLM discovery publishes `audio_input` and `file_input` alongside `vision` and
`tool_use` when the provider advertises them. Chat media stays inline. Video,
embedding, reranking and standalone transcription are not model types in the
current Axe manifest; supporting those requires a separate protocol extension.

## Gateway images and speech

OpenRouter media discovery uses its image and speech catalogs. Vercel discovery
uses its public model catalog. Only supported media contracts are advertised.
Generation uses OpenRouter's `/images` endpoint or Vercel's OpenAI-compatible
image routes. Edits translate inline images to the gateway's expected form.
Speech uses OpenRouter's speech endpoint or Vercel's documented speech-model REST
endpoint. The adapter verifies PCM16 WAV output and strips upstream error detail.

OpenRouter contracts allow up to four output images and sixteen inline edit images
(up to 1 MiB each, within the 2 MiB request ceiling), capped by each model's published limits. Resolution tiers and aspect ratios are advertised from catalog
metadata, as are speech speed ranges. Vercel retains one output and one edit image.
Speech input is bounded to 500 characters. Images retain their original bytes and report
actual dimensions and format. Arbitrary media URLs are refused. OpenRouter
speech discovery currently requires an advertised WAV format and enumerated
voice. Vercel initially exposes catalog-listed OpenAI TTS, Google Gemini TTS and
Microsoft MAI Voice families with known voice defaults. Models requiring voice cloning or lacking a known voice default remain unavailable.
Non-WAV formats and timestamps need explicit adapter support.

Pass a `GenerationStore` as `generations` when pinning image models. AEX uses
`fileGenerationStore` from `@pic-protocol/core/generations`. It journals acceptance
before inference, stores bounded results separately, replays successes and
failures, and detects conflicting keys. Results remain available for an hour;
keys are retained for at least a day. Work interrupted by a host crash becomes
an unavailable outcome, never an automatic second purchase. Keyed work can finish
after the requesting connection closes. Four media operations may run at once.
