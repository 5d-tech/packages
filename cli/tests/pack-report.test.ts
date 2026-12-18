// Pins the `aex pack` report format: the one-line
// form without `files`, the grouped summary with it, the reason column, the
// pruned and symlink annotations, and the `--verbose` per-path lines.

import { describe, expect, test } from "bun:test";
import type { WalkDecision, WalkDecisionKind } from "@axe-protocol/core";
import { formatPackReport } from "../src/cli/pack-report";

/** One walker decision with the flags defaulted, in the walker's own field order. */
function decision(
  path: string,
  kind: WalkDecisionKind,
  patternIndex: number | null = null,
  flags: { symlink?: boolean; directory?: boolean } = {},
): WalkDecision {
  return {
    path,
    kind,
    patternIndex,
    symlink: flags.symlink === true,
    directory: flags.directory === true,
  };
}

const FILES = ["SOUL.md", "AGENTS.md", "SYSTEM.md", ".agents/**", "!**/*.tmp"];

/** A scaffold-like walk, in walk order (bytewise per directory, parents first). */
const DECISIONS: WalkDecision[] = [
  decision(".agents/skills/x/SKILL.md", "included", 3),
  decision(".agents/skills/x/draft.tmp", "excluded", 4),
  decision(".claude/settings.json", "excluded"),
  decision(".claude/skills/x", "excluded", null, { symlink: true }),
  decision(".env", "excluded"),
  decision(".git", "skipped", null, { directory: true }),
  decision("AGENTS.md", "included", 1),
  decision("README.md", "excluded"),
  decision("SOUL.md", "included", 0),
  decision("SYSTEM.md", "included", 2),
  decision("agent.json", "reserved"),
  decision("ai.lock.json", "skipped"),
  decision("node_modules", "skipped", null, { directory: true }),
  decision("notes.tmp", "excluded", 4),
  decision("vendor", "pruned", null, { directory: true }),
];

describe("formatPackReport", () => {
  test("without files: one line", () => {
    expect(
      formatPackReport({
        files: undefined,
        decisions: DECISIONS,
        packedCount: 54,
        verbose: false,
      }),
    ).toBe("files: none declared; 54 files packed");
  });

  test("with files: a grouped summary with one reason column", () => {
    expect(
      formatPackReport({
        files: FILES,
        decisions: DECISIONS,
        packedCount: 5,
        verbose: false,
      }),
    ).toBe(
      [
        "files: 5 patterns in agent.json",
        "  included  5 files",
        "    AGENTS.md, SOUL.md, SYSTEM.md, agent.json",
        "    .agents/  (1 file)",
        "  excluded  6 files, 1 directory not read",
        "    .agents/  (1 entry)                          !**/*.tmp",
        "    .claude/  (2 entries, 1 symlink)             not matched",
        "    .env                                         not matched",
        "    README.md                                    not matched",
        "    notes.tmp                                    !**/*.tmp",
        "    vendor/  (not read)                          not matched",
        "  skipped   .git/, ai.lock.json, node_modules/   built-in",
      ].join("\n"),
    );
  });

  test("a single pattern and no skips", () => {
    expect(
      formatPackReport({
        files: ["**"],
        decisions: [
          decision("SOUL.md", "included", 0),
          decision("agent.json", "reserved"),
        ],
        packedCount: 2,
        verbose: false,
      }),
    ).toBe(
      [
        "files: 1 pattern in agent.json",
        "  included  2 files",
        "    SOUL.md, agent.json",
        "  excluded  0 files",
      ].join("\n"),
    );
  });

  test("a directory group decided by more than one pattern lists every reason", () => {
    const report = formatPackReport({
      files: ["docs/**", "!docs/**/*.tmp", "!docs/private/**"],
      decisions: [
        decision("docs/a.tmp", "excluded", 1),
        decision("docs/private/b.md", "excluded", 2),
        decision("docs/c.md", "excluded"),
      ],
      packedCount: 0,
      verbose: false,
    });
    expect(report).toContain(
      "    docs/  (3 entries)   !docs/**/*.tmp, !docs/private/**, not matched",
    );
  });

  test("a root symlink is annotated", () => {
    const report = formatPackReport({
      files: ["SOUL.md"],
      decisions: [decision("link.md", "excluded", null, { symlink: true })],
      packedCount: 0,
      verbose: false,
    });
    expect(report).toContain("    link.md  (symlink)   not matched");
  });

  test("verbose: one line per path in walk order, with reasons", () => {
    const report = formatPackReport({
      files: FILES,
      decisions: DECISIONS.slice(0, 6),
      packedCount: 1,
      verbose: true,
    });
    const verbose = report.split("\n").slice(-6);
    expect(verbose).toEqual([
      "  included  .agents/skills/x/SKILL.md     .agents/**",
      "  excluded  .agents/skills/x/draft.tmp    !**/*.tmp",
      "  excluded  .claude/settings.json         not matched",
      "  excluded  .claude/skills/x  (symlink)   not matched",
      "  excluded  .env                          not matched",
      "  skipped   .git/                         built-in",
    ]);
  });

  test("verbose without files: paths only, no reason column", () => {
    expect(
      formatPackReport({
        files: undefined,
        decisions: [
          decision("SOUL.md", "included"),
          decision("agent.json", "reserved"),
          decision("ai.lock.json", "skipped"),
        ],
        packedCount: 2,
        verbose: true,
      }),
    ).toBe(
      [
        "files: none declared; 2 files packed",
        "  included  SOUL.md",
        "  reserved  agent.json",
        "  skipped   ai.lock.json",
      ].join("\n"),
    );
  });
});
