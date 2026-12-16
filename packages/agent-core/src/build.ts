// Bundles a Pi agent's entrypoint into one file with Bun, so that Pi can
// still resize images in the sandbox.
//
// Pi resizes images with Photon (@silvia-odwyer/photon-node). Its CommonJS
// entry reads `photon_rs_bg.wasm` from its own `__dirname`, and Bun's bundler
// bakes that in as the build machine's path. In the sandbox that path does
// not exist and the wasm is not in the agent file, so Pi cannot resize, and
// every image over its limits (any 2x screenshot wider than 2000 px) reaches
// the model as "[Image omitted: could not be resized below the inline image
// size limit.]". `bundlePiAgent` makes Photon read the wasm from beside the
// bundle file and copies it there.
//
// Bun only: a build script runs it with `bun`. The agent file must admit the
// wasm (`dist/**`, or `dist/photon_rs_bg.wasm` by name).

import { copyFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

/** The file name Photon reads, beside the bundle. */
export const PHOTON_WASM = "photon_rs_bg.wasm";
/** The QuickJS wasm file codemode reads, beside the bundle. */
export const QUICKJS_WASM = "quickjs.wasm";
/** The worker script codemode spawns, beside the bundle. */
export const CODEMODE_WORKER = "worker.js";

/** The line in photon_rs.js that reads the wasm. */
const WASM_READ = "require('path').join(__dirname, 'photon_rs_bg.wasm')";
/** The same read, from the folder of the bundle file that runs. */
const WASM_READ_BESIDE_BUNDLE =
  "require('path').join(require('path').dirname(require('url').fileURLToPath(import.meta.url)), 'photon_rs_bg.wasm')";
/** The line in pi-coding-agent's config.js that resolves QuickJS wasm. */
const QUICKJS_WASM_READ =
  'createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm")';
/** The same read, from the folder of the bundle file that runs. */
const QUICKJS_WASM_BESIDE_BUNDLE =
  'join(dirname(fileURLToPath(import.meta.url)), "quickjs.wasm")';

/** What `photonWasmBesideBundle` gives a build. */
export type PhotonBuildPart = {
  /** Points Photon at a wasm beside the bundle. */
  plugin: Bun.BunPlugin;
  /** Copies the wasm into the bundle's output folder. Throws when the build
   * did not include Photon, so a change in Pi cannot drop it unseen. */
  copyTo: (outdir: string) => void;
};

/** The Photon plugin and wasm copy for a custom `Bun.build`. Most agents
 * call `bundlePiAgent` instead. */
export function photonWasmBesideBundle(): PhotonBuildPart {
  let wasm: string | undefined;
  return {
    plugin: {
      name: "photon-wasm-beside-bundle",
      setup(build) {
        build.onLoad(
          { filter: /photon-node[\\/]photon_rs\.js$/ },
          ({ path }) => {
            const source = readFileSync(path, "utf8");
            if (!source.includes(WASM_READ))
              throw new Error(
                `photon-node changed how it reads its wasm: ${path}`,
              );
            wasm = join(dirname(path), PHOTON_WASM);
            return {
              contents: source.replace(WASM_READ, WASM_READ_BESIDE_BUNDLE),
              loader: "js",
            };
          },
        );
      },
    },
    copyTo(outdir) {
      if (wasm === undefined)
        throw new Error("the bundle does not include photon-node");
      copyFileSync(wasm, join(outdir, PHOTON_WASM));
    },
  };
}

/** What `codemodeAssetsBesideBundle` gives a build. */
export type CodemodeBuildPart = {
  /** Points pi-coding-agent at `quickjs.wasm` beside the bundle and detects
   * whether `@earendil-works/pi-codemode` is part of the bundle. */
  plugin: Bun.BunPlugin;
  /** Copies `quickjs.wasm` and bundles `worker.js` into `outdir` when the
   * bundle included `@earendil-works/pi-codemode`. Does nothing otherwise. */
  emitTo: (outdir: string) => Promise<void>;
};

/** The codemode plugin and asset emitter for a custom `Bun.build`. Most agents
 * call `bundlePiAgent` instead. */
export function codemodeAssetsBesideBundle(): CodemodeBuildPart {
  let configPath: string | undefined;
  let codemodeHostPath: string | undefined;
  return {
    plugin: {
      name: "codemode-assets-beside-bundle",
      setup(build) {
        build.onLoad(
          { filter: /pi-coding-agent[\\/]dist[\\/]config\.js$/ },
          ({ path }) => {
            const source = readFileSync(path, "utf8");
            if (!source.includes(QUICKJS_WASM_READ)) return undefined;
            configPath = path;
            return {
              contents: source.replace(
                QUICKJS_WASM_READ,
                QUICKJS_WASM_BESIDE_BUNDLE,
              ),
              loader: "js",
            };
          },
        );
        build.onLoad(
          { filter: /pi-codemode[\\/]dist[\\/]runtime[\\/]host\.js$/ },
          ({ path }) => {
            codemodeHostPath = path;
            return undefined;
          },
        );
      },
    },
    async emitTo(outdir) {
      if (codemodeHostPath === undefined) return;
      if (configPath === undefined) {
        throw new Error(
          "the bundle includes pi-codemode, but pi-coding-agent/dist/config.js did not match the expected QuickJS wasm lookup",
        );
      }
      const wasmPath = createRequire(configPath).resolve(
        "quickjs-wasi/quickjs.wasm",
      );
      copyFileSync(wasmPath, join(outdir, QUICKJS_WASM));
      const workerEntry = join(dirname(codemodeHostPath), "worker.js");
      const builtWorker = await Bun.build({
        entrypoints: [workerEntry],
        target: "bun",
        outdir,
        naming: CODEMODE_WORKER,
      });
      if (!builtWorker.success) {
        throw new AggregateError(
          builtWorker.logs,
          `bundling codemode worker ${workerEntry} failed`,
        );
      }
    },
  };
}

/** Where `bundlePiAgent` reads and writes. */
export type BundlePiAgentOptions = {
  /** The agent's server entrypoint, such as `src/server.ts`. */
  entrypoint: string;
  /** The output folder, such as `dist`. The wasm goes here too. */
  outdir: string;
  /** The bundle's file name. Default: `agent.js`. */
  naming?: string;
};

/**
 * Bundles a Pi agent for `bun` (`target: "bun"`) into `outdir`, with
 * Photon's wasm beside it (and codemode's `worker.js` and `quickjs.wasm` when
 * codemode is included). Throws with the bundler's messages when the build
 * fails.
 */
export async function bundlePiAgent(
  options: BundlePiAgentOptions,
): Promise<Bun.BuildOutput> {
  const photon = photonWasmBesideBundle();
  const codemode = codemodeAssetsBesideBundle();
  const built = await Bun.build({
    entrypoints: [options.entrypoint],
    target: "bun",
    outdir: options.outdir,
    naming: options.naming ?? "agent.js",
    plugins: [photon.plugin, codemode.plugin],
  });
  if (!built.success)
    throw new AggregateError(
      built.logs,
      `bundling ${options.entrypoint} failed`,
    );
  photon.copyTo(options.outdir);
  await codemode.emitTo(options.outdir);
  return built;
}
