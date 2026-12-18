// Public provider registry and OpenAI-compatible gateway adapters with origin-bound credentials.
import { z } from "zod";
import { type ConnectorClient, remoteMcpClient } from "./connectors";
import type {
  CredentialResolver,
  JsonRecord,
  MemoryBackend,
  ModelDescriptor,
  ModelProvider,
  RuntimeComponent,
} from "./contracts";
import { exaSearch } from "./exa";
import { fileMemory } from "./files";
import { boundedText } from "./http";
import { RECOMMENDED_MAINTENANCE_MODEL } from "./maintenance";
import { gatewayMedia } from "./media";
import { OLLAMA_URL, ollamaCatalog } from "./ollama";
import { BASE, type PaymentWallet, SOLANA, x402Wallet } from "./payments";
import { webSearchComponent } from "./search";
import { systemOneDescriptor } from "./systemone";
import { fileUserSummary, userSummaryComponent } from "./user-summary";
import { webFetchComponent } from "./web-fetch";

export { boundedText } from "./http";

export interface SetupField {
  name: string;
  label: string;
  default?: string;
  required: boolean;
}
export interface ProviderDefinition {
  id: string;
  name: string;
  contractVersion: 1;
  role: "models" | "memory" | "tools" | "payments" | "connectors";
  fields: readonly SetupField[];
  credential?: { label: string; help: string; environment: string };
  validateCredential?: (secret: string) => Promise<void> | void;
  create(
    config: { [key: string]: string },
    credential?: CredentialResolver,
  ):
    | ModelProvider
    | MemoryBackend
    | RuntimeComponent
    | PaymentWallet
    | ConnectorClient;
}
/** Registers trusted provider factories, rejecting duplicate ids and incompatible contracts. */
export function providerRegistry(definitions: readonly ProviderDefinition[]) {
  const entries = new Map<string, ProviderDefinition>();
  if (definitions.length > 128) throw new Error("Provider limit exceeded");
  /** Installs an explicitly trusted adapter without changing the runtime core. */
  function register(definition: ProviderDefinition): void {
    if (
      entries.size >= 128 ||
      definition.contractVersion !== 1 ||
      !/^[a-z][a-z0-9-]{0,63}$/u.test(definition.id) ||
      entries.has(definition.id)
    )
      throw new Error("Invalid or duplicate provider definition");
    entries.set(definition.id, definition);
  }
  for (const definition of definitions) register(definition);
  return {
    register,
    list: () => [...entries.values()],
    get(id: string): ProviderDefinition {
      const entry = entries.get(id);
      if (!entry) throw new Error(`Provider adapter is not installed: ${id}`);
      return entry;
    },
  };
}
export type ProviderRegistry = ReturnType<typeof providerRegistry>;

/** Accepts HTTPS services and local HTTP fixtures, with no embedded credentials or query. */
export function providerUrl(value: string): string {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  )
    throw new Error(
      "Provider URL must be HTTPS (or local HTTP), without credentials, query or fragment",
    );
  return url.href.replace(/\/$/u, "");
}
const Price = z
  .union([z.string().trim().min(1), z.number()])
  .transform((value) => Number(value) * 1_000_000)
  .pipe(z.number().nonnegative());
