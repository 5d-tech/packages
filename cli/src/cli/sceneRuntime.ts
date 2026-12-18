// Host code for scene rendering must stay outside directories the running VM can write.
import { spawnSync } from "node:child_process";
import { access, constants, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readKitVersion } from "./kit";
import { offscreenBackends, type SceneRendererMode } from "./sceneRendererMode";

export const rendererUrl = new URL(
  import.meta.url.endsWith(".ts")
    ? "../../../tools/terminal-scene/renderer.ts"
    : "./scenes/renderer.mjs",
  import.meta.url,
);

// Paths used by the scene loader and the writable-mount check.
const electron =
  process.platform === "darwin"
    ? "Electron.app/Contents/MacOS/Electron"
    : "electron";
const bundledRuntime = join(dirname(fileURLToPath(rendererUrl)), "raw/dist");

/** Return the runtime selected at CLI startup, or the one next to the renderer. */
export function sceneRuntimeDir() {
  return process.env.AEX_SCENE_RUNTIME ?? bundledRuntime;
}

/** Check the host executable without starting Electron or loading a native addon. */
async function hasElectron(dir: string) {
  const path = join(dir, electron);
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * A source build can reuse the kit's Electron and Pixel files. Pin the path
 * before checking project mounts. A guest must never influence a later search.
 */
export async function selectKitSceneRuntime(
  env: NodeJS.ProcessEnv = process.env,
  bundled = bundledRuntime,
) {
  if (
    env.AEX_SCENE_RUNTIME !== undefined ||
    env.SCENE_ELECTRON !== undefined ||
    env.SCENE_CHROMIUM !== undefined ||
    process.platform === "win32"
  )
    return;
  const home = env.AEX_HOME?.trim() || join(homedir(), ".aex");
  if (!isAbsolute(home) || (await hasElectron(bundled))) return;
  const kit = join(home, "aex");
  const runtime = join(kit, "scenes", "raw", "dist");
  if (
    (await hasElectron(runtime)) &&
    (await readKitVersion(home)) &&
    (await stat(join(kit, "aex.mjs")).catch(() => undefined))?.isFile()
  ) {
    env.AEX_SCENE_RUNTIME = runtime;
  }
}

/** Resolve Playwright from the installed renderer, independent of the project and PATH. */
function playwrightDir() {
  return dirname(
    createRequire(rendererUrl).resolve("playwright-core/package.json"),
  );
}

/** Use the pinned Playwright installer for both desktop and terminal scenes. */
export function installSceneBrowser(dryRun: boolean, capturePreview = false) {
  const args = [
    join(playwrightDir(), "cli.js"),
    "install",
    "chromium",
    "--no-remove",
  ];
  if (dryRun) args.push("--dry-run");
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    stdio: dryRun && capturePreview ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      "Chromium installation failed. Check the Playwright output above.",
    );
  return result.stdout;
}

/** Resolve the same executable as the window renderer without starting a browser. */
export async function sceneBrowserPath() {
  if (process.env.SCENE_CHROMIUM) return process.env.SCENE_CHROMIUM;
  const { chromium }: typeof import("playwright-core") = await import(
    pathToFileURL(join(playwrightDir(), "index.mjs")).href
  );
  return chromium.executablePath();
}

/** Include the canonical parent when an optional runtime has not been installed yet. */
async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonical(parent), relative(parent, path));
  }
}

/** Compare path components, including on case-insensitive hosts. */
function contains(parent: string, child: string) {
  if (process.platform === "darwin" || process.platform === "win32") {
    parent = parent.toLowerCase();
    child = child.toLowerCase();
  }
  return (
    child === parent ||
    child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
  );
}

/** Check both directions so mounting just the renderer's native-addon directory also counts. */
export async function writableRuntime(mounts: string[], paths: string[]) {
  for (const path of paths) {
    const absolute = resolve(path);
    for (const location of [absolute, await canonical(absolute)]) {
      const match = mounts.find(
        (mount) => contains(mount, location) || contains(location, mount),
      );
      if (match) return match;
    }
  }
}

/** Snapshot the host loader and browser locations before granting the VM its mounts. */
export async function sceneMountRestriction(
  mounts: string[],
  mode: SceneRendererMode = "auto",
) {
  if (!mounts.length) return;
  const renderer = dirname(fileURLToPath(rendererUrl));
  const loader = createRequire(rendererUrl);
  const paths = [
    renderer,
    ...(loader.resolve.paths("playwright-core") ?? []).map((path) =>
      join(path, "playwright-core"),
    ),
  ];
  const executables = [process.env.SCENE_CHROMIUM];
  const backends = offscreenBackends(mode);
  // Every offscreen backend, and a scene window, runs the Electron runtime.
  if (backends.length || mode === "window") {
    const runtime = sceneRuntimeDir();
    paths.push(
      runtime,
      ...backends.flatMap((backend) =>
        (backend === "pixel" ? ["pixel.cjs", "pixel.node"] : ["shm.node"]).map(
          (name) => join(runtime, name),
        ),
      ),
    );
    executables.push(process.env.SCENE_ELECTRON ?? join(runtime, electron));
  }
  for (const executable of executables) {
    if (!executable) continue;
    paths.push(
      executable.match(/^.*\.app(?=\/Contents\/)/)?.[0] ?? dirname(executable),
    );
    paths.push(executable);
  }
  try {
    paths.push(playwrightDir());
    let mount = await writableRuntime(mounts, paths);
    const blocked = (path: string) =>
      `The VM can write host renderer files under ${path}. Use an aex installation and browser runtime outside the mounted project to open scenes.`;
    if (mount) return blocked(mount);
    if (
      process.env.SCENE_CHROMIUM ||
      mode === "pixel" ||
      (mode === "raw" && backends.length)
    )
      return;
    // Playwright keeps its headless shell alongside its versioned Chromium installation.
    let dir = dirname(await sceneBrowserPath());
    while (dirname(dir) !== dir && !/^chromium-\d+$/.test(basename(dir)))
      dir = dirname(dir);
    if (dirname(dir) === dir)
      return "Could not verify the Chromium installation path for this mounted run.";
    mount = await writableRuntime(mounts, [dirname(dir)]);
    if (mount) return blocked(mount);
  } catch {
    return "Could not verify the scene runtime for this mounted run. Install the renderer outside the mounted project to open scenes.";
  }
}
