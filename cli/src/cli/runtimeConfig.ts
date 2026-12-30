// Runtime provider/profile administration and interactive setup, separate from Agency login.

import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { ModelProvider } from "@pic-protocol/core";
import {
  ConfigurationName,
  CustomProfile,
  ProviderInstance,
  profileProviders,
  type RuntimeConfiguration,
  RuntimeProfile,
} from "@pic-protocol/core/configuration";
import { connectorUrl } from "@pic-protocol/core/connectors";
import {
  credentialFromFile,
  environmentCredential,
  fileCredentialStore,
} from "@pic-protocol/core/credentials";
import {
  BUILTIN_PROVIDERS,
  type ProviderDefinition,
  type ProviderRegistry,
  providerRegistry,
  providerUrl,
} from "@pic-protocol/core/providers";
import { type Command, Option } from "commander";
import { z } from "zod";
import {
  AGENCY_PIC,
  getConfigValue,
  resolvePlatformUrl,
  runtimeConfigStore,
  setConfigValue,
  unsetConfigValue,
} from "./config";
import { aexConfigDir, prepareConfigDir } from "./configHome";
import { connectorOAuthStore, loginConnectorOAuth } from "./connectorOAuth";
import { choose, modelPicker } from "./modelPicker";
import { defaultPromptIO, type PromptIO } from "./permissionPrompt";
import { aexHomeDir } from "./sessionFolders";
import { terminalSafeMetadata } from "./terminalText";

export { runtimeConfigStore };

export interface RuntimeSetupIO extends PromptIO {
  secret(question: string): Promise<string>;
}
export const runtimeProviders = providerRegistry(BUILTIN_PROVIDERS);
const loadedExtensions = new Set<string>();
const Extension = z.object({
  register: z.custom<(registry: ProviderRegistry) => void>(
    (value) => value instanceof Function,
  ),
});
/** Loads only owner-registered code; agent manifests cannot supply these paths. */
export async function loadRuntimeProviders(): Promise<void> {
  const config = await (await runtimeConfigStore()).read();
  for (const path of config.extensions ?? []) {
    if (loadedExtensions.has(path)) continue;
    const extension = Extension.parse(await import(pathToFileURL(path).href));
    await extension.register(runtimeProviders);
    loadedExtensions.add(path);
  }
}
/** A local profile must never shadow the platform sign-in path. */
function checkLocalProfileName(name: string) {
  ConfigurationName.parse(name);
  if (name === AGENCY_PIC)
    throw new Error(
      "The PIC profile name 'agency' is reserved for Agency. Choose a different name.",
    );
}
/** Opens the explicitly selected private-file credential backend. */
export async function runtimeCredentials() {
  await prepareConfigDir();
  return fileCredentialStore({
    directory: join(aexConfigDir(), "provider-credentials"),
  });
}
/** Prompts without echo; secrets never pass through the normal readline interface. */
export function runtimeSetupIO(
  io: PromptIO = defaultPromptIO(),
): RuntimeSetupIO {
  return {
    ...io,
    async secret(question) {
      if (!io.isTTY)
        throw new Error(
          "Credential prompts require a terminal; use --env or --secret-file with --store files",
        );
      io.close();
      process.stdout.write(question);
      const muted = new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
      const reader = createInterface({
        input: process.stdin,
        output: muted,
        terminal: true,
        historySize: 0,
      });
      const abort = new AbortController();
      reader.once("SIGINT", () => abort.abort());
      try {
        return await reader.question("", { signal: abort.signal });
      } finally {
        reader.close();
        muted.end();
        process.stdout.write("\n");
      }
    },
  };
}
/** Use the same provider factory for setup and launch. */
export async function modelAccount(
  instance: ProviderInstance,
  secret?: string,
): Promise<ModelProvider> {
  const reference = instance.credential;
  const resolver = secret
    ? {
        async resolve() {
          return secret;
        },
      }
    : reference?.kind === "store"
      ? (await runtimeCredentials()).bind(reference.reference)
      : reference?.kind === "environment"
        ? environmentCredential(reference.name)
        : undefined;
  const component = runtimeProviders
    .get(instance.adapter)
    .create(instance.settings, resolver);
  if (!("catalog" in component))
    throw new Error("Profile model provider does not implement models");
  return component;
}

/** Checks settings using provider metadata; unknown settings never enter factories. */
export function validateProviderSettings(
  definition: ProviderDefinition,
  settings: { [key: string]: string },
) {
  for (const key of Object.keys(settings))
    if (!definition.fields.some((field) => field.name === key))
      throw new Error(`Unknown provider setting: ${key}`);
  for (const field of definition.fields)
    if (field.required && !settings[field.name])
      throw new Error(`Provider setting required: ${field.name}`);
  if (settings.baseUrl) settings.baseUrl = providerUrl(settings.baseUrl);
  if (settings.url) settings.url = connectorUrl(settings.url);
  if (
    ["file-memory", "file-user-summary"].includes(definition.id) &&
    settings.directory
  )
    settings.directory = resolve(settings.directory);
  return settings;
}
/** Adds one provider, preserving other accounts and validating before committing. */
export async function addRuntimeProvider(
  adapter: string,
  name: string,
  settings: { [key: string]: string },
  io?: RuntimeSetupIO,
): Promise<ProviderInstance> {
  const definition = runtimeProviders.get(adapter);
  const store = await runtimeConfigStore();
  const config = await store.read();
  if (config.providers.some((provider) => provider.name === name))
    throw new Error(
      "Provider instance already exists; use providers configure",
    );
  const instance = await prepareInstance(definition, name, settings, io);
  config.providers.push(instance);
  await store.write(config);
  return instance;
}

