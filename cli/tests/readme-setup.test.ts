// The "Install" code block in `cli/README.md` is a hand-kept copy of the
// first-time setup commands. The one source is `SETUP_STEPS` in the protocols
// repository (`docs/lib/setup.ts`, no imports), which the vendored copy under
// `vendor/protocols` carries. Accepts: the block's commands equal
// `SETUP_STEPS`, in order. Rejects: a changed, dropped, added or reordered
// command.

import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SETUP_STEPS } from "../../vendor/protocols/docs/lib/setup";

const readme = join(import.meta.dir, "../README.md");

/** The commands in the first code block under the "Install" heading. */
function installCommands(text: string): string[] {
  const section = text.split(/^## Install$/m)[1]?.split(/^## /m)[0] ?? "";
  const block = /```sh\n([\s\S]*?)```/.exec(section)?.[1];
  if (block === undefined) {
    throw new Error("cli/README.md has no ```sh block under ## Install");
  }
  return block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

test("the README Install commands are the shared SETUP_STEPS, in order", async () => {
  expect(installCommands(await readFile(readme, "utf8"))).toEqual([
    ...SETUP_STEPS,
  ]);
});
