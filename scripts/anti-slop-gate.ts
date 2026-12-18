// The anti-slop gate: enforce zero findings in product code, and hold test
// code to a baseline that may only shrink.
//
// Why this exists rather than a bare `oxlint .`:
//
//  1. SCOPE. The rules stop unparsed input reaching typed code. That matters in
//     shipping code, where a malformed payload is a crash; it matters far less
//     in a fixture. Product code must be at zero. Test findings are recorded in
//     anti-slop.baseline.json and only ever allowed to fall, so the migration
//     can proceed without new test slop arriving behind it. Paths that ship to
//     nobody are switched off in .oxlintrc.jsonc instead.
//
//  2. RELIABILITY. A single whole-repo `oxlint .` truncates its output at a
//     varying point on some machines — 525 to 982 findings on an unchanged tree,
//     silently, exit code unchanged. Linting one directory at a time is
//     stable, so this script does that and sums the parts. Never replace it with
//     one whole-repo invocation.
//
// Usage:
//   bun scripts/anti-slop-gate.ts             check (what CI and the hook run)
//   bun scripts/anti-slop-gate.ts --update    rewrite the baseline; refuses to grow it

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const BASELINE_PATH = new URL("./anti-slop.baseline.json", import.meta.url)
  .pathname;

/** A file whose current findings are grandfathered, keyed by repo-relative path. */
export type Baseline = {
  readonly note: string;
  readonly total: number;
  readonly files: Record<string, number>;
};

/** One reported finding, reduced to what the gate needs. */
interface Finding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

/**
 * True when a path is test code, whose findings are baselined rather than
 * enforced. Matches both colocated `*.test.ts` files and `tests/` directories.
 */
export function isBaselined(file: string): boolean {
  return /\.test\.tsx?$/.test(file) || /(^|\/)tests\//.test(file);
}

/** Directories with no TypeScript the gate is responsible for. */
// `vendor` holds the protocols repository (a submodule), which runs its own gate.
const NOT_CODE = new Set(["node_modules", "vendor"]);

/** Workspace groups whose children are linted one at a time, not as a whole. */
const SPLIT_GROUPS = new Set(["packages"]);

/**
 * Lists the directories to lint, in units small enough to stay reliable.
 *
 * Coverage is opt-OUT: every root directory is linted unless it is named in
 * NOT_CODE. A new app, package, or top-level folder is therefore gated the day
 * it appears rather than escaping until somebody remembers to add it here.
 *
 * `packages` is expanded into its children, so no single invocation is large
 * enough to hit the truncation described at the top of this file.
 */
function lintTargets(root: string): string[] {
  const targets: string[] = [];
  for (const entry of readdirSync(root)) {
    if (entry.startsWith(".") || NOT_CODE.has(entry)) continue;
    const path = join(root, entry);
    if (!statSync(path).isDirectory()) continue;
    if (!SPLIT_GROUPS.has(entry)) {
      targets.push(entry);
      continue;
    }
    for (const child of readdirSync(path)) {
      const childPath = join(path, child);
      if (!statSync(childPath).isDirectory()) continue;
      targets.push(`${entry}/${child}`);
    }
  }
  return targets;
}

const ANTI_SLOP_CODE = /^anti-slop\((?<rule>[a-z-]+)\)$/;

/**
 * Parses `oxlint --format=json` output into anti-slop findings.
 *
 * JSON rather than the default text format on purpose: the human format is
 * presentation, and a reporter that renders differently under CI would silently
 * yield zero findings and read as a clean repo. Warnings and non-anti-slop
 * rules are dropped here, so the gate only ever judges its own rules.
 */
