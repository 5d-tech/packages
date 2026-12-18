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

describe("on a kit", () => {
  test("prints the steps to switch to npm, with the link to remove", async () => {
    const entry = await kitEntry();
    const result = await runUpgrade({ entry, home: "/home/ada" });
    expect(result).toEqual({
      status: "kit",
      message: [
        "the aex kit is deprecated. to switch to npm, run:",
        "  npm i -g @5d-tech/aex-cli",
        `  rm ${entry}`,
        "",
        "your login and sessions carry over",
      ].join("\n"),
    });
  });

  test("the link is the path aex started from, not the kit's file", async () => {
    const entry = await kitEntry();
    const link = join(dir, "bin", "aex");
    await mkdir(join(dir, "bin"));
    await symlink(entry, link);
    const result = await runUpgrade({ entry: link, home: "/home/ada" });
    expect(result).toMatchObject({ status: "kit" });
    expect(result.status === "kit" && result.message).toContain(`rm ${link}\n`);
  });

  test("shows the home folder as ~", () => {
    expect(kitSwitchMessage("/home/ada/.local/bin/aex", "/home/ada")).toBe(
      [
        "the aex kit is deprecated. to switch to npm, run:",
        "  npm i -g @5d-tech/aex-cli",
        "  rm ~/.local/bin/aex",
        "",
        "your login and sessions carry over",
      ].join("\n"),
    );
    // A sibling folder with the same prefix is not the home folder.
    expect(kitSwitchMessage("/home/adam/aex", "/home/ada")).toContain(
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
