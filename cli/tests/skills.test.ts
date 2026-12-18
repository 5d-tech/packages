// `aex skills install` (src/cli/skills.ts): where the skill comes from and
// how it is linked. Real temp folders, no mocks.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installSkills } from "../src/cli/skills";

let dir: string;
let home: string;
let kit: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "aex-skills-")));
  home = join(dir, "home");
  kit = join(dir, "kit");
  await mkdir(home);
  await mkdir(join(kit, "aex"), { recursive: true });
  await mkdir(join(kit, ".agents/skills/build-agent"), { recursive: true });
  await writeFile(join(kit, ".agents/skills/build-agent/SKILL.md"), "kit");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const dests = (): [string, string] => [
  join(home, ".claude/skills/build-agent"),
  join(home, ".agents/skills/build-agent"),
];

test("a kit is the source when there is one", async () => {
  const report = await installSkills({ home, env: { AEX_HOME: kit } });
  expect(report.kind).toBe("kit");
  expect(report.source).toBe(join(kit, ".agents/skills/build-agent"));
  expect(report.links.map((l) => l.action)).toEqual(["linked", "linked"]);
  for (const path of dests()) expect(await readlink(path)).toBe(report.source);
});

// From source the npm copy is the submodule's, which a git subtree of this
// repository leaves empty.
const submoduleSkill = join(
  import.meta.dir,
  "../../vendor/protocols/.agents/skills/build-agent/SKILL.md",
);

test.skipIf(!existsSync(submoduleSkill))(
  "without a kit the npm copy is the source",
  async () => {
    const report = await installSkills({
      home,
      env: { AEX_HOME: join(dir, "none") },
    });
    expect(report.kind).toBe("npm");
    expect(report.source).toMatch(/build-agent$/);
    expect(await lstat(join(report.source, "SKILL.md"))).toBeTruthy();
    expect(await readlink(dests()[0])).toBe(report.source);
  },
);

test("an old link is replaced", async () => {
  await mkdir(join(home, ".claude/skills"), { recursive: true });
  await symlink(dir, dests()[0]);
  const report = await installSkills({ home, env: { AEX_HOME: kit } });
  expect(report.links.map((l) => l.action)).toEqual(["replaced", "linked"]);
  expect(await readlink(dests()[0])).toBe(report.source);
});

test("a real folder is skipped and named", async () => {
  await mkdir(dests()[1], { recursive: true });
  const report = await installSkills({ home, env: { AEX_HOME: kit } });
  expect(report.links.map((l) => l.action)).toEqual(["linked", "skipped"]);
  expect(report.links[1]?.note).toContain(dests()[1]);
  expect((await lstat(dests()[1])).isSymbolicLink()).toBe(false);
});

test("a source without SKILL.md is an error and links nothing", async () => {
  await rm(join(kit, ".agents/skills/build-agent/SKILL.md"));
  await expect(installSkills({ home, env: { AEX_HOME: kit } })).rejects.toThrow(
    "The build-agent skill is missing",
  );
  expect(await lstat(join(home, ".claude")).catch(() => null)).toBeNull();
});

test("--dry-run reports and changes nothing", async () => {
  const report = await installSkills({
    home,
    env: { AEX_HOME: kit },
    dryRun: true,
  });
  expect(report.links.map((l) => l.action)).toEqual(["linked", "linked"]);
  expect(await lstat(join(home, ".claude")).catch(() => null)).toBeNull();
  expect(await lstat(join(home, ".agents")).catch(() => null)).toBeNull();
});
