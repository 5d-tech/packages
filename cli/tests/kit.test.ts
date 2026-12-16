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
import { join } from "node:path";
import { findKitRoot } from "../src/cli/kit";

let dir: string;

beforeEach(async () => {
  // The real path: aex finds its kit through its own real path.
  dir = await realpath(await mkdtemp(join(tmpdir(), "aex-kit-")));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("the kit is $AEX_HOME, or the folder above aex's real path", async () => {
  const kit = join(dir, "kit");
  await mkdir(join(kit, "aex"), { recursive: true });
  await writeFile(join(kit, "aex", "aex.mjs"), "");
  expect(await findKitRoot({ AEX_HOME: kit }, undefined)).toBe(kit);
  expect(
    await findKitRoot({ AEX_HOME: join(dir, "none") }, undefined),
  ).toBeUndefined();

  await mkdir(join(dir, "bin"));
  await symlink(join(kit, "aex", "aex.mjs"), join(dir, "bin", "aex"));
  expect(await findKitRoot({}, join(dir, "bin", "aex"))).toBe(kit);
});

test("aex run from a checkout is not in a kit", async () => {
  await mkdir(join(dir, "cli"));
  await writeFile(join(dir, "cli", "index.ts"), "");
  expect(await findKitRoot({}, join(dir, "cli", "index.ts"))).toBeUndefined();
});
