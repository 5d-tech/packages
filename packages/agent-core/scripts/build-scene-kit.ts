// Builds the kit script that `sceneApp` adds to a scene's HTML
// (src/scene/install.ts) into src/scene/scene-kit-source.ts. Run it after a
// change under src/scene/: `bun run build:scene-kit`. A test checks that
// the file is up to date.

import { writeFileSync } from "node:fs";
import { sceneKitBundle } from "./scene-kit-bundle.ts";

const out = new URL("../src/scene/scene-kit-source.ts", import.meta.url);
writeFileSync(out, await sceneKitBundle());
console.log(`wrote ${out.pathname}`);
