// Versioned runtime profiles and named provider instances; configuration contains references only.
import { join } from "node:path";
import { z } from "zod";
import { readPrivate, withFileLock, writePrivate } from "./storage";

const CONFIG_MAX_BYTES = 1024 * 1024;
export const ConfigurationName = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
const CredentialReference = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("oauth"), reference: ConfigurationName }).strict(),
  z
    .object({ kind: z.literal("store"), reference: z.string().min(1).max(256) })
    .strict(),
  z
    .object({
      kind: z.literal("environment"),
      name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/u),
    })
    .strict(),
]);
export const ProviderInstance = z
  .object({
    name: ConfigurationName,
    adapter: ConfigurationName,
    settings: z.record(z.string().max(64), z.string().max(4096)),
    credential: CredentialReference.optional(),
    authorizationId: z.string().uuid().optional(),
  })
  .strict();
export type ProviderInstance = z.infer<typeof ProviderInstance>;
export const RuntimeProfile = z
  .object({
    name: ConfigurationName,
    agency: z.enum(["models", "context"]).optional(),
    connectors: z
      .record(z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/u), ConfigurationName)
      .optional(),
    components: z.array(ConfigurationName).max(128).optional(),
    wallets: z.array(ConfigurationName).max(32).optional(),
    maintenance: z
      .object({
        provider: ConfigurationName,
        model: z.string().min(1).max(256),
      })
      .strict()
      .optional(),
    maxPaymentUsd: z.number().positive().max(1000).optional(),
    models: ConfigurationName.optional(),
    memory: ConfigurationName,
    model: z.string().min(1).max(256).optional(),
    aliases: z
      .record(
        z.string().min(1).max(64),
        z
          .object({
            provider: ConfigurationName,
            model: z.string().min(1).max(256),
          })
          .strict(),
      )
      .default({}),
  })
  .strict()
  .refine(
    (profile) =>
      Boolean(profile.models && profile.model) ||
      (profile.agency === "models" && !profile.models && !profile.model),
    "A local model account and model are required unless Agency supplies models",
  );
export type RuntimeProfile = z.infer<typeof RuntimeProfile>;
export const CustomProfile = z.discriminatedUnion("kind", [
  z
    .object({
      name: ConfigurationName,
      kind: z.literal("module"),
      path: z.string().min(1).max(4096),
    })
    .strict(),
  z
    .object({
      name: ConfigurationName,
      kind: z.literal("http"),
      url: z.string().url(),
      tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u),
    })
    .strict(),
]);
export type CustomProfile = z.infer<typeof CustomProfile>;

const Configuration = z
  .object({
    version: z.literal(1),
    revision: z.int().nonnegative(),
    defaultProfile: ConfigurationName.optional(),
    extensions: z.array(z.string().min(1).max(4096)).max(32).optional(),
    providers: z.array(ProviderInstance).max(128),
    customProfiles: z.array(CustomProfile).max(128).optional(),
    profiles: z.array(RuntimeProfile).max(128),
  })
  .strict();
export type RuntimeConfiguration = z.infer<typeof Configuration>;
/** Only accounts bound to this profile can affect its permissions. */
export function profileProviders(profile: RuntimeProfile): Set<string> {
  return new Set([
    ...(profile.models ? [profile.models] : []),
    profile.memory,
    ...(profile.components ?? []),
    ...(profile.wallets ?? []),
    ...Object.values(profile.connectors ?? {}),
    ...(profile.maintenance ? [profile.maintenance.provider] : []),
    ...Object.values(profile.aliases).map((alias) => alias.provider),
  ]);
}

/** Validates references and uniqueness before any configuration is committed. */
export function validateConfiguration(
  config: RuntimeConfiguration,
): RuntimeConfiguration {
  const parsed = Configuration.parse(config);
  const providers = new Set(parsed.providers.map((entry) => entry.name));
  const allProfiles = [...parsed.profiles, ...(parsed.customProfiles ?? [])];
  const profiles = new Set(allProfiles.map((entry) => entry.name));
  if (
    providers.size !== parsed.providers.length ||
    profiles.size !== allProfiles.length
  )
    throw new Error("Duplicate configuration names");
  if (parsed.defaultProfile && !profiles.has(parsed.defaultProfile))
    throw new Error("Default runtime profile does not exist");
  for (const profile of parsed.profiles) {
    for (const name of profileProviders(profile)) {
      if (!providers.has(name))
        throw new Error(
          `Profile ${profile.name} refers to missing provider ${name}`,
        );
    }
  }
  return parsed;
}
/** Opens a configuration store with compare-and-set edits and no implicit defaults. */
export function runtimeConfigurationStore(directory: string) {
  const path = join(directory, "runtime.json");
  /** Reads complete validated configuration or an empty first-use document. */
  async function read(): Promise<RuntimeConfiguration> {
    const text = await readPrivate(path, CONFIG_MAX_BYTES);
    if (text === undefined)
      return { version: 1, revision: 0, providers: [], profiles: [] };
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${path} is not valid JSON (${reason}). Fix the file, or move it aside and set up your profile again.`,
      );
    }
    return validateConfiguration(Configuration.parse(document));
  }
  return {
    read,
    async write(config: RuntimeConfiguration): Promise<RuntimeConfiguration> {
      const parsed = validateConfiguration(config);
      return withFileLock(directory, async () => {
        if ((await read()).revision !== parsed.revision)
          throw new Error(
            "Runtime configuration changed; reload before saving",
          );
        const next = { ...parsed, revision: parsed.revision + 1 };
        const serialized = JSON.stringify(next, null, 2);
        if (Buffer.byteLength(serialized) > CONFIG_MAX_BYTES)
          throw new Error("PIC configuration exceeds the file size limit");
        await writePrivate(path, serialized);
        return next;
      });
    },
  };
}
