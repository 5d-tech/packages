// The `aex pack` report: what the `files` allowlist kept and dropped.
//
// A pure function over the walker's decisions so the format has tests and cannot drift silently. The summary
// groups paths by their top-level entry: a root file is named, a directory
// shows a count, and each excluded group names the pattern that decided it
// (or "not matched", or the built-in skip). `verbose` adds one line per path.
//
// Sample, for `files: ["SOUL.md", "AGENTS.md", "SYSTEM.md", ".agents/**"]`:
//
//   files: 4 patterns in agent.json
//     included  13 files
//       AGENTS.md, SOUL.md, SYSTEM.md, agent.json
//       .agents/  (10 files)
//     excluded  41 files
//       .claude/  (3 entries, 2 symlinks)   not matched
//       README.md                            not matched
//       notes.tmp                            !**/*.tmp
//     skipped   node_modules/, .git/          built-in
//
// Without `files` the report is one line: `files: none declared; 54 files packed`.

import type { WalkDecision } from "@axe-protocol/core";

export interface PackReportInput {
  /** The manifest's `files`, undefined when the manifest has none. */
  files: readonly string[] | undefined;
  /** Every path the walker visited, with its decision. */
  decisions: readonly WalkDecision[];
  /** Files written into the bundle (the lockfile's count). */
  packedCount: number;
  /** Print one line per path after the summary. */
  verbose: boolean;
}

/** Text between a group's name and its reason. */
const REASON_GAP = 3;
/** Indent of the section headers under the `files:` line. */
const SECTION_INDENT = "  ";
/** Indent of the groups under a section header. */
const GROUP_INDENT = "    ";

/** One top-level group of decisions: a root file, or a directory and everything under it. */
interface ReportGroup {
  /** `README.md` for a root file, `.claude/` for a directory. */
  label: string;
  directory: boolean;
  decisions: WalkDecision[];
}

/**
 * Renders the pack report as lines joined with newlines, no trailing newline.
 * `packedCount` is authoritative for the "packed" line; the sections count
 * the decisions they group.
 */
export function formatPackReport(input: PackReportInput): string {
  const lines: string[] = [];
  if (input.files === undefined) {
    lines.push(`files: none declared; ${input.packedCount} files packed`);
  } else {
    const count = input.files.length;
    lines.push(
      `files: ${count} ${count === 1 ? "pattern" : "patterns"} in agent.json`,
    );
    lines.push(...includedSection(input.decisions));
    // The excluded groups and the skipped line share one reason column.
    lines.push(
      ...alignRows([
        ...excludedRows(input.decisions, input.files),
        ...skippedRows(input.decisions),
      ]),
    );
  }
  if (input.verbose) {
    lines.push(...verboseLines(input.decisions, input.files));
  }
  return lines.join("\n");
}

/** The `included` section: packed files, root files named on one line, directories with counts. */
function includedSection(decisions: readonly WalkDecision[]): string[] {
  const packed = decisions.filter(
    (d) => d.kind === "included" || d.kind === "reserved",
  );
  const lines = [`${SECTION_INDENT}included  ${plural(packed.length, "file")}`];
  const groups = groupByTopLevel(packed);
  const rootFiles = groups.filter((g) => !g.directory).map((g) => g.label);
  if (rootFiles.length > 0)
    lines.push(`${GROUP_INDENT}${rootFiles.join(", ")}`);
  for (const group of groups.filter((g) => g.directory)) {
    lines.push(
      `${GROUP_INDENT}${group.label}  (${plural(group.decisions.length, "file")})`,
    );
  }
  return lines;
}

/** A line with its own indent; `alignRows` pads the names to one reason column. */
interface ReportRow {
  indent: string;
  name: string;
  reason: string;
}

/**
 * The `excluded` section: every dropped file, symlink, and pruned directory,
 * each group with the reason that decided it. A group whose members were
 * decided by different patterns lists every distinct reason.
 */
function excludedRows(
  decisions: readonly WalkDecision[],
  files: readonly string[],
): ReportRow[] {
  const dropped = decisions.filter(
    (d) => d.kind === "excluded" || d.kind === "pruned",
  );
  const fileCount = dropped.filter((d) => d.kind === "excluded").length;
  const prunedCount = dropped.length - fileCount;
  let header = `excluded  ${plural(fileCount, "file")}`;
  if (prunedCount > 0) {
    header += `, ${plural(prunedCount, "directory", "directories")} not read`;
  }
  const rows: ReportRow[] = [
    { indent: SECTION_INDENT, name: header, reason: "" },
  ];
  for (const group of groupByTopLevel(dropped)) {
    rows.push({
      indent: GROUP_INDENT,
      name: excludedGroupName(group),
      reason: [
        ...new Set(group.decisions.map((d) => reasonFor(d, files))),
      ].join(", "),
    });
  }
  return rows;
}

