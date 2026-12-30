// Local Personal Intelligence and Context (PIC) for aex; providers and keys remain on the host.
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  type AgentManifest,
  type AgentMcpRequirements,
  type ModelAliases,
  PIC_VERSION,
} from "@axe-protocol/core";
import {
  composePic,
  createRuntime,
  fileRuntimeStore,
  launchPic,
  type MemoryBackend,
  type ModelDescriptor,
  type ModelPin,
  type ModelProvider,
  type PicSession,
  type RuntimeResource,
  type RuntimeTool,
  serveLoopback,
  serveRuntime,
  type UpstreamPic,
} from "@pic-protocol/core";
import { profileProviders } from "@pic-protocol/core/configuration";
import { connectorOAuthCredential } from "@pic-protocol/core/connector-oauth";
import {
  type ConnectorBinding,
  connectorSource,
  connectorUrl,
  remoteMcpClient,
} from "@pic-protocol/core/connectors";
import { environmentCredential } from "@pic-protocol/core/credentials";
import { fileGenerationStore } from "@pic-protocol/core/generations";
import {
  compactionService,
  maintenanceModel,
} from "@pic-protocol/core/maintenance";
import {
  type PaymentWallet,
  paymentComponent,
} from "@pic-protocol/core/payments";
import { webFetchComponent } from "@pic-protocol/core/web-fetch";
import type { ApprovalSurface, ApprovalView } from "./approvalPoller";
import { connectorOAuthStore } from "./connectorOAuth";
import { parseMcpFlag } from "./permissionPrompt";
import {
  loadRuntimeProviders,
  modelAccount,
  runtimeConfigStore,
  runtimeCredentials,
  runtimeProviders,
} from "./runtimeConfig";
import type { LocalRuntimeSession } from "./runtimeSession";
import { aexHomeDir } from "./sessionFolders";
import { terminalSafeMetadata } from "./terminalText";