const Catalog = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1).max(256),
        name: z.string().max(256).optional().catch(undefined),
        pricing: z
          .object({ prompt: Price, completion: Price })
          .optional()
          .catch(undefined),
        context_length: z.number().nonnegative().nullable().optional(),
        context_window: z.number().nonnegative().nullable().optional(),
        type: z.string().optional(),
        tags: z.array(z.string()).optional(),
        modalities: z
          .object({ input: z.array(z.string()), output: z.array(z.string()) })
          .optional(),
        supported_parameters: z.array(z.string()).optional(),
        architecture: z
          .object({
            input_modalities: z.array(z.string()).optional(),
            output_modalities: z.array(z.string()).optional(),
          })
          .optional(),
      }),
    )
    .max(10_000),
});
/** Builds a chat adapter; unsupported modality routes are never advertised. */
export function openAICompatibleModels(options: {
  baseUrl: string;
  credential?: CredentialResolver;
  fetch?: typeof fetch;
  gateway?: "openrouter" | "vercel";
}): ModelProvider {
  const base = providerUrl(options.baseUrl);
  const request = options.fetch ?? fetch;
  /** Resolves the key for each request, with redirects disabled to preserve origin binding. */
  async function send(
    path: string,
    signal: AbortSignal,
    body?: JsonRecord | FormData,
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const headers = new Headers({
      accept: "application/json",
      ...extraHeaders,
    });
    if (options.credential)
      headers.set(
        "authorization",
        `Bearer ${await options.credential.resolve()}`,
      );
    if (body && !(body instanceof FormData))
      headers.set("content-type", "application/json");
    return request(
      path.startsWith("/")
        ? `${new URL(base).origin}${path}`
        : `${base}/${path}`,
      {
        method: body ? "POST" : "GET",
        headers,
        body:
          body instanceof FormData
            ? body
            : body
              ? JSON.stringify(body)
              : undefined,
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        redirect: "error",
      },
    );
  }
  const media = options.gateway
    ? gatewayMedia(options.gateway, send)
    : undefined;
  return {
    recommend(models, purpose) {
      if (options.gateway !== "openrouter") return;
      const available = models.filter(
        (model) =>
          model.type === "llm" &&
          (purpose === "maintenance" ||
            model.capabilities.includes("tool_use")),
      );
      return (
        available.find((model) => model.id === RECOMMENDED_MAINTENANCE_MODEL) ??
        available.find((model) =>
          /^deepseek\/deepseek-[\w.-]*flash[\w.-]*$/iu.test(model.id),
        )
      )?.id;
    },
    async catalog(context, requested) {
      // OpenRouter's account catalog applies provider preferences, privacy and guardrails.
      const path =
        options.gateway === "openrouter" && options.credential
          ? "models/user"
          : "models";
      const response = await send(path, context.signal);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Model catalog request failed (${response.status})`);
      }
      const parsed = Catalog.safeParse(
        JSON.parse(await boundedText(response, 8 * 1024 * 1024)),
      );
      if (!parsed.success)
        throw new Error("Provider returned an invalid model catalog");
      const chat = parsed.data.data
        .filter(
          (model) =>
            (!model.type || ["language", "llm"].includes(model.type)) &&
            (!model.modalities || model.modalities.output.includes("text")) &&
            (!model.architecture?.output_modalities ||
              model.architecture.output_modalities.includes("text")),
        )
        .map(
          (model): ModelDescriptor => ({
            id: model.id,
            ...(model.name && { name: model.name }),
            ...(model.pricing && {
              pricing: {
                input: model.pricing.prompt,
                output: model.pricing.completion,
              },
            }),
            type: "llm",
            capabilities: [
              ...(model.supported_parameters?.includes("tools") ||
              model.tags?.includes("tool-use")
                ? ["tool_use"]
                : []),
              ...(model.architecture?.input_modalities?.includes("image") ||
              model.modalities?.input.includes("image")
                ? ["vision"]
                : []),
              ...(model.architecture?.input_modalities?.includes("audio") ||
              model.modalities?.input.includes("audio")
                ? ["audio_input"]
                : []),
              ...(model.architecture?.input_modalities?.includes("file") ||
              model.modalities?.input.includes("file")
                ? ["file_input"]
                : []),
            ],
            contextWindow:
              (model.context_length ?? model.context_window) || undefined,
          }),
        );
      const decisions: ModelDescriptor[] = [];
      if (
        options.gateway === "openrouter" &&
        (!requested || requested.has("systemone"))
      ) {
        const response = await send(
          "models?output_modalities=decisions",
          context.signal,
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("Decision catalog unavailable");
        }
        const catalog = Catalog.parse(
          JSON.parse(await boundedText(response, 8 * 1024 * 1024)),
        );
        for (const model of catalog.data)
          if (model.architecture?.output_modalities?.includes("decisions"))
            decisions.push(
              systemOneDescriptor(
                model.id,
                model.context_length ?? undefined,
                model.architecture.input_modalities,
              ),
            );
      }
      return [
        ...chat,
        ...decisions,
        ...(media &&
        (!requested || requested.has("image") || requested.has("speech"))
          ? await media.catalog(context, requested)
          : []),
      ];
    },
    async request(context, route, body) {
      if (route === "systemone" && options.gateway === "openrouter") {
        const response = await send(
          "/api/alpha/decisions",
          AbortSignal.any([context.signal, AbortSignal.timeout(60_000)]),
          body,
        );
        return new Response(await boundedText(response, 8 * 1024 * 1024), {
          status: response.status,
          headers: { "content-type": "application/json" },
        });
      }
      if (media && route !== "chat/completions")
        return media.request(context, route, body);
      if (route !== "chat/completions")
        throw new Error("This provider implements chat completions only");
      return send(route, context.signal, body);
    },
  };
}
/** Creates metadata and a factory for a fixed-origin gateway. */
function gateway(
  id: string,
  name: string,
  baseUrl: string,
  environment: string,
  help: string,
): ProviderDefinition {
  return {
    id,
    name,
    contractVersion: 1,
    role: "models",
    fields: [],
    credential: { label: `${name} API key`, environment, help },
    create(_config, credential) {
      if (!credential) throw new Error(`${name} needs a credential reference`);
      return openAICompatibleModels({
        baseUrl,
        credential,
        gateway: id === "openrouter" ? "openrouter" : "vercel",
      });
    },
  };
}
export const BUILTIN_PROVIDERS: readonly ProviderDefinition[] = [
  {
    id: "remote-mcp",
    name: "Remote MCP server",
    contractVersion: 1,
    role: "connectors",
    fields: [{ name: "url", label: "MCP endpoint URL", required: true }],
    credential: {
      label: "MCP bearer token",
      environment: "MCP_ACCESS_TOKEN",
      help: "Use a token issued for this MCP server, or omit for a public server. Use aex credentials configure INSTANCE --oauth for browser sign-in.",
    },
    create(settings, credential) {
      return remoteMcpClient({ url: settings.url ?? "", credential });
    },
  },
  gateway(
    "openrouter",
    "OpenRouter",
    "https://openrouter.ai/api/v1",
    "OPENROUTER_API_KEY",
    "Create a key at https://openrouter.ai/settings/keys",
  ),
  gateway(
    "vercel-ai-gateway",
    "Vercel AI Gateway",
    "https://ai-gateway.vercel.sh/v1",
    "AI_GATEWAY_API_KEY",
    "Create an AI Gateway API key in your Vercel dashboard.",
  ),
  {
    id: "openai-compatible",
    name: "Custom OpenAI-compatible endpoint",
    contractVersion: 1,
    role: "models",
    fields: [{ name: "baseUrl", label: "API base URL", required: true }],
    credential: {
      label: "API key",
      environment: "TOKENS_API_KEY",
      help: "Use a key issued by this endpoint. Leave unset for an unauthenticated local endpoint.",
    },
    create(config, credential) {
      return openAICompatibleModels({
        baseUrl: config.baseUrl ?? "",
        credential,
      });
    },
  },
  {
    id: "ollama",
    name: "Ollama",
    contractVersion: 1,
    role: "models",
    fields: [
      {
        name: "baseUrl",
        label: "Ollama server URL",
        default: OLLAMA_URL,
        required: false,
      },
    ],
    /** Accept the server root or an existing OpenAI-compatible /v1 URL. */
    create(config) {
      const base = providerUrl(config.baseUrl || OLLAMA_URL).replace(
        /\/v1$/u,
        "",
      );
      return {
        ...openAICompatibleModels({ baseUrl: `${base}/v1` }),
        catalog: ollamaCatalog(base),
      };
    },
  },
  {
    id: "file-memory",
    name: "Memory in local files",
    contractVersion: 1,
    role: "memory",
    fields: [{ name: "directory", label: "Memory directory", required: true }],
    create(config) {
      if (!config.directory) throw new Error("Memory directory is required");
      return fileMemory({ directory: config.directory });
    },
  },
  {
    id: "exa",
    name: "Exa web search",
    contractVersion: 1,
    role: "tools",
    fields: [],
    credential: {
      label: "Exa API key",
      environment: "EXA_API_KEY",
      help: "Create a key at https://dashboard.exa.ai/api-keys",
    },
    create(_config, credential) {
      if (!credential) throw new Error("Exa needs a credential reference");
      return webSearchComponent(exaSearch({ credential }));
    },
  },
  {
    id: "file-user-summary",
    name: "Person profile in local files",
    contractVersion: 1,
    role: "tools",
    fields: [{ name: "directory", label: "Profile directory", required: true }],
    create(config) {
      if (!config.directory) throw new Error("Profile directory is required");
      return userSummaryComponent(fileUserSummary(config.directory));
    },
  },
  {
    id: "direct-http",
    name: "Direct HTTP with local extraction",
    contractVersion: 1,
    role: "tools",
    fields: [],
    create() {
      return webFetchComponent();
    },
  },
  ...([BASE, SOLANA] as const).map(
    (network): ProviderDefinition => ({
      id: network === BASE ? "x402-base" : "x402-solana",
      name: network === BASE ? "x402 Base wallet" : "x402 Solana wallet",
      contractVersion: 1,
      role: "payments",
      fields: [
        {
          name: "rpcUrl",
          label: "Optional HTTPS blockchain RPC URL",
          required: false,
        },
      ],
      credential: {
        label:
          network === BASE
            ? "Base private key (0x + 64 hex characters)"
            : "Solana private key (base58 64-byte keypair)",
        environment:
          network === BASE ? "BASE_PRIVATE_KEY" : "SOLANA_PRIVATE_KEY",
        help: "Use a wallet dedicated to runtime payments. Keys stay on the host and each payment requires approval.",
      },
      async validateCredential(secret) {
        if (network === BASE) {
          if (!/^0x[0-9a-fA-F]{64}$/u.test(secret))
            throw new Error("Base requires a 0x-prefixed 32-byte private key");
          const { privateKeyToAccount } = await import("viem/accounts");
          const key = z.templateLiteral(["0x", z.string()]).parse(secret);
          try {
            privateKeyToAccount(key);
          } catch {
            throw new Error("Invalid Base private key");
          }
        } else {
          const { base58 } = await import("@scure/base");
          const { createKeyPairSignerFromBytes } = await import("@solana/kit");
          try {
            const bytes = base58.decode(secret);
            try {
              if (bytes.length !== 64) throw new Error("length");
              await createKeyPairSignerFromBytes(bytes);
            } finally {
              bytes.fill(0);
            }
          } catch {
            throw new Error(
              "Solana requires a valid base58-encoded 64-byte keypair",
            );
          }
        }
      },
      create(config, credential) {
        if (!credential) throw new Error("Wallet needs a credential reference");
        return x402Wallet(network, credential, config.rpcUrl);
      },
    }),
  ),
];
