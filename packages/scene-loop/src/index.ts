// @5d-tech/scene-loop: a scene app as an event loop (a spike; see
// plans/2026-11-04-scene-app-loop.md and this package's README).

export {
  type App,
  BUILT_IN,
  defineWorker,
  mismatch,
  sceneApp,
} from "./app.ts";
export { explain } from "./explain.ts";
export {
  type Clock,
  type Host,
  LoopEngine,
  SCENE_CHANGED,
  type ShellAccess,
  systemClock,
  type TurnInput,
  toolName,
  type Voice,
} from "./loop.ts";
export {
  type EnvModelsOptions,
  envModels,
  type Models,
  type RawAnswer,
} from "./models.ts";
export {
  defineModule,
  type ModuleDef,
  type ModuleParts,
  type SceneModule,
} from "./module.ts";
export {
  conversation,
  isResumeTrigger,
  type ServeOptions,
  serveApp,
} from "./serve.ts";
export { EVENT_MARKER, type Marked, markedEvent } from "./shell.ts";
export type {
  Answer,
  Answers,
  AppDef,
  EventContext,
  EventDef,
  ForModel,
  Loop,
  ModelReply,
  Origin,
  Question,
  Questions,
  Reply,
  Scope,
  StateDef,
  Target,
  Task,
  TaskRuntime,
  TimerSpec,
  TurnOptions,
  TurnRun,
  TurnsDef,
  ViewDef,
  Worker,
} from "./types.ts";