export function parseFindings(output: string): Finding[] {
  const trimmed = output.trim();
  if (trimmed.length === 0) return [];
  // A directory holding no lintable files answers in prose, not JSON. That is
  // an empty result, not a broken run — every other non-JSON output is.
  if (trimmed.startsWith("No files found to lint")) return [];
  const parsed = JSON.parse(trimmed);
  const diagnostics = Array.isArray(parsed?.diagnostics)
    ? parsed.diagnostics
    : [];
  const findings: Finding[] = [];
  for (const diagnostic of diagnostics) {
    if (diagnostic?.severity !== "error") continue;
    const rule = ANTI_SLOP_CODE.exec(String(diagnostic?.code ?? ""))?.groups
      ?.rule;
    const filename = diagnostic?.filename;
    if (!rule || String(filename) !== filename) continue;
    const line = diagnostic?.labels?.[0]?.span?.line;
    findings.push({
      file: filename,
      line: Number(line) === line ? line : 0,
      rule,
      message: String(diagnostic?.message ?? ""),
    });
  }
  return findings;
}

/**
 * Runs oxlint once per target directory and returns every finding.
 *
 * One directory at a time on purpose — see the truncation note at the top.
 *
 * Invokes the workspace's own binary rather than `bunx oxlint`: `bunx` may
 * resolve a copy that has no access to `@oxlint/plugins`, and a run whose JS
 * plugin never loads reports zero anti-slop findings while still exiting
 * cleanly. That reads as "the repo is clean" and is the worst possible failure
 * mode for a gate. Exit codes are checked for the same reason — oxlint uses 0
 * for clean and 1 for findings, so anything else means the run did not happen.
 */
async function collectFindings(root: string): Promise<Finding[]> {
  const binary = join(root, "node_modules", ".bin", "oxlint");
  if (!safeExists(binary)) {
    throw new Error(
      `oxlint not found at ${binary} — run \`bun install\` before the gate.`,
    );
  }
  const findings: Finding[] = [];
  const diagnostics: string[] = [];
  for (const target of lintTargets(root)) {
    const result = Bun.spawnSync({
      cmd: [binary, "--config", ".oxlintrc.jsonc", "--format=json", target],
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      throw new Error(
        `oxlint failed on ${target} (exit ${result.exitCode}):\n${result.stderr.toString()}`,
      );
    }
    const stdout = result.stdout.toString();
    const stderr = result.stderr.toString().trim();
    diagnostics.push(
      `  ${target}: exit ${result.exitCode}, ${stdout.length} bytes` +
        (stderr ? `, stderr: ${stderr.split("\n")[0]}` : ""),
    );
    try {
      findings.push(...parseFindings(stdout));
    } catch (error) {
      throw new Error(
        `could not read oxlint output for ${target}: ${error instanceof Error ? error.message : String(error)}\n` +
          `first 400 bytes: ${stdout.slice(0, 400)}`,
      );
    }
  }
  lastRunDiagnostics = diagnostics;
  return findings;
}

/** Per-target detail from the most recent run, printed when nothing was found. */
let lastRunDiagnostics: readonly string[] = [];

/** True when a path exists on disk. */
function safeExists(path: string): boolean {
  try {
    return statSync(path) !== undefined;
  } catch {
    return false;
  }
}

/** Counts findings per file. */
export function countByFile(findings: readonly Finding[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const finding of findings) {
    counts.set(finding.file, (counts.get(finding.file) ?? 0) + 1);
  }
  return counts;
}

/** Reads the recorded baseline, or an empty one when it is absent. */
async function readBaseline(): Promise<Baseline> {
  const file = Bun.file(BASELINE_PATH);
  if (!(await file.exists())) {
    return { note: "", total: 0, files: {} };
  }
  const parsed = await file.json();
  return {
    note: String(parsed.note ?? ""),
    total: Number(parsed.total ?? 0),
    files: parsed.files ?? {},
  };
}

const NOTE =
  "Grandfathered anti-slop findings in test code. Counts may fall, never rise. " +
  "Regenerate with `bun scripts/anti-slop-gate.ts --update` after reducing them.";

/** Writes the baseline, sorted by path so diffs stay readable. */
async function writeBaseline(counts: Map<string, number>): Promise<number> {
  const files = Object.fromEntries(
    [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)),
  );
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
  await Bun.write(
    BASELINE_PATH,
    `${JSON.stringify({ note: NOTE, total, files }, null, 2)}\n`,
  );
  return total;
}

/** One baselined file that now reports more findings than it is allowed. */
export interface Regression {
  readonly file: string;
  readonly allowed: number;
  readonly found: number;
}

