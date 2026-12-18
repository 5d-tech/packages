// Turns what the agrt runtime gives an agent into Pi configuration: model
// access as a Pi model provider, with the model's limits from `rt://info`,
// read again at each turn start (`refreshPiModel`).

import {
  createProvider,
  envApiKeyAuth,
  InMemoryCredentialStore,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { JsonObject, JsonValue } from "@portal-protocol/core/v1";
import {
  aliasModelsFromManifest,
  modelAccessFrom,
  withModelAlias,
} from "../model.ts";
import {
  type PicInfo,
  type RuntimeModel,
  readPicInfo,
} from "../runtime-info.ts";
import { type RuntimeAccess, runtimeAccessFrom } from "../runtime-tools.ts";

/** The Pi provider id the broker is registered under. */
export const PI_PROVIDER_ID = "agency";
const API = "openai-completions" as const;

/** Used only when the runtime publishes no window for the model. */
const FALLBACK_CONTEXT_WINDOW = 128_000;
const FALLBACK_MAX_TOKENS = 8_192;

/** What a Pi agent needs from the runtime, resolved once per process. */
export type PiRuntime = {
  modelRuntime: ModelRuntime;
  model: Model<typeof API>;
  /** The id of the model that serves the `default` alias, as `rt://info`
   * last reported it. Absent until `rt://info` names one. */
  modelId?: string;
  /** Present when the run has a runtime (platform mode). */
  runtimeAccess?: RuntimeAccess;
  /** The run's `rt://info`, as last read. Absent without a runtime. */
  info?: PicInfo;
  /** The sampling `rt://info` suggests for the `default` alias, as last
   * read: `modelFacts()` puts it on each model request. */
  sampling?: Sampling;
};

/** Request fields the host suggests for the model (ModelBroker.md). */
export type Sampling = { temperature?: number; reasoning?: JsonObject };

/** The sampling of an alias entry; undefined when it suggests none. */
function samplingOf(info: RuntimeModel | undefined): Sampling | undefined {
  const sampling: Sampling = {};
  if (info?.temperature !== undefined) sampling.temperature = info.temperature;
  if (info?.reasoning !== undefined) sampling.reasoning = info.reasoning;
  return Object.keys(sampling).length > 0 ? sampling : undefined;
}

/**
 * Builds the Pi model runtime. In a sandbox, requests go to the broker and
 * name the `default` alias. On a developer's machine, with
 * `OPENROUTER_API_KEY`, they go to OpenRouter with the alias's first
 * recommended model from `agent.json`.
 */
export async function connectPiRuntime(
  env: Record<string, string | undefined>,
  manifest?: JsonValue,
): Promise<PiRuntime> {
  const access = modelAccessFrom(
    env,
    "default",
    aliasModelsFromManifest(manifest),
  );
  if (!access) {
    throw new Error(
      "no model access: set PIC_TOKENS_URL and PIC_AUTH_TOKEN, or OPENROUTER_API_KEY",
    );
  }
  const target =
    access.via === "direct" && access.model in access.aliases
      ? withModelAlias(access, access.model)
      : access;
  const baseUrl = target.completionsUrl.replace(/\/chat\/completions$/u, "");

  const runtimeAccess = runtimeAccessFrom(env);
  const runInfo = runtimeAccess
    ? await readPicInfo(runtimeAccess, AbortSignal.timeout(30_000))
    : undefined;
  const info = runInfo?.models.default;
  const model: Model<typeof API> = {
    id: target.model,
    api: API,
    provider: PI_PROVIDER_ID,
    baseUrl,
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...modelFacts(info, target.model),
  };

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(
    createProvider({
      id: PI_PROVIDER_ID,
      name: "Agency model broker",
      baseUrl,
      auth: { apiKey: envApiKeyAuth("Agency model broker", []) },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  await modelRuntime.setRuntimeApiKey(PI_PROVIDER_ID, target.bearer);

  const runtime: PiRuntime = { modelRuntime, model };
  if (runtimeAccess) runtime.runtimeAccess = runtimeAccess;
  if (runInfo) runtime.info = runInfo;
  if (info?.id !== undefined) runtime.modelId = info.id;
  const sampling = samplingOf(info);
  if (sampling) runtime.sampling = sampling;
  return runtime;
}

/**
 * Reads `rt://info` again and puts the `default` alias's model facts (name,
 * vision, context window, output limit) on the runtime's Pi model, in place,
 * and its id on `runtime.modelId`.
 * Pi reads the same model object for every request, so the next request uses
 * them. Call it at every turn start: a host can switch the alias's model
 * between turns (ModelBroker.md, "Model switches"). Requests keep naming the
 * alias, so only the facts change. Without a runtime the model keeps what it
 * has; a failed read rejects and leaves the model as it was.
 */
export async function refreshPiModel(
  runtime: PiRuntime,
  signal: AbortSignal,
): Promise<void> {
  if (!runtime.runtimeAccess) return;
  const info = await readPicInfo(
    runtime.runtimeAccess,
    AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  );
  runtime.info = info;
  const alias = info.models.default;
  if (alias?.id === undefined) return;
  Object.assign(runtime.model, modelFacts(alias, runtime.model.name));
  runtime.modelId = alias.id;
  // A switch can change the suggested sampling, or drop it.
  const sampling = samplingOf(alias);
  if (sampling) runtime.sampling = sampling;
  else delete runtime.sampling;
}

/** The Pi model fields that come from the runtime's alias entry, with the
 * fallbacks for a run that publishes none. */
function modelFacts(
  info: RuntimeModel | undefined,
  name: string,
): Pick<Model<typeof API>, "name" | "input" | "contextWindow" | "maxTokens"> {
  return {
    name: info?.id ?? name,
    input: info?.capabilities.includes("vision") ? ["text", "image"] : ["text"],
    contextWindow: info?.contextWindow ?? FALLBACK_CONTEXT_WINDOW,
    maxTokens: info?.maxTokens ?? FALLBACK_MAX_TOKENS,
  };
}
