// The entrypoint tests/build.test.ts bundles: resizes the PNG named on the
// command line with Pi's resizer and prints the result as JSON.

import { readFileSync } from "node:fs";
import { resizeImage } from "@earendil-works/pi-coding-agent";

const path = process.argv[2];
if (!path) throw new Error("usage: resize-image <png>");
const resized = await resizeImage(
  new Uint8Array(readFileSync(path)),
  "image/png",
);
console.log(
  JSON.stringify(
    resized ? { width: resized.width, height: resized.height } : null,
  ),
);