/**
 * Reports every baselined file that grew.
 *
 * A file absent from the baseline is allowed zero, so a brand-new test carrying
 * slop is caught exactly like an old one that got worse.
 */
export function findRegressions(
  current: ReadonlyMap<string, number>,
  baseline: Baseline,
): Regression[] {
  const regressions: Regression[] = [];
  for (const [file, found] of current) {
    const allowed = baseline.files[file] ?? 0;
    if (found > allowed) regressions.push({ file, allowed, found });
  }
  return regressions.sort((a, b) => a.file.localeCompare(b.file));
}

/** Sums a per-file count map. */
export function sumCounts(counts: ReadonlyMap<string, number>): number {
  return [...counts.values()].reduce((sum, n) => sum + n, 0);
}

/**
 * True when a run reporting nothing cannot be believed.
 *
 * A gate that passes because the linter silently did nothing is worse than no
 * gate, because it also reports success. This happened for real: the first CI
 * run of this script collected zero findings and announced the repo clean while
 * 197 were sitting in the tree. If the baseline says hundreds of findings
 * should still exist and the run found not one, the run is broken — not the
 * baseline. Clearing the baseline to zero is a deliberate `--update`, so the
 * two can never be confused.
 */
export function isImplausiblyClean(
  totalFindings: number,
  baseline: Baseline,
): boolean {
  return totalFindings === 0 && baseline.total > 0;
}

/** Runs the gate and returns the process exit code. */
async function main(): Promise<number> {
  const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  const findings = await collectFindings(root);
  const enforced = findings.filter((f) => !isBaselined(f.file));
  const current = countByFile(findings.filter((f) => isBaselined(f.file)));

  if (process.argv.includes("--update")) {
    const previous = await readBaseline();
    const grown = findRegressions(current, previous);
    if (grown.length > 0 && previous.total > 0) {
      console.error(
        "refusing to update: the baseline may only shrink, but these grew:",
      );
      for (const { file, allowed, found } of grown) {
        console.error(`  ${file}: ${allowed} -> ${found}`);
      }
      console.error("\nFix the new findings instead of recording them.");
      return 1;
    }
    const total = await writeBaseline(current);
    console.log(
      `baseline updated: ${total} grandfathered findings in test code`,
    );
    return 0;
  }

  const baseline = await readBaseline();

  if (isImplausiblyClean(findings.length, baseline)) {
    console.error(
      "anti-slop: the run reported zero findings, but the baseline expects " +
        `${baseline.total} in test code alone.\n\n` +
        "The linter did not actually inspect the repo. Check that `bun install`\n" +
        "has run and that the anti-slop plugin in .oxlintrc.jsonc loads. Refusing\n" +
        "to report success on a run that did nothing.\n\nPer-target detail:",
    );
    console.error(lastRunDiagnostics.join("\n"));
    return 1;
  }

  const regressions = findRegressions(current, baseline);

  if (enforced.length > 0) {
    console.error(`anti-slop: ${enforced.length} findings in non-test code\n`);
    for (const finding of enforced) {
      console.error(
        `  ${finding.file}:${finding.line}  ${finding.rule}\n      ${finding.message}`,
      );
    }
    console.error("");
  }

  if (regressions.length > 0) {
    console.error(
      `anti-slop: ${regressions.length} test file(s) above their baseline\n`,
    );
    for (const { file, allowed, found } of regressions) {
      console.error(`  ${file}: ${allowed} allowed, ${found} found`);
    }
    console.error(
      "\nTest findings are grandfathered, not licensed. Fix the new ones, or run" +
        "\n`bun scripts/anti-slop-gate.ts --update` if you reduced a count.",
    );
  }

  if (enforced.length > 0 || regressions.length > 0) return 1;

  const total = sumCounts(current);
  const shrunk = baseline.total - total;
  console.log(
    `anti-slop: clean. 0 in non-test code, ${total} grandfathered in tests` +
      (shrunk > 0
        ? ` (${shrunk} below baseline — run --update to lock the gain in).`
        : "."),
  );
  return 0;
}

if (import.meta.main) process.exit(await main());
