// The scene's side of a scene kit (plans/2026-11-03-scenes-poc.md), for a
// bundled scene that imports it. A scene that is one HTML document gets the
// same kit from `sceneApp` as `window.kit`.

export {
  FILE_RETRY_MS,
  FILE_STATE_ATTRIBUTE,
  retrySessionFiles,
} from "./file-retry.ts";
export {
  createKit,
  type Job,
  type Kit,
  type KitContract,
  type KitOptions,
  type SceneEvent,
  type SceneHost,
  type SceneStatus,
  type SendOptions,
} from "./kit.ts";
export { type Schema, schemaError, schemaType } from "./schema.ts";
export { JOB_STATUSES, type JobStatus, KIT, type PatchOp } from "./wire.ts";