/** Collect settings without committing a partially configured profile. */
async function prepareInstance(
  definition: ProviderDefinition,
  name: string,
  settings: Record<string, string>,
  io?: RuntimeSetupIO,
) {
  ConfigurationName.parse(name);
  const adapter = definition.id;
  for (const field of definition.fields) {
    if (!settings[field.name] && io?.isTTY) {
      const fallback =
        field.default ??
        (adapter === "file-memory" ? join(aexHomeDir(), "memory") : "");
      settings[field.name] =
        (
          await io.ask(`${field.label}${fallback ? ` [${fallback}]` : ""}: `)
        ).trim() || fallback;
    }
  }
  return ProviderInstance.parse({
    name,
    adapter,
    settings: validateProviderSettings(definition, settings),
  });
}
/** Stage a credential so discovery and cancellation do not alter the saved account. */
async function prepareCredential(
  provider: ProviderInstance,
  io: RuntimeSetupIO,
  options: { env?: string; secretFile?: string; store?: string } = {},
  allowAnonymous = false,
): Promise<{ secret?: string } | undefined> {
  const definition = runtimeProviders.get(provider.adapter);
  const credential = definition.credential;
  if (!credential) return {};
  if (options.env && options.secretFile)
    throw new Error("Choose either --env or --secret-file");
  if (options.secretFile && options.store !== "files")
    throw new Error("Use --secret-file with --store files");
  let storage = options.env ? "environment" : options.store;
  if (!storage && !io.isTTY)
    throw new Error("Specify --env or --secret-file with --store files");
  if (!storage)
    storage = await choose(io, "Local credential", [
      { value: "environment", label: "Reference an environment variable" },
      {
        value: "files",
        label: "Private file (protected by filesystem permissions)",
      },
      ...(allowAnonymous
        ? [{ value: "none", label: "No authentication" }]
        : []),
    ]);
  if (!storage) return;
  if (storage === "none" && allowAnonymous) return {};
  if (storage === "environment") {
    const name =
      options.env ||
      (
        await io.ask(`Environment variable [${credential.environment}]: `)
      ).trim() ||
      credential.environment;
    provider.credential = { kind: "environment", name };
    return {};
  }
  if (storage !== "files")
    throw new Error("Supported credential storage: files or environment");
  io.say(credential.help);
  const secret = options.secretFile
    ? await credentialFromFile(options.secretFile)
    : (await io.secret(`${credential.label} (blank to skip): `)).trim();
  if (!secret) return;
  if (secret.length > 16_384 || /[\r\n]/u.test(secret))
    throw new Error(
      "Credential must be a single value of at most 16384 characters",
    );
  await definition.validateCredential?.(secret);
  provider.credential = {
    kind: "store",
    reference: `provider/${provider.name}`,
  };
  return { secret };
}

