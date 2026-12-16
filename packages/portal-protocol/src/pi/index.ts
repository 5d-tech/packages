// @portal-protocol/core/pi: serves a Pi agent (`@earendil-works/pi-coding-agent`)
// over Portal. Pi owns the agent; this package maps Portal sessions,
// turns and the event log onto Pi sessions.

export {
  afterCheckpoint,
  type CheckpointWrite,
  newestCheckpoint,
  type RestoredCheckpoint,
} from "./checkpoint.ts";
export {
  filesRootPath,
  fileTools,
  openFileInside,
  publishFromRoot,
} from "./file-tools.ts";
export {
  attachedFileNote,
  attachmentNotes,
  IMAGE_INPUT_TYPES,
  imageNotShownNote,
  type LocalFileLookup,
  MAX_IMAGE_INPUT_BYTES,
  type PromptImages,
  promptFiles,
  promptImages,
  type SessionFileLookup,
  type SessionFileReader,
  textFileReferences,
  transcriptFileNote,
  withTextImageAttachments,
} from "./files.ts";
export { type HistoryOptions, sessionFromHistory } from "./history.ts";
export {
  interactionTools,
  MAX_ASK_OPTION_CHARS,
  MAX_ASK_OPTIONS,
  MAX_ASK_QUESTIONS,
  MAX_TURN_ARTIFACTS,
} from "./interaction.ts";
export {
  fileReferences,
  htmlFenceCards,
  type NamedFile,
  namedFiles,
  withoutCode,
} from "./references.ts";
export {
  HTML_INPUT_TOOLS,
  MAX_TURN_CARDS,
  SceneSlot,
  sceneTools,
  type TurnOutcome,
} from "./scenes.ts";
export {
  type CheckpointRequest,
  createPiAgentServer,
  type OwnInput,
  type PiAgentServer,
  type PiAgentServerOptions,
  type PiSessionRequest,
} from "./server.ts";
export {
  interruptedQuestionNote,
  isScheduled,
  QUESTION_INTERRUPTED,
  restoredQuestion,
  SCHEDULED_TURN_INSTRUCTIONS,
  type SenderNoteOptions,
  senderNote,
  triggerTools,
  turnSender,
} from "./triggers.ts";
export { type BlockOf, runTurn, type ToolBlock } from "./turn.ts";
