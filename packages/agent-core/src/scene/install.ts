// The entry of the kit script that `sceneApp` adds to a scene: it reads the
// contract the script before it set, and defines `window.kit`, which tries
// again the session files that fail to load (file-retry.ts).

import {
  createKit,
  type Kit,
  type KitContract,
  type SceneHost,
} from "./kit.ts";

declare global {
  interface Window {
    scene: SceneHost;
    kit: Kit;
    __sceneKitContract?: KitContract;
  }
}

window.kit = Object.freeze(
  createKit(window.scene, window.__sceneKitContract ?? {}),
);
