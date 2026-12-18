// Pins the kit's local-path guard against real files: a text file that names
// the path is reported, a binary that holds it is not, and a clean file is not.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findLocalPaths } from "./local-paths";

const LOCAL = "/Users/someone/work/packages";
let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "local-paths-")));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("findLocalPaths", () => {
  test("reports a text file that names the path, by relative name", async () => {
    await mkdir(join(dir, "docs"));
    await writeFile(join(dir, "docs", "index.json"), `{"p":"${LOCAL}/x"}`);
    expect(await findLocalPaths(dir, [LOCAL])).toEqual([
      { file: join("docs", "index.json"), paths: [LOCAL] },
    ]);
  });

  test("skips a file with a NUL byte", async () => {
    await writeFile(join(dir, "a.node"), Buffer.from(`\0${LOCAL}`));
    expect(await findLocalPaths(dir, [LOCAL])).toEqual([]);
  });

  test("does not report a file without the path", async () => {
    await writeFile(join(dir, "a.txt"), "/tmp/aex and /root are fine");
    expect(await findLocalPaths(dir, [LOCAL])).toEqual([]);
  });
});
