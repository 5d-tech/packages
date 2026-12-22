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
import { formatSkillsReport, installSkills } from "../src/cli/skills";

let dir: string;
let home: string;
let kit: string;
let kitEntry: string;
let npm: string;
let npmEntry: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "aex-skills-")));
  home = join(dir, "home");
  kit = join(dir, "kit");
  kitEntry = join(kit, "aex", "aex.mjs");
  npm = join(dir, "npm");
  npmEntry = join(npm, "dist", "aex.mjs");
  await mkdir(home);
  await mkdir(join(kit, "aex"), { recursive: true });
  await writeFile(join(kit, "aex", "aex.mjs"), "");
  await mkdir(join(npm, "dist"), { recursive: true });
  await writeFile(join(npm, "dist", "aex.mjs"), "");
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
  const report = await installSkills({ home, entry: kitEntry });
  expect(report.kind).toBe("kit");
  expect(report.source).toBe(join(kit, ".agents/skills/build-agent"));
  expect(report.links.map((l) => l.action)).toEqual(["linked", "linked"]);
  for (const path of dests()) expect(await readlink(path)).toBe(report.source);
});

// From source the npm copy is vendor/protocols's, which a copy of this
// repository in another one may not have.
const sourceSkill = join(
  import.meta.dir,
  "../../vendor/protocols/.agents/skills/build-agent/SKILL.md",
);

test.skipIf(!existsSync(sourceSkill))(
  "without a kit the npm copy is the source",
  async () => {
    const report = await installSkills({ home, entry: npmEntry });
    expect(report.kind).toBe("npm");
    expect(report.source).toMatch(/build-agent$/);
    expect(await lstat(join(report.source, "SKILL.md"))).toBeTruthy();
    expect(await readlink(dests()[0])).toBe(report.source);
  },
);

test("an old link is replaced", async () => {
  await mkdir(join(home, ".claude/skills"), { recursive: true });
  await symlink(dir, dests()[0]);
  const report = await installSkills({ home, entry: kitEntry });
  expect(report.links.map((l) => l.action)).toEqual(["replaced", "linked"]);
  expect(await readlink(dests()[0])).toBe(report.source);
});

test("a real folder is skipped and named", async () => {
  await mkdir(dests()[1], { recursive: true });
  const report = await installSkills({ home, entry: kitEntry });
  expect(report.links.map((l) => l.action)).toEqual(["linked", "skipped"]);
  expect(report.links[1]?.note).toContain(dests()[1]);
  expect((await lstat(dests()[1])).isSymbolicLink()).toBe(false);
});

test("a source without SKILL.md is an error and links nothing", async () => {
  await rm(join(kit, ".agents/skills/build-agent/SKILL.md"));
  await expect(installSkills({ home, entry: kitEntry })).rejects.toThrow(
    "The build-agent skill is missing",
  );
  expect(await lstat(join(home, ".claude")).catch(() => null)).toBeNull();
});

test("--dry-run reports and changes nothing", async () => {
  const report = await installSkills({
    home,
    entry: kitEntry,
    dryRun: true,
  });
  expect(report.links.map((l) => l.action)).toEqual(["linked", "linked"]);
  expect(await lstat(join(home, ".claude")).catch(() => null)).toBeNull();
  expect(await lstat(join(home, ".agents")).catch(() => null)).toBeNull();
});

test.skipIf(!existsSync(sourceSkill))(
  "an npm aex ignores a kit named by AEX_HOME",
  async () => {
    const previous = process.env.AEX_HOME;
    process.env.AEX_HOME = kit;
    try {
      const report = await installSkills({
        home,
        entry: npmEntry,
        dryRun: true,
      });
      expect(report.kind).toBe("npm");
      expect(report.source).not.toBe(join(kit, ".agents/skills/build-agent"));
    } finally {
      if (previous === undefined) delete process.env.AEX_HOME;
      else process.env.AEX_HOME = previous;
    }
  },
);

test("the report names the source in words, not the internal kind", () => {
  const links = [
    { path: "/h/.claude/skills/build-agent", action: "linked" as const },
  ];
  expect(
    formatSkillsReport({ source: "/k/build-agent", kind: "kit", links }).split(
      "\n",
    )[0],
  ).toBe("build-agent skill from the kit (/k/build-agent)");
  expect(
    formatSkillsReport({ source: "/n/build-agent", kind: "npm", links }).split(
      "\n",
    )[0],
  ).toBe("build-agent skill from the npm package (/n/build-agent)");
});
