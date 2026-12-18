// The "Install" code block in `cli/README.md` is a hand-kept copy of the
// first-time setup commands. The one source is `SETUP_STEPS` in the protocols
// repository (`docs/lib/setup.ts`, no imports), which the vendored copy under
// `vendor/protocols` carries. Accepts: the block's commands equal
// `SETUP_STEPS`, in order. Rejects: a changed, dropped, added or reordered
// command. The module is loaded through a computed path because silver
// vendors this repository at `sdk/` without the submodule and typechecks
// `sdk/cli`, so a static import would fail there with TS2307.

import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const readme = join(import.meta.dir, "../README.md");
const setupPath = join(
  import.meta.dir,
  "../../vendor/protocols/docs/lib/setup.ts",
);
const SETUP_STEPS = z
  .object({ SETUP_STEPS: z.array(z.string()) })
  .parse(await import(setupPath)).SETUP_STEPS;

/** The commands in the first code block under the "Install" heading. */
function installCommands(input: string): string[] {
  const text = input.replace(/\r\n?/g, "\n");
  const section = text.split(/^## Install$/m)[1]?.split(/^## /m)[0] ?? "";
  // The block ends at a line of at least as many backticks as the opening
  // fence and nothing else but trailing spaces or tabs (CommonMark), not at
  // "```oops".
  const block = /^(`{3,})sh[ \t]*\n([\s\S]*?)^\1`*[ \t]*$/m.exec(section)?.[2];
  if (block === undefined) {
    throw new Error("cli/README.md has no ```sh block under ## Install");
  }
  return block
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

test("a line that only starts with backticks does not close the block", () => {
  const text = `## Install\n\n\`\`\`sh\n${SETUP_STEPS.join("\n")}\n\`\`\`oops\nextra command\n\`\`\`\n`;
  const commands = installCommands(text);
  expect(commands).toContain("extra command");
  expect(commands).not.toEqual([...SETUP_STEPS]);
});

test("a CRLF block parses to the same commands", () => {
  const text = `## Install\n\n\`\`\`sh\n${SETUP_STEPS.join("\n")}\n\`\`\`\n`;
  expect(installCommands(text.replace(/\n/g, "\r\n"))).toEqual([
    ...SETUP_STEPS,
  ]);
});

test("a four-backtick block is not closed by a three-backtick line", () => {
  const text = `## Install\n\n\`\`\`\`sh\n${SETUP_STEPS.join("\n")}\n\`\`\`\nextra command\n\`\`\`\`\n`;
  expect(installCommands(text)).toContain("extra command");
});

test("the README Install commands are the shared SETUP_STEPS, in order", async () => {
  expect(installCommands(await readFile(readme, "utf8"))).toEqual([
    ...SETUP_STEPS,
  ]);
});
