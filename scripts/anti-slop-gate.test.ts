// Pins the gate's decision logic: what counts as test code, how oxlint output
// is read, and — the part that matters — that the baseline can only shrink.
//
// The oxlint invocation itself is not covered here; it is a subprocess over the
// whole repo. Everything that decides pass or fail is pure and lives below.

import { describe, expect, test } from "bun:test";
import {
  type Baseline,
  countByFile,
  findRegressions,
  isBaselined,
  isImplausiblyClean,
  parseFindings,
  sumCounts,
} from "./anti-slop-gate";

/** Builds a baseline from a plain per-file count map. */
function baselineOf(files: Record<string, number>): Baseline {
  return { note: "", total: sumCounts(new Map(Object.entries(files))), files };
}

describe("isBaselined", () => {
  test("treats colocated unit tests and tests/ directories as test code", () => {
    expect(isBaselined("apps/backend/src/flows/x/x.test.ts")).toBe(true);
    expect(isBaselined("apps/backend/tests/email.test.ts")).toBe(true);
    expect(isBaselined("apps/web/src/components/Foo.test.tsx")).toBe(true);
    expect(isBaselined("integration-tests/tests/proxy.test.ts")).toBe(true);
  });

  test("treats product code as enforced, including test-adjacent helpers", () => {
    expect(isBaselined("apps/backend/src/flows/ard-search/steps.ts")).toBe(
      false,
    );
    expect(isBaselined("cli/src/cli/run.ts")).toBe(false);
    // The harness under integration-tests/src is infrastructure, not a test.
    expect(isBaselined("integration-tests/src/backend-launcher.ts")).toBe(
      false,
    );
    // A filename merely containing "test" is not a test file.
    expect(isBaselined("apps/backend/src/services/latest.ts")).toBe(false);
  });
});

/** Builds one `oxlint --format=json` diagnostic. */
function diagnostic(
  filename: string,
  code: string,
  severity = "error",
  line = 12,
) {
  return {
    message: "A `typeof` check narrows a representation.",
    code,
    severity,
    filename,
    labels: [{ span: { offset: 1, length: 2, line, column: 5 } }],
  };
}

describe("parseFindings", () => {
  test("reads anti-slop errors out of the JSON report", () => {
    const findings = parseFindings(
      JSON.stringify({
        diagnostics: [
          diagnostic("cli/src/run.ts", "anti-slop(no-runtime-typeof)"),
        ],
      }),
    );
    expect(findings).toEqual([
      {
        file: "cli/src/run.ts",
        line: 12,
        rule: "no-runtime-typeof",
        message: "A `typeof` check narrows a representation.",
      },
    ]);
  });

  test("ignores warnings and rules the gate does not own", () => {
    const findings = parseFindings(
      JSON.stringify({
        diagnostics: [
          diagnostic("a.ts", "anti-slop(no-runtime-typeof)", "warning"),
          diagnostic("a.ts", "eslint(no-unused-vars)"),
          diagnostic("a.ts", "typescript(no-explicit-any)"),
        ],
      }),
    );
    expect(findings).toEqual([]);
  });

  test("treats an empty report as no findings", () => {
    expect(parseFindings("")).toEqual([]);
    expect(parseFindings(JSON.stringify({ diagnostics: [] }))).toEqual([]);
  });

  test("treats an empty directory's prose reply as no findings", () => {
    expect(
      parseFindings(
        "No files found to lint. Please check your paths and ignore patterns.",
      ),
    ).toEqual([]);
  });

  test("counts a file reported more than once", () => {
    const counts = countByFile(
      parseFindings(
        JSON.stringify({
          diagnostics: [
            diagnostic("a/b.test.ts", "anti-slop(no-runtime-typeof)"),
            diagnostic("a/b.test.ts", "anti-slop(no-unknown-parameters)"),
          ],
        }),
      ),
    );
    expect(counts).toEqual(new Map([["a/b.test.ts", 2]]));
  });

  test("throws on output that is not the JSON report", () => {
    // A reporter that changed format must fail loudly, never read as clean.
    expect(() => parseFindings("a.ts:1:1: error anti-slop(x): text")).toThrow();
  });
});

describe("findRegressions", () => {
  test("passes a file that holds at its baseline", () => {
    const current = new Map([["a.test.ts", 3]]);
    expect(findRegressions(current, baselineOf({ "a.test.ts": 3 }))).toEqual(
      [],
    );
  });

  test("passes a file that improved, without demanding an update", () => {
    const current = new Map([["a.test.ts", 1]]);
    expect(findRegressions(current, baselineOf({ "a.test.ts": 3 }))).toEqual(
      [],
    );
  });

  test("fails a baselined file that grew", () => {
    const current = new Map([["a.test.ts", 4]]);
    expect(findRegressions(current, baselineOf({ "a.test.ts": 3 }))).toEqual([
      { file: "a.test.ts", allowed: 3, found: 4 },
    ]);
  });

  test("fails a brand-new test file, which is allowed zero", () => {
    const current = new Map([["new.test.ts", 1]]);
    expect(findRegressions(current, baselineOf({ "a.test.ts": 3 }))).toEqual([
      { file: "new.test.ts", allowed: 0, found: 1 },
    ]);
  });

  test("reports every offender, ordered by path", () => {
    const current = new Map([
      ["z.test.ts", 2],
      ["a.test.ts", 9],
    ]);
    expect(
      findRegressions(current, baselineOf({ "a.test.ts": 1 })).map(
        (r) => r.file,
      ),
    ).toEqual(["a.test.ts", "z.test.ts"]);
  });

  test("a deleted test file does not register as a regression", () => {
    expect(
      findRegressions(new Map(), baselineOf({ "gone.test.ts": 5 })),
    ).toEqual([]);
  });
});

describe("isImplausiblyClean", () => {
  test("rejects a run that found nothing while the baseline expects findings", () => {
    // The real failure this guards: CI collected zero findings and announced
    // the repo clean while 197 were sitting in the tree.
    expect(isImplausiblyClean(0, baselineOf({ "a.test.ts": 587 }))).toBe(true);
  });

  test("accepts zero once the baseline is genuinely empty", () => {
    expect(isImplausiblyClean(0, baselineOf({}))).toBe(false);
  });

  test("accepts any run that found something", () => {
    expect(isImplausiblyClean(1, baselineOf({ "a.test.ts": 587 }))).toBe(false);
  });
});

describe("sumCounts", () => {
  test("totals the per-file counts", () => {
    expect(
      sumCounts(
        new Map([
          ["a", 2],
          ["b", 5],
        ]),
      ),
    ).toBe(7);
    expect(sumCounts(new Map())).toBe(0);
  });
});
