// Test helpers: a Pi agent server on a model served by a fake broker, and
// readers for what the broker was sent.

import { afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createProvider,
  envApiKeyAuth,
  InMemoryCredentialStore,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  createPiAgentServer,
  type PiAgentServerOptions,
  type PiSessionRequest,
} from "../../src/pi/index.ts";
import type { BrokerRequest } from "./fake-broker.ts";

/** How a test server is set up. */
export type ServerSetup = {
  contextWindow?: number;
  scenes?: boolean;
  customInput?: PiAgentServerOptions["customInput"];
  opening?: PiAgentServerOptions["opening"];
  openingPrompt?: string;
  ownInput?: PiAgentServerOptions["ownInput"];
  checkpoint?: PiAgentServerOptions["checkpoint"];
  /** Runs before each turn, with the server's Pi model to change. */
  beforeTurn?: (model: Model<"openai-completions">) => Promise<void>;
  /** Sees each session request, for tests of what it carries. */
  onSession?: (request: PiSessionRequest) => void;
  /** Session files, and the folder lookups that go with them. */
  files?: PiAgentServerOptions["files"];
  localFile?: PiAgentServerOptions["localFile"];
  filesRoot?: string;
  /** The model takes image input. */
  vision?: boolean;
  /** The working directory. Default: a new temporary folder. */
  cwd?: string;
  /** More card facts. */
  card?: PiAgentServerOptions["card"];
};

/** Starts a Pi agent server on a model served by `brokerUrl`. */
export async function startServer(
  brokerUrl: string,
  setup: ServerSetup = {},
): Promise<string> {
  const contextWindow = setup.contextWindow ?? 64_000;
  const model: Model<"openai-completions"> = {
    id: "test-model",
    name: "test-model",
    api: "openai-completions",
    provider: "test",
    baseUrl: brokerUrl,
    reasoning: false,
    input: setup.vision ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 2_000,
  };
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(
    createProvider({
      id: "test",
      baseUrl: brokerUrl,
      auth: { apiKey: envApiKeyAuth("test", []) },
      models: [model],
      api: openAICompletionsApi(),
    }),
  );
  await modelRuntime.setRuntimeApiKey("test", "key");
  const cwd = setup.cwd ?? mkdtempSync(join(tmpdir(), "portal-pi-cwd-"));
  const agentDir = mkdtempSync(join(tmpdir(), "portal-pi-agent-"));

  const agent = createPiAgentServer({
    name: "test-agent",
    cwd,
    model,
    scenes: setup.scenes,
    customInput: setup.customInput,
    opening: setup.opening,
    openingPrompt: setup.openingPrompt,
    ownInput: setup.ownInput,
    checkpoint: setup.checkpoint,
    files: setup.files,
    localFile: setup.localFile,
    filesRoot: setup.filesRoot,
    card: setup.card,
    beforeTurn:
      setup.beforeTurn &&
      (() => setup.beforeTurn?.(model) ?? Promise.resolve()),
    async createSession(request) {
      setup.onSession?.(request);
      const { sessionManager, tools } = request;
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        noSkills: true,
        noExtensions: true,
        noContextFiles: true,
        noPromptTemplates: true,
        noThemes: true,
      });
      await resourceLoader.reload();
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        model,
        thinkingLevel: "off",
        modelRuntime,
        resourceLoader,
        sessionManager,
        customTools: tools,
        settingsManager: SettingsManager.inMemory(),
      });
      return session;
    },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch, idleTimeout: 30 });
  afterEach(() => server.stop(true));
  return `http://localhost:${server.port}`;
}

/** The request at `index`; a missing one fails the test. */
export function nth(requests: BrokerRequest[], index: number): BrokerRequest {
  const request = requests.at(index);
  if (!request) throw new Error(`the broker got no request ${index}`);
  return request;
}

/** The image URLs (data: URLs) in each user message the model was sent. */
export function userImages(request: BrokerRequest): string[][] {
  return request.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      Array.isArray(message.content)
        ? message.content.flatMap((part) =>
            part.image_url ? [part.image_url.url] : [],
          )
        : [],
    );
}

/** The text of each user message the model was sent. */
export function userTexts(request: BrokerRequest): string[] {
  return request.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      Array.isArray(message.content)
        ? message.content.map((part) => part.text ?? "").join("")
        : (message.content ?? ""),
    );
}
