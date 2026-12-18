// Builds the Node entry of the CLI: index.ts and everything it imports,
// bundled into dist/aex.mjs with a `#!/usr/bin/env node` shebang. That file is
// the package's `bin`.
//
// This runs under Bun (the repo's toolchain); only its output runs under
// Node. It is a script rather than a `bun build` command line because one
// import needs a resolver plugin, which the CLI flags cannot express:
//   - `microsandbox` stays external. It loads a native N-API addon through a
//     relative require that must resolve inside a real node_modules.
//   - `react-devtools-core` resolves to a no-op stub (see the stub's header).
//     Marked external instead, Bun hoists it to a static import at the top of
//     the bundle and every command fails at startup without the package.
// React and Ink for `aex chat` are inlined. The scene renderer keeps
// playwright-core external so `aex scenes install` uses its pinned installer.

import { existsSync } from "node:fs";
import { chmod, copyFile, cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { appleAssets } from "../src/cli/appleAssets";

const cliDir = join(import.meta.dir, "..");
const outfile = join(cliDir, "dist", "aex.mjs");

const result = await Bun.build({
  entrypoints: [join(cliDir, "index.ts")],
  outdir: join(cliDir, "dist"),
  naming: "aex.mjs",
  target: "node",
  format: "esm",
  banner: "#!/usr/bin/env node",
  external: ["microsandbox"],
  plugins: [
    {
      name: "apple-vm-setup",
      setup(build) {
        build.onLoad({ filter: /appleAssets\.ts$/ }, async () => ({
          contents:
            "export async function appleAssets(){return " +
            JSON.stringify(await appleAssets()) +
            "}",
          loader: "js",
        }));
      },
    },
    {
      name: "stub-react-devtools-core",
      setup(build) {
        build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
          path: join(import.meta.dir, "stubs", "react-devtools-core.ts"),
        }));
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
await chmod(outfile, 0o755);
const bytes = Bun.file(outfile).size;
console.log(`built ${outfile} (${(bytes / 1024 / 1024).toFixed(2)} MB)`);

// Ship the preview separately: text-only commands never import the browser driver.
const scenes = join(cliDir, "dist/scenes");
const raw = join(cliDir, "../tools/terminal-scene/raw");
await mkdir(join(scenes, "raw"), { recursive: true });
await mkdir(join(scenes, "raw/presenter"), { recursive: true });
const renderer = await Bun.build({
  entrypoints: [join(cliDir, "../tools/terminal-scene/renderer.ts")],
  outdir: scenes,
  naming: "renderer.mjs",
  format: "esm",
  target: "node",
  external: ["playwright-core"],
});
if (!renderer.success)
  throw new AggregateError(renderer.logs, "Could not build the scene renderer");
await Promise.all([
  copyFile(
    join(cliDir, "../tools/terminal-scene/scenePage.js"),
    join(scenes, "host.js"),
  ),
  ...[
    "main.cjs",
    "build.sh",
    "shm.c",
    "build-pixel.sh",
    "pixel.cjs",
    "presenter/package.json",
    "presenter/bun.lock",
    "presenter/LICENSE.pixel",
  ].map((name) => copyFile(join(raw, name), join(scenes, "raw", name))),
]);

// `aex skills install` links this copy for people who installed from npm.
// Clear the old copy first, so a file deleted upstream does not linger.
// A checkout that carries this repository without its submodule (a git
// subtree keeps vendor/protocols empty) builds without the skill;
// scripts/pack-aex.mjs refuses to pack that build for npm.
const skillSource = join(
  cliDir,
  "../vendor/protocols/.agents/skills/build-agent",
);
const skillOut = join(cliDir, "dist/skills/build-agent");
await rm(skillOut, { recursive: true, force: true });
if (existsSync(join(skillSource, "SKILL.md"))) {
  await cp(skillSource, skillOut, { recursive: true });
} else {
  console.warn(
    "vendor/protocols is not checked out: built without the build-agent skill",
  );
}
