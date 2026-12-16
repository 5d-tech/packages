// @5d-tech/agent-core/pi: the agrt runtime for a Pi agent
// (`@earendil-works/pi-coding-agent`). Model access becomes a Pi model
// provider, and the runtime's tools become a Pi MCP server. An agent is an
// assembly (`createAxeAgent`): its prompt and runtime, and the modules it
// picks. It is served over Portal with `@portal-protocol/core/pi`.

export { SCENE_KIT_SOURCE } from "../scene/scene-kit-source.ts";
export {
  BACKGROUND_TIMEOUT_MS,
  defineCall,
  type RequestOptions,
  type SceneAsk,
  type SceneBackgroundKit,
  type SceneCall,
  type SceneCallDef,
  type SceneCallTools,
  type SceneKit,
  type SceneMessage,
  sceneKitContract,
  sceneKitHtml,
  sceneKitTypes,
  sceneModelText,
} from "../scene-app.ts";
export {
  type AxeAgentOptions,
  type AxeModule,
  createAxeAgent,
  type ModuleSession,
  type ModuleSessionRequest,
} from "./agent.ts";
export {
  ApprovalWatcher,
  continuationText,
  DEFAULT_APPROVAL_POLL_MS,
  parkedCalls,
  withDecided,
} from "./approvals.ts";
export {
  type ContextOptions,
  context,
  encodeValue,
  type Folders,
  memoriesText,
  type PromptFileOptions,
  promptFiles,
  recallQuery,
  STANDING_MEMORY_QUERY,
  userSummaryText,
  workspaceText,
} from "./context.ts";
export { type DecisionAlias, decideTool, questionsFrom } from "./decide.ts";
export {
  type GenerateImageOptions,
  generateImageTools,
  type ImageAlias,
  type ImageCall,
  type ImageTurn,
  type ImageTurnSource,
  imageAliasesFrom,
  imageInputFile,
  imageRequestBody,
  imageRequestKey,
  imageSaveBase,
  imageSavedAt,
  imageSavePaths,
  imageToolParameters,
} from "./generate-image.ts";
export {
  budgets,
  budgetsOf,
  type CodemodeOptions,
  codemode,
  compaction,
  DEFAULT_MAX_STEPS,
  type FilesOptions,
  files,
  interaction,
  type ModelsOptions,
  modelFacts,
  models,
  type RuntimeToolsOptions,
  redaction,
  runtimeTools,
  streamRetry,
  type TurnBudgets,
  triggers,
  webFetch,
} from "./modules.ts";
export {
  connectPiRuntime,
  PI_PROVIDER_ID,
  type PiRuntime,
  refreshPiModel,
  type Sampling,
} from "./runtime.ts";
export {
  approvalOf,
  type PendingApproval,
  RuntimeToolsTransport,
  runtimeMcpExtensions,
} from "./runtime-mcp.ts";
export { type SceneAppOptions, sceneApp } from "./scene-app.ts";
export { brokerStreamRetry, relabelCutOffStream } from "./stream-retry.ts";
export { htmlToMarkdown, refusedUrl, webFetchTool } from "./web-fetch.ts";
