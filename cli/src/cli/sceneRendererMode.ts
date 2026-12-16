// Shared selection order for launching scene renderers and checking writable VM mounts.
export const SCENE_RENDERER_MODES = [
  "auto",
  "raw",
  "png",
  "pixel",
  "window",
] as const;
export type SceneRendererMode = (typeof SCENE_RENDERER_MODES)[number];

/** Narrows a typed renderer name, or returns undefined for an unknown one. */
export function sceneRendererMode(
  value: string | undefined,
): SceneRendererMode | undefined {
  return SCENE_RENDERER_MODES.find((mode) => mode === value);
}

/** True where aex can open a desktop window: not over SSH, and on Linux
 * only with a display server. */
export function canOpenWindow(env = process.env, platform = process.platform) {
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  return platform !== "linux" || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/** Electron backends to try before Chromium PNG, in launch order. */
export function offscreenBackends(
  mode: SceneRendererMode,
  env = process.env,
  platform = process.platform,
): ("pixel" | "raw")[] {
  const local = !env.SSH_CONNECTION && !env.SSH_TTY;
  if (mode === "pixel") return ["pixel"];
  if (mode === "window") return [];
  if (mode === "raw") return local ? ["raw"] : [];
  if (mode === "png" || (platform !== "darwin" && platform !== "linux"))
    return [];
  return local && platform === "darwin" && env.REX_BLOCK
    ? ["pixel", "raw"]
    : ["pixel"];
}