/** Writes or binds one credential without printing its value. */
export async function configureRuntimeCredential(
  name: string,
  options: {
    env?: string;
    secretFile?: string;
    store?: string;
    oauth?: boolean;
    clientId?: string;
    issuer?: string;
    callbackPort?: string;
  },
  io: RuntimeSetupIO,
): Promise<void> {
  const store = await runtimeConfigStore();
  const config = await store.read();
  const provider = config.providers.find((entry) => entry.name === name);
  if (!provider) throw new Error("Provider instance not found");
  const definition = runtimeProviders.get(provider.adapter);
  if (!definition.credential) {
    io.say(`${name} needs no credentials.`);
    return;
  }
  let oauth = options.oauth;
  if (
    provider.adapter === "remote-mcp" &&
    !oauth &&
    !options.env &&
    !options.secretFile &&
    !options.store &&
    io.isTTY
  ) {
    oauth =
      (await choose(io, "Connector authentication", [
        {
          value: "oauth",
          label: "OAuth browser sign-in (tokens in private files)",
        },
        { value: "bearer", label: "Bearer token or environment variable" },
      ])) === "oauth";
  }
  if (oauth) {
    if (
      provider.adapter !== "remote-mcp" ||
      options.env ||
      options.secretFile ||
      (options.store && options.store !== "files")
    )
      throw new Error(
        "OAuth requires a remote-mcp instance and private file storage",
      );
    const port =
      options.callbackPort === undefined
        ? undefined
        : Number(options.callbackPort);
    if (
      port !== undefined &&
      (!Number.isInteger(port) || port < 1024 || port > 65535)
    )
      throw new Error("Callback port must be 1024 through 65535");
    io.say(
      "OAuth tokens are stored in private files protected by filesystem permissions.",
    );
    await loginConnectorOAuth(
      {
        account: name,
        endpoint: provider.settings.url ?? "",
        clientId: options.clientId,
        issuer: options.issuer,
        callbackPort: port,
      },
      io,
    );
    provider.authorizationId = randomUUID();
    provider.credential = { kind: "oauth", reference: name };
    await store.write(config);
    io.say(`${name}: OAuth sign-in complete.`);
    return;
  }
  const pending = await prepareCredential(provider, io, options);
  if (!pending) {
    io.say(`Skipped ${name}.`);
    return;
  }
  if (pending.secret && provider.credential?.kind === "store") {
    const reference = provider.credential.reference;
    const credentials = await runtimeCredentials();
    const current = await credentials.read(reference);
    await credentials.write(
      reference,
      pending.secret,
      current?.metadata.version ?? null,
    );
  }
  provider.authorizationId = randomUUID();
  await store.write(config);
  io.say(`${name}: credential reference saved (not verified).`);
}
/** Visits configured accounts, optionally every installed credential-capable adapter. */
export async function configureRuntimeCredentials(
  options: {
    all?: boolean;
    oauth?: boolean;
    clientId?: string;
    issuer?: string;
    callbackPort?: string;
    name?: string;
    env?: string;
    secretFile?: string;
    store?: string;
  },
  io: RuntimeSetupIO,
): Promise<void> {
  if (options.name)
    return configureRuntimeCredential(options.name, options, io);
  if (!io.isTTY)
    throw new Error(
      "Specify a provider instance and --env or --secret-file --store files",
    );
  const store = await runtimeConfigStore();
  let config = await store.read();
  for (const provider of config.providers) {
    if (!runtimeProviders.get(provider.adapter).credential) continue;
    if (
      /^y(es)?$/iu.test(
        (
          await io.ask(
            `Configure credentials for ${provider.name}${provider.credential ? " (already configured)" : ""}? [y/N] `,
          )
        ).trim(),
      )
    )
      await configureRuntimeCredential(provider.name, options, io);
  }
  const all =
    options.all ||
    /^y(es)?$/iu.test(
      (await io.ask("Configure other installed services? [y/N] ")).trim(),
    );
  if (!all) return;
  for (const definition of runtimeProviders
    .list()
    .filter((entry) => entry.credential)) {
    config = await store.read();
    if (config.providers.some((entry) => entry.adapter === definition.id))
      continue;
    if (
      !/^y(es)?$/iu.test(
        (await io.ask(`Add ${definition.name}? [y/N] `)).trim(),
      )
    )
      continue;
    const name =
      (await io.ask(`Account name [${definition.id}]: `)).trim() ||
      definition.id;
    await addRuntimeProvider(definition.id, name, {}, io);
    await configureRuntimeCredential(name, options, io);
  }
}
/** Only contact a catalog when this profile actually uses its models. */
async function configureModelAccount(
  io: RuntimeSetupIO,
  config: RuntimeConfiguration,
  previous: RuntimeProfile | undefined,
  agencyContext: boolean,
) {
  const accounts = config.providers.filter(
    (p) => runtimeProviders.get(p.adapter).role === "models",
  );
  const selection = accounts.length
    ? await choose(io, "Model account", [
        ...accounts
          .map((p) => ({
            value: p.name,
            label: `${p.name} (${p.adapter})`,
            detail: previous?.models === p.name ? "current" : undefined,
          }))
          .sort(
            (a, b) => Number(Boolean(b.detail)) - Number(Boolean(a.detail)),
          ),
        { value: "+", label: "Add a model account" },
      ])
    : "+";
  if (!selection) return;
  let account = accounts.find((p) => p.name === selection);
  let secret: string | undefined;
  if (!account) {
    const adapter = await choose(
      io,
      "Model service",
      runtimeProviders
        .list()
        .filter((entry) => entry.role === "models")
        .map((entry) => ({ value: entry.id, label: entry.name })),
    );
    if (!adapter) return;
    const definition = runtimeProviders.get(adapter);
    const name =
      (await io.ask(`Account name [${adapter}]: `)).trim() || adapter;
    if (config.providers.some((entry) => entry.name === name))
      throw new Error(
        "Account already exists. Select it or choose another name.",
      );
    account = await prepareInstance(definition, name, {}, io);
    const pending = await prepareCredential(
      account,
      io,
      {},
      adapter === "openai-compatible",
    );
    if (!pending) return;
    secret = pending.secret;
    account.authorizationId = randomUUID();
    config.providers.push(ProviderInstance.parse(account));
  }
  const picker = await modelPicker(io, await modelAccount(account, secret));
  const current =
    previous?.models === account.name ? previous.model : undefined;
  const model = await picker.select("Default model", "default", current);
  if (!model) return;
  if (agencyContext)
    return { account, secret, model, maintenance: previous?.maintenance };
  const recommended = picker.recommended("maintenance");
  const keep = previous?.maintenance;
  const missing = keep?.provider === account.name && !picker.has(keep.model);
  if (missing)
    io.warn(
      terminalSafeMetadata(
        `Saved maintenance model ${keep?.model} is unavailable. Choose another model or disable maintenance.`,
      ),
    );
  const options = [
    ...(previous?.maintenance && !missing
      ? [
          {
            value: "keep",
            label: terminalSafeMetadata(
              `Keep ${previous.maintenance.provider} / ${previous.maintenance.model}`,
            ),
          },
        ]
      : []),
    ...(recommended
      ? [
          {
            value: "recommended",
            label: terminalSafeMetadata(`${recommended} (recommended)`),
          },
        ]
      : []),
    {
      value: "default",
      label: terminalSafeMetadata(`Use default model (${model})`),
    },
    { value: "choose", label: "Search for another model" },
    { value: "none", label: "Disable maintenance" },
  ];
  if (previous ? !previous.maintenance || missing : !recommended)
    options.unshift(...options.splice(-1));
  const choice = await choose(
    io,
    "Memory synthesis and compaction (uses model credits)",
    options,
  );
  if (!choice) return;
  let maintenance = previous?.maintenance;
  if (choice !== "keep") {
    const id =
      choice === "choose"
        ? await picker.select("Maintenance model", "maintenance")
        : choice === "default"
          ? model
          : choice === "recommended"
            ? recommended
            : undefined;
    if (!id && choice !== "none") return;
    maintenance = id ? { provider: account.name, model: id } : undefined;
  }
  return { account, secret, model, maintenance };
}

