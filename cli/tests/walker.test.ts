import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walkBundle } from "@axe-protocol/core";

async function makeTmp(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "walker-test-"));
}

test("walks files deterministically and excludes reserved", async () => {
  const dir = await makeTmp();
  try {
    await writeFile(
      join(dir, "agent.json"),
      `{"name":"x","version":"1","manifestVersion":1}\n`,
    );
    await writeFile(join(dir, "b.md"), "b");
    await writeFile(join(dir, "a.md"), "a");
    await mkdir(join(dir, "skills"));
    await writeFile(join(dir, "skills", "two.md"), "two");
    await writeFile(join(dir, "skills", "one.md"), "one");
    await writeFile(join(dir, "ai.lock.json"), "should be excluded");
    await writeFile(join(dir, "SIGNATURE.sigstore"), "should be excluded");

    const entries = await walkBundle(dir);
    const paths = entries.map((e) => e.path);
    expect(paths).toEqual([
      "a.md",
      "agent.json",
      "b.md",
      "skills/one.md",
      "skills/two.md",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects symlinks", async () => {
  const dir = await makeTmp();
  try {
    await writeFile(join(dir, "real.md"), "real");
    await symlink(join(dir, "real.md"), join(dir, "link.md"));
    await expect(walkBundle(dir)).rejects.toThrow(/Symlinks/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