/** Creates a profile's runtime, pins aliases, and starts its data-plane listener. */
export async function startLocalRuntime(
  options: {
    profile: string;
    upstream?: {
      provides: UpstreamPic["provides"];
      session: LocalRuntimeSession;
      platformUrl: string;
    };

    agentId: string;
    conversationId: string;
    internet: boolean;
    interactive?: boolean;
    grants?: string;
    mcp?: string;
    model?: string;
    modelAliases?: { [alias: string]: string };
    home?: string;
  } & (
    | { manifest: AgentManifest; port?: never }
    | { port: number; manifest?: never }
  ),
) {
  const standalone = options.port !== undefined;
  await loadRuntimeProviders();
  const configuration = await (await runtimeConfigStore()).read();
  const profile = configuration.profiles.find(
    (entry) => entry.name === options.profile,
  );
  if (!profile) throw new Error(`PIC profile not found: ${options.profile}`);
  if (profile.agency !== options.upstream?.provides)
    throw new Error(
      "PIC providers changed during launch. Start the run again.",
    );
  const credentials = await runtimeCredentials();
  const models = new Map<string, ModelProvider>();
  const catalogs = new Map<string, ModelDescriptor[]>();
  const context = { signal: AbortSignal.timeout(30_000), requestId: "launch" };
  const { upstream } = options;
  const localContext = upstream?.provides !== "context";
  const slots: ModelAliases =
    upstream?.provides === "models"
      ? {}
      : (options.manifest?.runtime?.model ?? {
          default: {
            type: "llm" as const,
            capabilities: [],
            recommended: [],
            optional: false,
          },
        });
  // An unused alias or unrelated catalog outage should not prevent launch.
  const needs = new Map<string, Set<ModelDescriptor["type"]>>();
  for (const [alias, slot] of Object.entries(slots)) {
    const name = profile.aliases[alias]?.provider ?? profile.models;
    if (!name)
      throw new Error(
        `No local model provider for ${alias}. Configure one with aex pic edit ${profile.name}.`,
      );
    const requested = needs.get(name) ?? new Set<ModelDescriptor["type"]>();
    requested.add(slot.type);
    needs.set(name, requested);
  }
  if (standalone && upstream?.provides !== "models") {
    for (const binding of Object.values(profile.aliases)) {
      needs.set(
        binding.provider,
        new Set(["llm", "image", "speech", "systemone"]),
      );
    }
  }
  const requiredProviders = new Set(needs.keys());
  if (!standalone && localContext && profile.maintenance) {
    const name = profile.maintenance.provider;
    const requested = needs.get(name) ?? new Set<ModelDescriptor["type"]>();
    requested.add("llm");
    needs.set(name, requested);
  }
  for (const [name, requested] of needs) {
    const instance = configuration.providers.find(
      (entry) => entry.name === name,
    );
    if (!instance) throw new Error("Profile model provider is missing");
    try {
      const component = await modelAccount(instance);
      catalogs.set(name, await component.catalog(context, requested));
      models.set(name, component);
    } catch (error) {
      if (requiredProviders.has(name)) throw error;
      // An independent maintenance account is optional. Report once below.
    }
  }
  if (standalone && upstream?.provides !== "models") {
    for (const [alias, binding] of Object.entries(profile.aliases)) {
      if (alias === "default") continue;
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(alias))
        throw new Error("Invalid PIC alias");
      const matches = catalogs
        .get(binding.provider)
        ?.filter((entry) => entry.id === binding.model);
      const type = matches?.[0]?.type;
      if (!type || matches?.length !== 1)
        throw new Error("Missing or ambiguous model for alias " + alias);
      slots[alias] =
        type === "speech"
          ? { type, capabilities: [], optional: false, languages: [] }
          : { type, capabilities: [], optional: false };
    }
  }
  const tools: RuntimeTool[] = [];
  const resources: RuntimeResource[] = [];
  let memory: MemoryBackend | undefined;
  if (localContext && !standalone) {
    const memoryInstance = configuration.providers.find(
      (entry) => entry.name === profile.memory,
    );
    if (!memoryInstance) throw new Error("Profile memory provider is missing");
    const backend = runtimeProviders
      .get(memoryInstance.adapter)
      .create(
        memoryInstance.settings,
        memoryInstance.credential?.kind === "store"
          ? credentials.bind(memoryInstance.credential.reference)
          : memoryInstance.credential?.kind === "environment"
            ? environmentCredential(memoryInstance.credential.name)
            : undefined,
      );
    if (!("capture" in backend))
      throw new Error("Profile memory provider does not implement memory");
    memory = backend;
    for (const name of profile.components ?? []) {
      const instance = configuration.providers.find(
        (entry) => entry.name === name,
      );
      if (!instance) throw new Error("Profile capability provider is missing");
      const reference = instance.credential;
      const resolver =
        reference?.kind === "store"
          ? credentials.bind(reference.reference)
          : reference?.kind === "environment"
            ? environmentCredential(reference.name)
            : undefined;
      const component = runtimeProviders
        .get(instance.adapter)
        .create(instance.settings, resolver);
      if (
        "catalog" in component ||
        "capture" in component ||
        "network" in component ||
        "list" in component
      )
        throw new Error("Profile capability provider has the wrong role");
      tools.push(...(component.tools ?? []));
      resources.push(...(component.resources ?? []));
    }
    if (!tools.some((tool) => tool.name === "web_fetch"))
      tools.push(...(webFetchComponent().tools ?? []));
    const wallets: PaymentWallet[] = [];
    for (const name of profile.wallets ?? []) {
      const instance = configuration.providers.find(
        (entry) => entry.name === name,
      );
      if (!instance) throw new Error("Payment wallet is missing");
      const reference = instance.credential;
      const resolver =
        reference?.kind === "store"
          ? credentials.bind(reference.reference)
          : reference?.kind === "environment"
            ? environmentCredential(reference.name)
            : undefined;
      const wallet = runtimeProviders
        .get(instance.adapter)
        .create(instance.settings, resolver);
      if (!("network" in wallet))
        throw new Error("Configured provider is not a payment wallet");
      wallets.push(wallet);
    }
    if (wallets.length)
      tools.push(
        ...(paymentComponent(wallets, undefined, profile.maxPaymentUsd ?? 1)
          .tools ?? []),
      );
  }
  // The chat can move between PIC profiles. Saved grants, fetch hosts and
  // compaction jobs belong to the account bindings that received them.
  const bound = profileProviders(profile);
  const bindings = configuration.providers
    .filter((entry) => bound.has(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const scope = createHash("sha256")
    .update(
      JSON.stringify([
        profile.name,
        profile.models,
        profile.memory,
        profile.connectors,
        bindings,
        ...(upstream ? [upstream.platformUrl, upstream.provides] : []),
      ]),
    )
    .digest("hex");
  const runtimeStore = fileRuntimeStore(
    join(options.home ?? aexHomeDir(), "runtime", scope),
  );
  let maintenanceProvider =
    !standalone && localContext && profile.maintenance
      ? models.get(profile.maintenance.provider)
      : undefined;
  if (
    !standalone &&
    localContext &&
    profile.maintenance &&
    !catalogs
      .get(profile.maintenance.provider)
      ?.some(
        (model) =>
          model.id === profile.maintenance?.model && model.type === "llm",
      )
  ) {
    maintenanceProvider = undefined;
    console.warn(
      terminalSafeMetadata(
        `Maintenance model ${profile.maintenance.model} on ${profile.maintenance.provider} unavailable. Skipping synthesis and compaction for this run. Use aex pic edit ${profile.name} to change it.`,
      ),
    );
  }
  const maintenance =
    maintenanceProvider && profile.maintenance
      ? maintenanceModel(maintenanceProvider, profile.maintenance.model)
      : undefined;
  const compaction =
    maintenance && profile.maintenance
      ? compactionService(
          runtimeStore,
          maintenance,
          `${profile.maintenance.provider}/${profile.maintenance.model}`,
        )
      : undefined;
  if (compaction) tools.push(compaction.tool);
  const aliases: { [alias: string]: ModelPin } = {};
  for (const [alias, slot] of Object.entries(slots)) {
    const binding = profile.aliases[alias];
    const provider = binding?.provider ?? profile.models;
    if (!provider) throw new Error(`No local model provider for ${alias}`);
    const catalog = catalogs.get(provider) ?? [];
    const explicit =
      options.modelAliases?.[alias] ??
      (alias === "default" ? options.model : undefined) ??
      binding?.model ??
      (alias === "default" ? profile.model : undefined);
    const candidates = explicit ? [explicit] : (slot.recommended ?? []);
    const model = candidates
      .map((id) =>
        catalog.find((entry) => entry.id === id && entry.type === slot.type),
      )
      .find(
        (entry) =>
          entry &&
          entry.type === slot.type &&
          (!("languages" in slot) ||
            slot.languages.every((language) =>
              entry.languages?.some(
                (supported) =>
                  supported.toLowerCase() === language.toLowerCase() ||
                  supported
                    .toLowerCase()
                    .startsWith(`${language.toLowerCase()}-`),
              ),
            )) &&
          slot.capabilities.every((capability) =>
            entry.capabilities.includes(capability),
          ),
      );
    if (!model && !slot.optional)
      throw new Error(
        `No model satisfies required alias ${alias} on ${provider}; check the profile and provider catalog`,
      );
    aliases[alias] = {
      provider,
      model,
      type: slot.type,
      requiredCapabilities: slot.capabilities,
    };
  }
  for (const alias of Object.keys(
    upstream?.provides === "models" ? {} : (options.modelAliases ?? {}),
  ))
    if (!Object.hasOwn(slots, alias))
      throw new Error(`Unknown model alias: ${alias}`);
  const connectorBindings: ConnectorBinding[] = [];
  const requiredConnectors: string[] = [];
  const requirements: AgentMcpRequirements =
    options.manifest?.runtime?.mcp ?? {};
  if (standalone && localContext) {
    for (const [key, name] of Object.entries(profile.connectors ?? {})) {
      const url = configuration.providers.find((entry) => entry.name === name)
        ?.settings.url;
      if (!url || key === "__proto__")
        throw new Error("Invalid connector binding");
      requirements[key] = { type: "http", url, required: true, auth: "oauth" };
    }
  }
  const selectedConnectors = localContext ? parseMcpFlag(options.mcp) : [];
  if (selectedConnectors.some((key) => !Object.hasOwn(requirements, key)))
    throw new Error("Unknown manifest MCP requirement");
  for (const [key, requirement] of Object.entries(
    localContext ? requirements : {},
  )) {
    if (requirement.type !== "http")
      throw new Error("Local connectors require remote HTTP MCP servers");
    const instanceName = profile.connectors?.[key];
    const instance = configuration.providers.find(
      (entry) => entry.name === instanceName,
    );
    if (!instance) {
      if (requirement.required || selectedConnectors.includes(key))
        throw new Error(
          `Configure a connector for required MCP requirement ${key}`,
        );
      // Optional requirements stay discoverable independently of account setup.
      connectorBindings.push({
        key,
        id: key,
        label: key,
        endpoint: connectorUrl(requirement.url),
      });
      continue;
    }
    if (
      connectorUrl(instance.settings.url ?? "") !==
      connectorUrl(requirement.url)
    )
      throw new Error(
        `Configured connector does not match manifest URL for ${key}`,
      );
    const reference = instance.credential;
    const resolver =
      reference?.kind === "oauth"
        ? connectorOAuthCredential({
            endpoint: instance.settings.url ?? "",
            store: await connectorOAuthStore(reference.reference),
          })
        : reference?.kind === "store"
          ? credentials.bind(reference.reference)
          : reference?.kind === "environment"
            ? environmentCredential(reference.name)
            : undefined;
    const client =
      reference?.kind === "oauth"
        ? remoteMcpClient({
            url: instance.settings.url ?? "",
            credential: resolver,
          })
        : runtimeProviders
            .get(instance.adapter)
            .create(instance.settings, resolver);
    if (!("call" in client))
      throw new Error("Configured provider is not an MCP connector");
    connectorBindings.push({
      key,
      id: instance.name,
      label: instance.name,
      endpoint: connectorUrl(requirement.url),
      client,
    });
    if (requirement.required || selectedConnectors.includes(key))
      requiredConnectors.push(`connectorRequirement:${key}`);
  }
  const connectors = connectorSource((identity) =>
    identity.ownerId === "local" &&
    identity.agentId === options.agentId &&
    identity.conversationId === options.conversationId
      ? connectorBindings
      : [],
  );
  const grants =
    !localContext || options.grants === "none"
      ? []
      : (options.grants ?? "owned")
          .split(",")
          .map((grant) => grant.trim())
          .map((grant) =>
            grant === "owned" || grant === "shared" ? `memory:${grant}` : grant,
          );
  if (
    grants.some(
      (grant) =>
        ![
          "memory:owned",
          "memory:shared",
          ...connectorBindings.map(
            (entry) => `connectorRequirement:${entry.key}`,
          ),
          ...tools.map((tool) => tool.grant).filter((grant) => grant !== null),
          ...resources.map((resource) => resource.grant),
        ].includes(grant),
    )
  )
    throw new Error("A requested grant has no component in this PIC profile");
  grants.push(...requiredConnectors.filter((grant) => !grants.includes(grant)));
  const runtime = createRuntime({
    connectors,
    generations: fileGenerationStore(
      join(options.home ?? aexHomeDir(), "generations"),
    ),
    runtimeVersion: PIC_VERSION,
    store: runtimeStore,
    synthesizer: maintenance?.synthesizer,
    compaction: compaction?.config,
    models,
    memory,
    tools,
    resources,
  });
  const run = await launchPic(runtime, {
    ownerId: "local",
    agentId: options.agentId,
    conversationId: options.conversationId,
    grants,
    inheritGrants: !upstream && options.grants === undefined,
    requestable:
      !standalone && localContext && options.interactive
        ? [
            ...new Set([
              "memory:owned",
              ...connectorBindings.map(
                (entry) => `connectorRequirement:${entry.key}`,
              ),
              ...tools
                .map((tool) => tool.grant)
                .filter((grant) => grant !== null),
              ...resources.map((resource) => resource.grant),
            ]),
          ].filter((grant) => !grants.includes(grant))
        : [],
    interactive: options.interactive ?? false,
    aliases,
    internet: options.internet,
    ttlMs: 86_400_000,
  });
  if (upstream) {
    try {
      run.endpoint = composePic(run.endpoint, run.token, {
        provides: upstream.provides,
        modelsUrl: upstream.session.tokensUrl,
        runtimeUrl: upstream.session.runtimeUrl,
        get token() {
          return upstream.session.runtimeToken;
        },
      });
    } catch (error) {
      await run.dispose();
      throw error;
    }
    if (upstream.provides === "models")
      run.models = upstream.session.resolvedModels;
  }
  run.connectors = connectorBindings
    .filter(
      (entry) =>
        entry.client &&
        run.grants.includes(`connectorRequirement:${entry.key}`),
    )
    .map((entry) => ({ id: entry.id, name: entry.label }));
  return servePicSession(
    run,
    options.conversationId,
    connectorBindings,
    upstream?.provides === "context" ? upstream.session : undefined,
    options.port,
  );
}

/** Serve the same public session contract for configured and independently written providers. */
export async function servePicSession(
  run: PicSession,
  conversationId: string,
  connectorBindings: ConnectorBinding[] = [],
  context?: LocalRuntimeSession,
  port?: number,
) {
  let listener: Awaited<ReturnType<typeof serveRuntime>>;
  try {
    listener =
      port !== undefined
        ? await serveLoopback(run, port)
        : await serveRuntime(run.endpoint, { host: "127.0.0.1", port: 0 });
  } catch (error) {
    await run.dispose();
    throw error;
  }
  const origin =
    port === undefined
      ? `http://host.microsandbox.internal:${listener.port}`
      : `http://127.0.0.1:${listener.port}/pic`;
  const session: LocalRuntimeSession = {
    chatSessionId: conversationId,
    runtimeToken: run.token,
    expiresAt: run.expiresAt,
    tokensUrl: `${origin}/tokens`,
    runtimeUrl: port === undefined ? `${origin}/rt` : origin,
    grantedMemory: run.grants.includes("memory:shared")
      ? ["shared"]
      : run.grants.includes("memory:owned")
        ? ["owned"]
        : [],
    grantedWeb: [
      ...(run.grants.includes("web:search") ? ["search" as const] : []),
      ...(run.grants.includes("web:fetch") ? ["fetch" as const] : []),
    ],
    grantedUserSummary: run.grants.includes("userSummary:read") ? ["read"] : [],
    grantedPay: run.grants.includes("pay:spend") ? ["spend"] : [],
    connectors: run.connectors ?? [],
    model: run.models.find((pin) => pin.alias === "default")?.model,
    resolvedModels: run.models,
    localFilesOnly: true,
  };
  if (context) {
    const {
      grantedMemory,
      grantedWeb,
      grantedPay,
      grantedUserSummary,
      connectors,
    } = context;
    Object.assign(session, {
      grantedMemory,
      grantedWeb,
      grantedPay,
      grantedUserSummary,
      connectors,
    });
  }
  return {
    session,
    /** Feeds the same terminal/TUI approval surface used for platform runs. */
    approvals(surface: ApprovalSurface): () => void {
      const approvals = run.approvals;
      if (!approvals) return () => surface.stop?.();
      let stopped = false;
      let busy = false;
      const poll = async () => {
        if (stopped || busy) return;
        busy = true;
        try {
          const pending = await approvals.pending();
          if (stopped) return;
          surface.update(
            pending.map((approval): ApprovalView => {
              const view: ApprovalView = {
                id: approval.id,
                kind: "grant",
                grant: {
                  capability: terminalSafeMetadata(approval.grant),
                  allowedDurations: ["session"],
                },
                connectorName: "Local PIC",
                connectorHost: "this computer",
                toolName: terminalSafeMetadata(approval.name),
                argsSummary: terminalSafeMetadata(
                  JSON.stringify(approval.arguments),
                ),
              };
              if (approval.grant.startsWith("connectorRequirement:")) {
                const binding = connectorBindings.find(
                  (entry) =>
                    `connectorRequirement:${entry.key}` === approval.grant,
                );
                view.connectorName = binding?.label ?? "Remote MCP server";
                if (binding)
                  view.connectorHost = new URL(binding.endpoint).host;
                if (approval.grantOnRedemption && binding && view.grant) {
                  view.grant.connectorRequest = {
                    key: binding.key,
                    url: binding.endpoint,
                    candidates: [
                      { connectorId: binding.id, name: binding.label },
                    ],
                  };
                } else {
                  view.kind = "connector";
                  view.grant = undefined;
                  view.destructive = true;
                }
              }
              if (approval.fetchHost) {
                view.kind = "fetch";
                view.fetch = { host: approval.fetchHost };
              }
              if (approval.facts) {
                view.kind = "pay";
                view.grant = undefined;
                view.destructive = true;
                view.payment = {
                  amountUsd: String(approval.facts.amountUsd),
                  origin: terminalSafeMetadata(
                    `${String(approval.facts.origin)} → ${String(approval.facts.payTo)} (${String(approval.facts.network)})`,
                  ),
                };
              }
              return view;
            }),
            async (id, resolution) => {
              try {
                await approvals.resolve(id, resolution.decision === "approve", {
                  fetchScope: resolution.alwaysAllow ? "all" : "host",
                });
                return "resolved";
              } catch (error) {
                if (
                  error instanceof Error &&
                  error.message === "Approval unavailable"
                )
                  return "already-resolved";
                throw error;
              }
            },
          );
        } finally {
          busy = false;
        }
      };
      const timer = setInterval(() => {
        void poll().catch(() => {});
      }, 2500);
      timer.unref();
      return () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        surface.stop?.();
      };
    },
    port: listener.port,
    async dispose() {
      try {
        await listener.close();
      } finally {
        await run.dispose();
      }
    },
  };
}