/** Create or explicitly edit one local profile. No account is changed by selecting it. */
export async function configureRuntime(
  io: RuntimeSetupIO,
  requestedName?: string,
  edit = false,
  preset?: "context" | "local",
): Promise<string | undefined> {
  if (!io.isTTY)
    throw new Error(
      "Local setup requires a terminal. For scripts use aex providers use with --model.",
    );
  const store = await runtimeConfigStore();
  const config = await store.read();
  const profileName =
    requestedName ??
    ((await io.ask("Local PIC profile name [personal]: ")).trim() ||
      "personal");
  checkLocalProfileName(profileName);
  if (config.customProfiles?.some((p) => p.name === profileName))
    throw new Error(
      `Custom profile already exists. Use aex pic edit ${profileName}.`,
    );
  const previous = config.profiles.find((item) => item.name === profileName);
  if (previous && !edit)
    throw new Error(`Profile already exists. Use aex pic edit ${profileName}.`);
  if (!previous && edit)
    throw new Error(`PIC profile not found: ${profileName}`);
  const choices = [
    { value: "local", label: "Your own models and context" },
    { value: "models", label: "Agency models with your own context" },
    { value: "context", label: "Your own models with Agency context" },
  ];
  const current = previous?.agency ?? "local";
  const source =
    preset ??
    (await choose(
      io,
      "PIC providers",
      choices.sort(
        (a, b) => Number(b.value === current) - Number(a.value === current),
      ),
    ));
  if (!source) return;
  const agency =
    source === "models" || source === "context" ? source : undefined;
  const local =
    agency === "models"
      ? undefined
      : await configureModelAccount(io, config, previous, agency === "context");
  if (agency !== "models" && !local) return;
  ensureLocalMemory(config);
  const memory =
    agency === "context"
      ? (previous?.memory ?? "local-files")
      : await choose(
          io,
          "Memory provider",
          config.providers
            .filter(
              (entry) => runtimeProviders.get(entry.adapter).role === "memory",
            )
            .map((entry) => ({
              value: entry.name,
              label: entry.name,
              detail: entry.name === previous?.memory ? "current" : undefined,
            }))
            .sort(
              (a, b) => Number(Boolean(b.detail)) - Number(Boolean(a.detail)),
            ),
        );
  if (!memory) return;
  const profile = RuntimeProfile.parse({
    ...previous,
    name: profileName,
    agency,
    memory,
    ...(local && {
      models: local.account.name,
      model: local.model,
      maintenance: local.maintenance,
    }),
  });
  if (agency !== "models" && profile.aliases.default)
    io.warn(
      "An explicit default alias still overrides the profile model. Use aex providers use --alias default to change it.",
    );
  if (previous) Object.assign(previous, profile);
  else config.profiles.push(profile);
  if (
    config.defaultProfile !== profileName &&
    /^y(es)?$/iu.test(
      (await io.ask("Use this PIC profile by default? [y/N] ")).trim(),
    )
  )
    config.defaultProfile = profileName;
  if (local?.secret && local.account.credential?.kind === "store") {
    const credentials = await runtimeCredentials();
    const reference = local.account.credential.reference;
    const saved = await credentials.write(reference, local.secret, null);
    try {
      await store.write(config);
    } catch (error) {
      await credentials.remove(reference, saved.version);
      throw error;
    }
  } else await store.write(config);
  io.say(
    `Saved PIC profile ${profileName}.${agency ? " Use aex login to sign in to Agency." : ""}`,
  );
  return profileName;
}

/** Default memory account for interactive and scripted creation. */
function ensureLocalMemory(config: RuntimeConfiguration) {
  const existing = config.providers.find(
    (entry) => entry.name === "local-files",
  );
  if (existing && existing.adapter !== "file-memory")
    throw new Error(
      "The local-files account already uses a different adapter. Choose a file-memory account.",
    );
  if (!existing)
    config.providers.push({
      name: "local-files",
      adapter: "file-memory",
      settings: { directory: join(aexHomeDir(), "memory") },
    });
}

/** Project only profile bindings. Provider settings and credential data stay private. */
function profileReport(config: RuntimeConfiguration) {
  return {
    defaultProfile: config.defaultProfile ?? AGENCY_PIC,
    profiles: [
      { name: AGENCY_PIC, kind: "agency" as const },
      ...(config.customProfiles ?? []).map((p) => ({
        name: p.name,
        kind: "custom" as const,
        transport: p.kind,
      })),
      ...config.profiles.map((profile) => ({
        ...profile,
        kind: "local" as const,
        maintenance: profile.maintenance ?? null,
      })),
    ],
  };
}

/** Separate the provider account from the model ID, which can itself contain slashes. */
function formatProfiles(report: ReturnType<typeof profileReport>) {
  return report.profiles
    .map((profile) => {
      const heading = `profile ${profile.name}${report.defaultProfile === profile.name ? " (default)" : ""}`;
      if (profile.kind === "agency") return `${heading}\n  Agency (aex login)`;
      if (profile.kind === "custom")
        return `${heading}\n  Custom PIC   ${profile.transport}`;
      const maintenance = profile.maintenance
        ? `${profile.maintenance.model} (${profile.maintenance.provider})`
        : "disabled";
      return [
        heading,
        ...(profile.agency
          ? [`  Agency       ${profile.agency} (aex login)`]
          : []),
        ...(profile.agency === "models"
          ? []
          : [
              `  Provider     ${profile.models}`,
              `  Model        ${terminalSafeMetadata(profile.model ?? "")}`,
            ]),
        ...(profile.agency === "context"
          ? []
          : [
              `  Memory       ${profile.memory}`,
              `  Maintenance  ${terminalSafeMetadata(maintenance)}`,
            ]),
      ].join("\n");
    })
    .join("\n\n");
}

