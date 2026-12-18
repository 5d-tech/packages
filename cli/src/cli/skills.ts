// `aex skills install`: link the build-agent skill into the folders coding
// agents read (~/.claude/skills and ~/.agents/skills). The kit's installer does
// the same for kit users; this is for people who installed aex from npm.

import { lstat, mkdir, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findKitRoot } from "./kit";

export type SkillSourceKind = "kit" | "npm";
export type SkillLinkAction = "linked" | "replaced" | "skipped";

export interface SkillsReport {
  /** The skill folder the links point at. */
  source: string;
  kind: SkillSourceKind;
  /** One entry per destination link. `note` says why a link was skipped. */
  links: { path: string; action: SkillLinkAction; note?: string }[];
}

/** The npm copy: beside `dist/aex.mjs`, or the submodule when run from source. */
const npmSkill = fileURLToPath(
  new URL(
    import.meta.url.endsWith(".ts")
      ? "../../../vendor/protocols/.agents/skills/build-agent"
      : "./skills/build-agent",
    import.meta.url,
  ),
);

/**
 * Link the build-agent skill into the home folder's skill directories. The
 * kit's copy wins when a kit is installed, so the skill matches the kit.
 * An existing link is replaced; a real file or folder is left alone and
 * reported as skipped. With `dryRun`, nothing is changed.
 */
export async function installSkills(
  opts: {
    home?: string;
    env?: Readonly<Record<string, string | undefined>>;
    entry?: string;
    dryRun?: boolean;
  } = {},
): Promise<SkillsReport> {
  const home = opts.home ?? homedir();
  const kitRoot = await findKitRoot(opts.env ?? process.env, opts.entry);
  const kind: SkillSourceKind = kitRoot ? "kit" : "npm";
  const source = kitRoot
    ? join(kitRoot, ".agents/skills/build-agent")
    : npmSkill;
  if (!(await lstat(join(source, "SKILL.md")).catch(() => null)))
    throw new Error(`The build-agent skill is missing at ${source}.`);
  const links: SkillsReport["links"] = [];
  for (const dir of [".claude/skills", ".agents/skills"]) {
    const path = join(home, dir, "build-agent");
    const existing = await lstat(path).catch(() => null);
    if (existing && !existing.isSymbolicLink()) {
      links.push({
        path,
        action: "skipped",
        note: `${path} exists and is not a link. Remove it to use this skill.`,
      });
      continue;
    }
    if (!opts.dryRun) {
      await mkdir(dirname(path), { recursive: true });
      if (existing) await rm(path);
      await symlink(source, path, "junction");
    }
    links.push({ path, action: existing ? "replaced" : "linked" });
  }
  return { source, kind, links };
}

/** One line per destination, for the terminal. */
export function formatSkillsReport(report: SkillsReport): string {
  return [
    `build-agent skill from the ${report.kind} (${report.source})`,
    ...report.links.map((l) => `  ${l.action}: ${l.note ?? l.path}`),
  ].join("\n");
}