/** `README.md`, `link.md  (symlink)`, `.claude/  (3 entries, 2 symlinks)`, or `vendor/  (not read)`. */
function excludedGroupName(group: ReportGroup): string {
  if (!group.directory) {
    const only = group.decisions[0];
    return only?.symlink ? `${group.label}  (symlink)` : group.label;
  }
  const pruned = group.decisions.filter((d) => d.kind === "pruned").length;
  const entries = group.decisions.length - pruned;
  const symlinks = group.decisions.filter((d) => d.symlink).length;
  const parts: string[] = [];
  if (entries > 0) parts.push(plural(entries, "entry", "entries"));
  if (symlinks > 0) parts.push(plural(symlinks, "symlink"));
  if (pruned > 0) parts.push(entries > 0 ? "some not read" : "not read");
  return `${group.label}  (${parts.join(", ")})`;
}

/** The `skipped` line, only when a built-in skip fired. */
function skippedRows(decisions: readonly WalkDecision[]): ReportRow[] {
  const skipped = decisions.filter((d) => d.kind === "skipped");
  if (skipped.length === 0) return [];
  const names = skipped.map((d) => (d.directory ? `${d.path}/` : d.path));
  return [
    {
      indent: SECTION_INDENT,
      name: `skipped   ${names.join(", ")}`,
      reason: "built-in",
    },
  ];
}

/** One line per decision, in walk order: kind, path, reason. */
function verboseLines(
  decisions: readonly WalkDecision[],
  files: readonly string[] | undefined,
): string[] {
  const rows = decisions.map((d) => ({
    indent: SECTION_INDENT,
    name: `${d.kind.padEnd(8)}  ${d.directory ? `${d.path}/` : d.path}${
      d.symlink ? "  (symlink)" : ""
    }`,
    reason: files === undefined ? "" : reasonFor(d, files),
  }));
  return alignRows(rows);
}

/** The reason text for one decision: the deciding pattern, "not matched", or the built-in rule. */
function reasonFor(decision: WalkDecision, files: readonly string[]): string {
  switch (decision.kind) {
    case "included":
    case "excluded": {
      const pattern =
        decision.patternIndex === null
          ? undefined
          : files[decision.patternIndex];
      return pattern ?? "not matched";
    }
    case "reserved":
      return "always";
    case "skipped":
      return decision.directory ? "built-in" : "generated";
    case "pruned":
      return "not matched";
  }
}

/**
 * Groups decisions by their top-level path segment, in bytewise order of the
 * group label. Root files are their own group.
 */
function groupByTopLevel(decisions: readonly WalkDecision[]): ReportGroup[] {
  const groups = new Map<string, ReportGroup>();
  for (const decision of decisions) {
    const slash = decision.path.indexOf("/");
    const directory = slash !== -1 || decision.directory;
    const label = directory
      ? `${slash === -1 ? decision.path : decision.path.slice(0, slash)}/`
      : decision.path;
    const group = groups.get(label) ?? { label, directory, decisions: [] };
    group.decisions.push(decision);
    groups.set(label, group);
  }
  return [...groups.values()].sort((a, b) =>
    a.label < b.label ? -1 : a.label > b.label ? 1 : 0,
  );
}

/**
 * Renders rows so every reason starts in the same column, whatever a row's
 * indent. A row with no reason is printed as is and still widens the column.
 */
function alignRows(rows: readonly ReportRow[]): string[] {
  const column =
    Math.max(0, ...rows.map((r) => r.indent.length + r.name.length)) +
    REASON_GAP;
  return rows.map((r) =>
    r.reason === ""
      ? `${r.indent}${r.name}`
      : `${r.indent}${r.name.padEnd(column - r.indent.length)}${r.reason}`,
  );
}

/** `1 file`, `2 files`; an irregular plural is passed explicitly. */
function plural(count: number, singular: string, pluralForm?: string): string {
  return `${count} ${count === 1 ? singular : (pluralForm ?? `${singular}s`)}`;
}
