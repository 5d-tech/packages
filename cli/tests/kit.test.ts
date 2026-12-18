// The aex kit helpers (src/cli/kit.ts): finding the kit.

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { aexVersionText, findKitRoot } from "../src/cli/kit";
import {
  sceneMountRestriction,
  selectKitSceneRuntime,
} from "../src/cli/sceneRuntime";

let dir: string;

beforeEach(async () => {
  // The real path: aex finds its kit through its own real path.
  dir = await realpath(await mkdtemp(join(tmpdir(), "aex-kit-")));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A kit fixture at `<dir>/kit`, and the path of its running file. */
async function fixtureKit() {
  const kit = join(dir, "kit");
  await mkdir(join(kit, "aex"), { recursive: true });
  await writeFile(join(kit, "aex", "aex.mjs"), "");
  await writeFile(join(kit, "VERSION"), "0.1.0-abc123");
  return { kit, entry: join(kit, "aex", "aex.mjs") };
}

test("the kit is the folder above the running file's real path", async () => {
  const { kit, entry } = await fixtureKit();
  expect(await findKitRoot(entry)).toBe(kit);

  await mkdir(join(dir, "bin"));
  await symlink(entry, join(dir, "bin", "aex"));
  expect(await findKitRoot(join(dir, "bin", "aex"))).toBe(kit);
  expect(await findKitRoot(undefined)).toBeUndefined();
});

test("a running file that is not <kit>/aex/aex.mjs is not in a kit", async () => {
  const { kit } = await fixtureKit();
  await writeFile(join(kit, "aex", "other.mjs"), "");
  expect(await findKitRoot(join(kit, "aex", "other.mjs"))).toBeUndefined();
  expect(await findKitRoot(join(kit, "VERSION"))).toBeUndefined();
});

test("an npm aex is not a kit, whatever AEX_HOME says", async () => {
  const { kit } = await fixtureKit();
  const npm = join(dir, "npm", "lib", "node_modules", "@5d-tech", "aex-cli");
  await mkdir(join(npm, "dist"), { recursive: true });
  await writeFile(join(npm, "dist", "aex.mjs"), "");
  const previous = process.env.AEX_HOME;
  process.env.AEX_HOME = kit;
  try {
    expect(await findKitRoot(join(npm, "dist", "aex.mjs"))).toBeUndefined();
    expect(await aexVersionText("0.1.4", join(npm, "dist", "aex.mjs"))).toBe(
      "0.1.4",
    );
  } finally {
    if (previous === undefined) delete process.env.AEX_HOME;
    else process.env.AEX_HOME = previous;
  }
});

test("a kit's own aex is a kit, with AEX_HOME unset or elsewhere", async () => {
  const { kit, entry } = await fixtureKit();
  const previous = process.env.AEX_HOME;
  try {
    delete process.env.AEX_HOME;
    expect(await findKitRoot(entry)).toBe(kit);
    expect(await aexVersionText("0.1.4", entry)).toBe(
      "0.1.4 (aex kit 0.1.0-abc123)",
    );
    process.env.AEX_HOME = join(dir, "elsewhere");
    expect(await findKitRoot(entry)).toBe(kit);
    expect(await aexVersionText("0.1.4", entry)).toBe(
      "0.1.4 (aex kit 0.1.0-abc123)",
    );
  } finally {
    if (previous === undefined) delete process.env.AEX_HOME;
    else process.env.AEX_HOME = previous;
  }
});

test("aex run from a checkout is not in a kit", async () => {
  await mkdir(join(dir, "cli"));
  await writeFile(join(dir, "cli", "index.ts"), "");
  expect(await findKitRoot(join(dir, "cli", "index.ts"))).toBeUndefined();
});

/** Make a kit layout with a stand-in executable. No GUI is needed in CI. */
async function sceneKit() {
  const home = join(dir, "kit");
  const runtime = join(home, "aex/scenes/raw/dist");
  const path =
    process.platform === "darwin"
      ? "Electron.app/Contents/MacOS/Electron"
      : "electron";
  const binary = join(runtime, path);
  await mkdir(dirname(binary), { recursive: true });
  await writeFile(binary, "", { mode: 0o755 });
  return { home, runtime, binary, bundled: join(dir, "checkout/raw/dist") };
}

test.skipIf(process.platform === "win32")(
  "only a complete installed kit can supply a missing runtime, after explicit choices",
  async () => {
    const { home, runtime, binary, bundled } = await sceneKit();
    const env: NodeJS.ProcessEnv = { AEX_HOME: home };
    await selectKitSceneRuntime(env, bundled);
    expect(env.AEX_SCENE_RUNTIME).toBeUndefined();
    await writeFile(join(home, "aex/aex.mjs"), "");
    await writeFile(join(home, "VERSION"), "bad version");
    await selectKitSceneRuntime(env, bundled);
    expect(env.AEX_SCENE_RUNTIME).toBeUndefined();
    await writeFile(join(home, "VERSION"), "0.1.0-abc123");
    for (const name of [
      "AEX_SCENE_RUNTIME",
      "SCENE_ELECTRON",
      "SCENE_CHROMIUM",
    ]) {
      const configured: NodeJS.ProcessEnv = { ...env, [name]: "/explicit" };
      await selectKitSceneRuntime(configured, bundled);
      expect(configured).toEqual({ ...env, [name]: "/explicit" });
    }
    await selectKitSceneRuntime(env, runtime);
    expect(env.AEX_SCENE_RUNTIME).toBeUndefined();
    await selectKitSceneRuntime(env, bundled);
    expect(env.AEX_SCENE_RUNTIME).toBe(runtime);
    await rm(binary);
    const missing: NodeJS.ProcessEnv = { AEX_HOME: home };
    await selectKitSceneRuntime(missing, bundled);
    expect(missing.AEX_SCENE_RUNTIME).toBeUndefined();
  },
);

test.skipIf(process.platform === "win32")(
  "the discovered kit is protected from writable mounts in window and Pixel modes",
  async () => {
    const { home, runtime, bundled } = await sceneKit();
    await writeFile(join(home, "aex/aex.mjs"), "");
    await writeFile(join(home, "VERSION"), "0.1.0-abc123");
    const env: NodeJS.ProcessEnv = { AEX_HOME: home };
    await selectKitSceneRuntime(env, bundled);
    if (!env.AEX_SCENE_RUNTIME) throw new Error("Missing test runtime");
    const previous = process.env.AEX_SCENE_RUNTIME;
    try {
      process.env.AEX_SCENE_RUNTIME = env.AEX_SCENE_RUNTIME;
      for (const mode of ["auto", "window", "pixel"] as const) {
        expect(await sceneMountRestriction([runtime], mode)).toContain(
          "VM can write host renderer files",
        );
      }
    } finally {
      if (previous === undefined) delete process.env.AEX_SCENE_RUNTIME;
      else process.env.AEX_SCENE_RUNTIME = previous;
    }
  },
);
