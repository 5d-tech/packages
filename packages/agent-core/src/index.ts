// @5d-tech/agent-core: shared code for agents that run their own entrypoint
// (every axe agent does). Such an agent is built on the
// TypeScript Portal SDK; this kit has what sits beside it:
// untrusted-JSON readers, the chat-completions call (with model aliases),
// the SystemOne decision call, the runtime's MCP client and `rt://info`, the
// show_tools / use_tool round, and the session's files folder (FILES_ROOT) as
// a file store. Each agent keeps its own tools, prompt, and scene.

export { agrtPublish, agrtPull, agrtSync } from "./agrt-files.ts";
export {
  AGRT_PROFILE,
  cardFromManifest,
  isPicProfile,
  type ManifestCard,
  PIC_PROFILE,
  readManifestCard,
} from "./card.ts";
export {
  ARTIFACTS_ROOT_ENV,
  DEFAULT_FILE_WAIT_MS,
  FILES_ROOT_ENV,
  type FileWaitOptions,
  filesRootFrom,
  hashFile,
  readSessionFile,
  sessionFilePath,
  waitForSessionFile,
} from "./files.ts";
export { FilesRootStore, type FilesRootStoreOptions } from "./files-store.ts";
export {
  IMAGE_ROUTES,
  type ImageAccess,
  type ImageRequest,
  ImageRequestError,
  type ImageRequestOptions,
  type ImageRoute,
  imageAccessFrom,
  imageMediaType,
  type MadeImage,
  type MadeImages,
  requestImages,
} from "./images.ts";
export { clip, isRecord, readNumber, readString } from "./json.ts";
export {
  aliasModelsFromManifest,
  type ChatMessage,
  type CompletionOptions,
  echoOf,
  firstChoice,
  type ModelAccess,
  type ModelAliasTable,
  type ModelFetcher,
  modelAccessFrom,
  modelFaultMessage,
  type PendingToolCall,
  pendingToolCalls,
  postChatCompletion,
  toolArguments,
  withModelAlias,
} from "./model.ts";
export { picAccessFrom } from "./pic-env.ts";
export {
  type FileAnnouncer,
  followPublishSpool,
  type PublishedFile,
  type PublishSpoolFollower,
  type PublishSpoolOptions,
  parsePublishedFile,
  parseSpoolLine,
} from "./publish-spool.ts";
export {
  type PicInfo,
  picInfoFrom,
  ResourcePendingError,
  type RuntimeInfo,
  type RuntimeModel,
  type RuntimeModels,
  type RuntimeNetwork,
  type RuntimeRequestSchemas,
  type RuntimeWebGrants,
  readPicInfo,
  readRuntimeInfo,
  readRuntimeResource,
  runtimeInfoFrom,
} from "./runtime-info.ts";
export {
  type ApprovalWaitPolicy,
  createRuntimeRound,
  DEFAULT_APPROVAL_WAIT,
  type RuntimeRound,
  type RuntimeRoundOptions,
  runtimeToolDefinitions,
  type TurnVoice,
  untrustedText,
} from "./runtime-round.ts";
export {
  type ApprovalWait,
  approvalBlockBody,
  approvalWaitOf,
  createRuntimeTools,
  type RuntimeAccess,
  type RuntimeAudio,
  type RuntimeBlobResource,
  type RuntimeFetcher,
  type RuntimeImage,
  type RuntimeTool,
  type RuntimeToolOutcome,
  type RuntimeTools,
  resumableOutcome,
  runtimeAccessFrom,
  runtimeMeta,
} from "./runtime-tools.ts";
export {
  runtimeVersionAtLeast,
  runtimeVersionFrom,
} from "./runtime-version.ts";
export {
  type AnyCallDef,
  BACKGROUND_TIMEOUT_MS,
  createSceneKit,
  defineCall,
  READY_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  type RequestOptions,
  type SceneAsk,
  type SceneBackgroundKit,
  type SceneCall,
  type SceneCallDef,
  type SceneCallTools,
  type SceneKit,
  type SceneKitCore,
  type SceneKitOptions,
  type SceneMessage,
  type SceneServer,
  sceneKitContract,
  sceneKitHtml,
  sceneKitTypes,
  sceneModelText,
} from "./scene-app.ts";
export {
  joinWav,
  languageMeets,
  type MadeSpeech,
  requestSpeech,
  SPEECH_ROUTE,
  type SpeechAccess,
  type SpeechLimits,
  SpeechRequestError,
  type SpeechRequestOptions,
  type SpokenWord,
  speechAccessFrom,
  speechLimits,
  splitSpeechInput,
  voiceFor,
  type WavFormat,
  wavFormat,
} from "./speech.ts";
export {
  decide,
  type SystemOneAccess,
  type SystemOneAnswer,
  type SystemOneDecision,
  type SystemOneOptions,
  type SystemOneProbabilities,
  type SystemOneQuestion,
  type SystemOneRequest,
  systemOneAccessFrom,
} from "./systemone.ts";
export {
  completeWithToolRounds,
  type ToolRoundReply,
  type ToolRoundsOptions,
} from "./tool-rounds.ts";
export { type MessageWriter, say, stopOnSignals } from "./turn.ts";
