// `aex upgrade` (src/cli/upgrade.ts), in process. On a kit it returns the
// steps to switch to npm; on an npm install it returns the npm update line.
// The running file decides which: `entry` is `<kit>/aex/aex.mjs` for a kit,
// and AEX_HOME never makes an aex a kit. The same text through a real
// process, and that nothing is requested, is in kit-notice.test.ts.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  kitSwitchMessage,
  NPM_UPDATE_MESSAGE,
  runUpgrade,
} from "../src/cli/upgrade";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aex-upgrade-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A kit's running file, `<dir>/kit/aex/aex.mjs`. */
async function kitEntry(): Promise<string> {
  const entry = join(dir, "kit", "aex", "aex.mjs");
  await mkdir(join(dir, "kit", "aex"), { recursive: true });
  await writeFile(entry, "");
  return entry;
}

/** An npm install's running file: no kit around it. */
async function npmEntry(): Promise<string> {
  const entry = join(dir, "npm", "dist", "aex.mjs");
  await mkdir(join(dir, "npm", "dist"), { recursive: true });
  await writeFile(entry, "");
  return entry;
}

const HINT =
  "  first remove the aex command you start the kit with (a link or wrapper script)";

/** The approved switch text; `rmLine` is the hint line when aex was not started from a link. */
function switchText(rmLine: string): string {
  return [
    "the aex kit is deprecated. to switch to npm, run:",
    "",
    rmLine,
    "  npm install --global @5d-tech/aex-cli",
    "",
    "then open a new terminal and run:",
    "",
    "  aex skills install",
    "",
    "your login, settings and sessions carry over.",
    "keep ~/.aex: aex keeps your sessions and local memory there.",
  ].join("\n");
}

describe("on a kit", () => {
  test("started from a link, prints the steps with rm of that link first", async () => {
    const entry = await kitEntry();
    const link = join(dir, "bin", "aex");
    await mkdir(join(dir, "bin"));
    await symlink(entry, link);
    const result = await runUpgrade({ entry: link, home: dir });
    expect(result).toEqual({
      status: "kit",
      message: switchText("  rm ~/bin/aex"),
    });
  });

  test("started as the kit's own aex.mjs, prints the hint instead of rm so it cannot delete the entry file", async () => {
    const entry = await kitEntry();
    const result = await runUpgrade({ entry, home: "/home/ada" });
    expect(result).toEqual({ status: "kit", message: switchText(HINT) });
    expect(result.status === "kit" && result.message).not.toContain("rm ");
  });

  test.each([
    ["a space", "/home/ada/my bin/aex", "  rm ~/'my bin/aex'"],
    ["a quote", "/home/ada/it's/aex", "  rm ~/'it'\\''s/aex'"],
    ["a dollar sign", "/home/ada/$bin/aex", "  rm ~/'$bin/aex'"],
    [
      "only safe characters",
      "/home/ada/.local/bin/aex",
      "  rm ~/.local/bin/aex",
    ],
    ["a space outside home", "/opt/my bin/aex", "  rm '/opt/my bin/aex'"],
  ])("quotes the rm path with %s", (_, link, rmLine) => {
    expect(kitSwitchMessage(link, { home: "/home/ada" })).toBe(
      switchText(rmLine),
    );
  });

  test.each([
    "/home/ada/.local/bin/aex",
    "/home/ada/my bin/aex",
    "/home/ada/it's/aex",
    "/home/ada/$HOME `id` !x */aex",
    "/home/ada/new\nline/aex",
    "/home/ada/~x/aex",
    "/opt/o'k $x/aex",
  ])("the rm word for %j names that path in sh", (link) => {
    const line =
      kitSwitchMessage(link, { home: "/home/ada" }).split(
        "\n  npm install",
      )[0] ?? "";
    const word = line.slice(line.indexOf("  rm ") + "  rm ".length);
    const shell = Bun.spawnSync(["sh", "-c", `printf %s ${word}`], {
      env: { HOME: "/home/ada", PATH: process.env.PATH ?? "" },
    });
    expect(shell.stdout.toString()).toBe(link);
  });

  test("shows the home folder as ~", () => {
    expect(
      kitSwitchMessage("/home/ada/.local/bin/aex", { home: "/home/ada" }),
    ).toBe(switchText("  rm ~/.local/bin/aex"));
    // A sibling folder with the same prefix is not the home folder.
    expect(kitSwitchMessage("/home/adam/aex", { home: "/home/ada" })).toContain(
      "rm /home/adam/aex\n",
    );
  });
});

describe("on npm", () => {
  test.each([
    ["unset", undefined],
    ["blank", "  "],
    ["a missing folder", "missing"],
    ["a kit folder", "kit"],
  ])("an npm aex with AEX_HOME %s is told how to update with npm", async (_, name) => {
    await kitEntry();
    const previous = process.env.AEX_HOME;
    if (name === undefined) delete process.env.AEX_HOME;
    else process.env.AEX_HOME = name.trim() ? join(dir, name) : name;
    try {
      expect(await runUpgrade({ entry: await npmEntry() })).toEqual({
        status: "no-kit",
      });
    } finally {
      if (previous === undefined) delete process.env.AEX_HOME;
      else process.env.AEX_HOME = previous;
    }
    expect(NPM_UPDATE_MESSAGE).toBe(
      "this aex was installed with npm. to update it, run:\n  npm install --global @5d-tech/aex-cli@latest",
    );
  });
});