/** Report credential references and local presence without resolving secrets or probing services. */
async function credentialReport(config: RuntimeConfiguration) {
  const saved = new Set(
    (await (await runtimeCredentials()).list()).map((entry) => entry.reference),
  );
  return config.providers.map(({ name, credential }) => {
    if (!credential)
      return { provider: name, kind: null, reference: null, present: null };
    const reference =
      credential.kind === "environment"
        ? credential.name
        : credential.reference;
    const present =
      credential.kind === "environment"
        ? Boolean(process.env[reference])
        : credential.kind === "store"
          ? saved.has(reference)
          : null;
    return { provider: name, kind: credential.kind, reference, present };
  });
}

/** Wraps command actions with safe error output and prompt cleanup. */
async function action<T>(
  work: (io: RuntimeSetupIO) => Promise<T>,
  loadExtensions = true,
) {
  const io = runtimeSetupIO();
  try {
    if (loadExtensions) await loadRuntimeProviders();
    await work(io);
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Runtime configuration failed",
    );
    process.exitCode = 1;
  } finally {
    io.close();
  }
}
interface ProfileSources {
  module?: string;
  url?: string;
  tokenEnv?: string;
  models?: "local" | "agency";
  context?: "local" | "agency";
  maintenance?: boolean;
}

/** Register a trusted implementation without executing it or reading its credentials. */
async function saveCustomProfile(
  io: RuntimeSetupIO,
  name: string,
  edit: boolean,
  options: ProfileSources,
) {
  checkLocalProfileName(name);
  if (options.context || options.models || options.maintenance === false)
    throw new Error(
      "Configure provider choices in your custom PIC implementation.",
    );
  const store = await runtimeConfigStore();
  const config = await store.read();
  if (config.profiles.some((p) => p.name === name))
    throw new Error("Choose a different name for a custom PIC.");
  config.customProfiles ??= [];
  const profiles = config.customProfiles;
  const index = profiles.findIndex((p) => p.name === name);
  if (edit && index < 0)
    throw new Error(`Custom PIC profile not found: ${name}`);
  if (!edit && index >= 0)
    throw new Error(`Use aex pic edit ${name} to update this profile.`);
  let custom: CustomProfile;
  if (options.module) {
    if (options.url || options.tokenEnv)
      throw new Error("Choose a module or an HTTP server.");
    const path = await realpath(resolve(options.module));
    if (!(await stat(path)).isFile())
      throw new Error("Choose a PIC module file.");
    custom = { kind: "module", name, path };
  } else {
    if (!options.url || !options.tokenEnv)
      throw new Error("An HTTP PIC needs --url and --token-env.");
    custom = CustomProfile.parse({
      kind: "http",
      name,
      url: providerUrl(options.url),
      tokenEnv: options.tokenEnv,
    });
  }
  if (index < 0) profiles.push(custom);
  else profiles[index] = custom;
  await store.write(config);
  io.say(`Saved custom PIC profile ${name}.`);
  return name;
}

/** Prompt only on explicit setup. A manifest can never select host code. */
async function customSetup(io: RuntimeSetupIO, name: string, edit: boolean) {
  const kind = await choose(io, "Custom PIC", [
    {
      value: "module",
      label: "Trusted JavaScript module (runs with your account's permissions)",
    },
    { value: "http", label: "Existing HTTP PIC session" },
  ]);
  if (!kind) return;
  const options =
    kind === "module"
      ? { module: (await io.ask("Module file: ")).trim() }
      : {
          url: (await io.ask("Server base URL: ")).trim(),
          tokenEnv: (
            await io.ask("Environment variable containing the session token: ")
          ).trim(),
        };
  return saveCustomProfile(io, name, edit, options);
}

/** Scripted edits preserve the inactive accounts, so a switch back needs no new secrets. */
async function saveProfileSources(
  io: RuntimeSetupIO,
  name: string | undefined,
  edit: boolean,
  options: ProfileSources,
) {
  if (
    options.module !== undefined ||
    options.url !== undefined ||
    options.tokenEnv !== undefined
  ) {
    if (!name) throw new Error("Choose a name for the custom profile.");
    return saveCustomProfile(io, name, edit, options);
  }
  const custom =
    name &&
    (await (await runtimeConfigStore()).read()).customProfiles?.some(
      (p) => p.name === name,
    );
  if (custom) {
    if (!edit)
      throw new Error(`Use aex pic edit ${name} to update this profile.`);
    if (options.models || options.context || options.maintenance === false)
      throw new Error("Edit providers in the custom PIC implementation.");
    if (name) return customSetup(io, name, true);
  }
  if (!options.models && !options.context && options.maintenance !== false) {
    if (!name && !edit && io.isTTY) {
      const mode = await choose(
        io,
        "How would you like to provide intelligence and context?",
        [
          { value: "agency", label: "Sign in to Agency" },
          { value: "configured", label: "Configure providers and credentials" },
          { value: "custom", label: "Use a custom PIC implementation" },
        ],
      );
      if (!mode) return;
      if (mode === "agency") {
        const { runLogin } = await import("./auth");
        await runLogin({ platformUrl: await resolvePlatformUrl() });
        io.say(
          "Signed in. Select the built-in profile with aex pic use agency.",
        );
        return;
      }
      if (mode === "custom")
        return customSetup(
          io,
          (await io.ask("Custom PIC profile name: ")).trim(),
          false,
        );
    }
    return configureRuntime(io, name, edit);
  }
  if (!name) throw new Error("Choose a profile name with aex pic add <name>.");
  checkLocalProfileName(name);
  const store = await runtimeConfigStore();
  const config = await store.read();
  const saved = config.profiles.find((entry) => entry.name === name);
  if (!saved && edit) throw new Error(`PIC profile not found: ${name}`);
  if (saved && !edit)
    throw new Error(`Profile already exists. Use aex pic edit ${name}.`);
  const models =
    options.models ?? (saved?.agency === "models" ? "agency" : "local");
  const context =
    options.context ?? (saved?.agency === "context" ? "agency" : "local");
  if (models === "agency" && context === "agency")
    throw new Error(
      "Use the built-in agency profile for both, or explicitly set one source to local.",
    );
  if (!saved && models === "local")
    return configureRuntime(
      io,
      name,
      false,
      context === "agency" ? "context" : "local",
    );
  if (models === "local" && !saved?.models)
    throw new Error(
      `Choose a local model account first with aex pic edit ${name}.`,
    );
  if (!saved) ensureLocalMemory(config);
  const profile =
    saved ??
    RuntimeProfile.parse({ name, agency: "models", memory: "local-files" });
  if (models === "agency") profile.agency = "models";
  else if (context === "agency") profile.agency = "context";
  else delete profile.agency;
  if (options.maintenance === false) delete profile.maintenance;
  if (!saved) config.profiles.push(profile);
  await store.write(config);
  if (options.maintenance === false)
    io.say(`Disabled maintenance for ${name}.`);
  io.say(
    `Saved PIC profile ${name} with ${models} models and ${context} context.`,
  );
}

/** Installs provider and credential commands without loading a runtime or sandbox. */
export function registerRuntimeConfiguration(
  program: Command,
  configCommand: Command,
): void {
  program
    .command("setup")
    .description("Choose model and context providers for a PIC profile")
    .action(() => action(configureRuntime));
  configCommand
    .command("configure", { hidden: true })
    .action(() => action(configureRuntime));
  const pic = program
    .command("pic")
    .description("Manage local PIC profiles or switch to Agency");
  pic
    .command("serve")
    .description(
      "Share a profile's model broker and runtime MCP over loopback HTTP without client authentication",
    )
    .option("--profile <name>", "PIC profile to share (required for Agency)")
    .option("--model <id>", "Override the default model for this run")
    .option(
      "--connector <names-or-ids...>",
      "Agency connector names or IDs to share with all local clients",
    )
    .option(
      "--port <port>",
      "Loopback port, or 0 for an available port",
      "8749",
    )
    .action((options: import("./servePic").ServeOptions) =>
      action(async () => {
        const { serve } = await import("./servePic");
        await serve(options);
      }, false),
    );
  pic
    .command("list")
    .description("Show PIC profiles and the default")
    .option("--json", "Print profiles and the default as JSON")
    .action((opts: { json?: boolean }) =>
      action(async (io) => {
        const report = profileReport(await (await runtimeConfigStore()).read());
        io.say(
          opts.json ? JSON.stringify(report, null, 2) : formatProfiles(report),
        );
      }, false),
    );
  for (const edit of [false, true]) {
    const command = pic
      .command(edit ? "edit <profile>" : "add [profile]")
      .description(
        edit
          ? "Edit a PIC profile and its providers"
          : "Create a PIC profile and choose its providers",
      )
      .addOption(
        new Option(
          "--models <source>",
          "Choose where this profile gets its models",
        ).choices(["local", "agency"]),
      )
      .addOption(
        new Option(
          "--context <source>",
          "Choose where this profile gets memory, connectors and approvals",
        ).choices(["local", "agency"]),
      );
    command
      .option(
        "--module <file>",
        "Trusted PIC module executed on the host at launch",
      )
      .option(
        "--url <base>",
        "Existing PIC server with /tokens and /rt endpoints",
      )
      .option(
        "--token-env <name>",
        "Environment variable holding the server's session token",
      );
    if (edit)
      command.option(
        "--no-maintenance",
        "Disable local synthesis and compaction without prompting",
      );
    command.action((name: string | undefined, options: ProfileSources) =>
      action((io) => saveProfileSources(io, name, edit, options)),
    );
  }
  pic
    .command("use <profile>")
    .description("Set the default PIC profile (agency for Agency login)")
    .action((name: string) =>
      action(async (io) => {
        await setConfigValue("pic", name);
        io.say(`Default PIC profile: ${name}`);
      }),
    );
  configCommand
    .command("payment-limit")
    .argument("<profile>")
    .argument("<usd>")
    .description(
      "Set the per-payment USDC ceiling; each payment still requires approval",
    )
    .action((name: string, usd: string) =>
      action(async () => {
        const store = await runtimeConfigStore();
        const configuration = await store.read();
        const profile = configuration.profiles.find(
          (entry) => entry.name === name,
        );
        if (!profile) throw new Error("PIC profile not found");
        profile.maxPaymentUsd = z
          .number()
          .positive()
          .max(1000)
          .parse(Number(usd));
        await store.write(configuration);
      }),
    );
  configCommand
    .command("pic-default")
    .alias("runtime-default")
    .argument("[profile]")
    .option("--clear", "Restore the built-in Agency profile")
    .option("--json", "Print the default profile as JSON")
    .description(
      "Read or change the default PIC profile (also aex config set pic <profile>)",
    )
    .action(
      (
        profile: string | undefined,
        options: { clear?: boolean; json?: boolean },
      ) =>
        action(async (io) => {
          if (profile !== undefined && options.clear)
            throw new Error("Choose a profile or --clear");
          if (options.clear) await unsetConfigValue("pic");
          else if (profile !== undefined) await setConfigValue("pic", profile);
          const defaultProfile = (await getConfigValue("pic")) ?? AGENCY_PIC;
          io.say(
            options.json || configCommand.opts<{ json?: boolean }>().json
              ? JSON.stringify({ defaultProfile }, null, 2)
              : defaultProfile,
          );
        }, false),
    );
  const credentials = program
    .command("credentials")
    .description(
      "Manage runtime service credentials (separate from Agency login)",
    );
  credentials
    .command("configure")
    .alias("config")
    .argument("[instance]")
    .option("--all", "Offer every installed service")
    .option("--oauth", "Sign in to a remote MCP server with OAuth")
    .option("--client-id <id>", "Pre-registered public OAuth client ID")
    .option("--issuer <url>", "Issuer for a pre-registered OAuth client")
    .option(
      "--callback-port <port>",
      "Loopback port for OAuth, useful with SSH forwarding",
    )
    .option("--env <name>", "Reference an environment variable")
    .option("--secret-file <path>", "Read the secret from a file")
    .option("--store <kind>", "Credential storage: files")
    .action(
      (
        name: string | undefined,
        options: {
          all?: boolean;
          env?: string;
          secretFile?: string;
          store?: string;
        },
      ) =>
        action((io) => configureRuntimeCredentials({ ...options, name }, io)),
    );
  credentials
    .command("logout")
    .argument("<instance>")
    .description("Remove locally stored connector OAuth tokens")
    .action((name: string) =>
      action(async (io) => {
        const config = await (await runtimeConfigStore()).read();
        const provider = config.providers.find((entry) => entry.name === name);
        if (!provider || provider.adapter !== "remote-mcp")
          throw new Error("Remote MCP instance not found");
        await (await connectorOAuthStore(name)).transaction(
          async (session, save) => {
            if (session) {
              delete session.tokens;
              delete session.expiresAt;
              await save(session);
            }
          },
        );
        io.say(
          `${name}: local OAuth tokens removed. Revoke access at the service to end its authorization.`,
        );
      }),
    );
  credentials
    .command("list")
    .description("Show local credential references and status")
    .option("--json", "Print credential status as JSON without secrets")
    .action((opts: { json?: boolean }) =>
      action(async (io) => {
        const credentials = await credentialReport(
          await (await runtimeConfigStore()).read(),
        );
        if (opts.json) {
          io.say(JSON.stringify({ credentials }, null, 2));
          return;
        }
        for (const { provider, kind, reference, present } of credentials) {
          const status = !kind
            ? "not configured"
            : kind === "oauth"
              ? `OAuth account ${reference} (not verified)`
              : kind === "environment"
                ? `environment ${reference} (${present ? "present" : "missing"})`
                : `${reference} (${present ? "saved, not verified" : "missing"})`;
          io.say(terminalSafeMetadata(`${provider}: ${status}`));
        }
      }, false),
    );
  credentials
    .command("remove")
    .argument("<reference>")
    .action((reference: string) =>
      action(async (io) => {
        const credentials = await runtimeCredentials();
        const current = await credentials.read(reference);
        if (!current) throw new Error("Credential reference not found");
        await credentials.remove(reference, current.metadata.version);
        const affected = (
          await (await runtimeConfigStore()).read()
        ).providers.filter(
          (entry) =>
            entry.credential?.kind === "store" &&
            entry.credential.reference === reference,
        );
        io.say(
          `Removed credential. Affected providers: ${affected.map((entry) => entry.name).join(", ") || "none"}`,
        );
      }),
    );
  const providers = program
    .command("providers")
    .description("Manage named PIC provider accounts");
  providers
    .command("register")
    .argument("<module>")
    .description(
      "Trust an executable JS module exporting register(registry), and load its provider definitions",
    )
    .action((module: string) =>
      action(async (io) => {
        const path = resolve(module);
        const extension = Extension.parse(
          await import(pathToFileURL(path).href),
        );
        await extension.register(runtimeProviders);
        loadedExtensions.add(path);
        const store = await runtimeConfigStore();
        const config = await store.read();
        config.extensions = [...new Set([...(config.extensions ?? []), path])];
        await store.write(config);
        io.say(`Registered provider module ${path}.`);
      }),
    );
  providers
    .command("list")
    .description("Show installed adapters, provider accounts and PIC profiles")
    .option("--json", "Print adapters, accounts and profiles as JSON")
    .action((opts: { json?: boolean }) =>
      action(async (io) => {
        const config = await (await runtimeConfigStore()).read();
        const adapters = runtimeProviders
          .list()
          .map(({ id, name, role }) => ({ id, name, role }));
        const providers = config.providers.map(({ name, adapter }) => ({
          name,
          adapter,
        }));
        const report = profileReport(config);
        if (opts.json) {
          io.say(JSON.stringify({ adapters, providers, ...report }, null, 2));
          return;
        }
        for (const definition of adapters)
          io.say(
            terminalSafeMetadata(
              `${definition.id}: ${definition.name} (${definition.role})`,
            ),
          );
        for (const instance of providers)
          io.say(`${instance.name} -> ${instance.adapter}`);
        io.say(`\n${formatProfiles(report)}`);
      }),
    );
  providers
    .command("add")
    .argument("<adapter>")
    .requiredOption("--name <name>")
    .option("--base-url <url>")
    .option("--directory <path>")
    .option("--url <url>", "Remote MCP endpoint")
    .option("--rpc-url <url>", "HTTPS blockchain RPC endpoint")
    .action(
      (
        adapter: string,
        options: {
          name: string;
          url?: string;
          baseUrl?: string;
          directory?: string;
          rpcUrl?: string;
        },
      ) =>
        action(async (io) => {
          const settings: { [key: string]: string } = {};
          if (options.url) settings.url = options.url;
          if (options.baseUrl) settings.baseUrl = options.baseUrl;
          if (options.directory) settings.directory = options.directory;
          if (options.rpcUrl) settings.rpcUrl = options.rpcUrl;
          const provider = await addRuntimeProvider(
            adapter,
            options.name,
            settings,
            io,
          );
          io.say(`Added ${provider.name}.`);
        }),
    );
  providers
    .command("configure")
    .argument("<instance>")
    .action((name: string) =>
      action(async (io) => {
        if (!io.isTTY)
          throw new Error("Provider configure requires a terminal");
        const store = await runtimeConfigStore();
        const config = await store.read();
        const instance = config.providers.find((entry) => entry.name === name);
        if (!instance) throw new Error("Provider instance not found");
        for (const field of runtimeProviders.get(instance.adapter).fields) {
          const previous = instance.settings[field.name] ?? "";
          const next =
            (await io.ask(`${field.label} [${previous}]: `)).trim() || previous;
          if (next !== previous && ["baseUrl", "url"].includes(field.name)) {
            delete instance.credential;
            io.say("Endpoint changed; configure its credentials again.");
          }
          instance.settings[field.name] = next;
        }
        validateProviderSettings(
          runtimeProviders.get(instance.adapter),
          instance.settings,
        );
        await store.write(config);
        await configureRuntimeCredential(name, {}, io);
      }),
    );
  providers
    .command("use")
    .argument("<instance>")
    .requiredOption(
      "--for <role>",
      "models, memory, tools, payments, connectors or maintenance",
    )
    .requiredOption("--profile <profile>")
    .option(
      "--model <id>",
      "Explicit ID. Omit to search the catalog in a terminal",
    )
    .option(
      "--type <type>",
      "Filter alias search by llm, image, speech or systemone",
    )
    .option(
      "--capability <capabilities...>",
      "Require model capabilities in search",
    )
    .option("--requirement <key>", "Manifest MCP requirement key")
    .option(
      "--alias <name>",
      "Bind this model provider to one alias in an existing profile",
    )
    .option("--default", "Use the profile by default")
    .action(
      (
        name: string,
        options: {
          for: string;
          profile: string;
          model?: string;
          type?: string;
          capability?: string[];
          default?: boolean;
          requirement?: string;
          alias?: string;
        },
      ) =>
        action(async (io) => {
          const store = await runtimeConfigStore();
          const config = await store.read();
          const instance = config.providers.find(
            (entry) => entry.name === name,
          );
          if (
            !instance ||
            runtimeProviders.get(instance.adapter).role !==
              (options.for === "maintenance" ? "models" : options.for)
          )
            throw new Error("Provider does not implement the selected role");
          checkLocalProfileName(options.profile);
          if (
            (options.type || options.capability) &&
            (options.model || options.for !== "models")
          )
            throw new Error(
              "Search filters require --for models without --model",
            );
          if (options.type && options.type !== "llm" && !options.alias)
            throw new Error("Non-LLM types require --alias");
          if (
            (options.for === "models" || options.for === "maintenance") &&
            !options.model
          ) {
            if (!io.isTTY)
              throw new Error(
                "Specify --model when running without a terminal",
              );
            const type = z
              .enum(["llm", "image", "speech", "systemone"])
              .parse(options.type ?? "llm");
            const picker = await modelPicker(
              io,
              await modelAccount(instance),
              type,
              options.capability,
            );
            options.model = await picker.select(
              `Choose ${options.alias ?? options.for} model`,
              options.for === "maintenance" ? "maintenance" : "default",
            );
            if (!options.model) return;
          }
          if (config.customProfiles?.some((p) => p.name === options.profile))
            throw new Error("Edit providers in the custom PIC implementation.");
          let profile = config.profiles.find(
            (entry) => entry.name === options.profile,
          );
          if (!profile) {
            if (options.alias)
              throw new Error("Create the profile before binding an alias");
            if (options.for !== "models" || !options.model)
              throw new Error(
                "Create a profile by selecting models with --model first",
              );
            ensureLocalMemory(config);
            profile = RuntimeProfile.parse({
              name: options.profile,
              models: name,
              memory: "local-files",
              model: options.model,
              aliases: {},
            });
            config.profiles.push(profile);
          }
          if (options.alias) {
            if (options.for !== "models" || !options.model)
              throw new Error(
                "Alias binding requires --for models and --model",
              );
            if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(options.alias))
              throw new Error("Invalid model alias");
            profile.aliases[options.alias] = {
              provider: name,
              model: options.model,
            };
          } else if (options.for === "maintenance") {
            if (!options.model) throw new Error("Maintenance requires a model");
            profile.maintenance = {
              provider: name,
              model: options.model,
            };
          } else if (options.for === "connectors") {
            const key = z
              .string()
              .regex(/^[a-zA-Z0-9._-]{1,100}$/u)
              .parse(options.requirement);
            profile.connectors = { ...profile.connectors, [key]: name };
          } else if (options.for === "payments") {
            profile.wallets = [...new Set([...(profile.wallets ?? []), name])];
          } else if (options.for === "models") {
            profile.models = name;
            if (options.model) profile.model = options.model;
          } else if (options.for === "memory") profile.memory = name;
          else if (options.for === "tools")
            profile.components = [
              ...new Set([...(profile.components ?? []), name]),
            ];
          if (options.default) config.defaultProfile = profile.name;
          await store.write(config);
        }),
    );
  providers
    .command("remove")
    .argument("<instance>")
    .action((name: string) =>
      action(async () => {
        const store = await runtimeConfigStore();
        const config = await store.read();
        if (
          config.profiles.some((profile) => profileProviders(profile).has(name))
        )
          throw new Error(
            "Provider is used by a profile; select a replacement first",
          );
        if (!config.providers.some((entry) => entry.name === name))
          throw new Error("Provider instance not found");
        config.providers = config.providers.filter(
          (entry) => entry.name !== name,
        );
        await store.write(config);
      }),
    );
}
