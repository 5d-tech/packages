// Shared terminal rendering for typed bundle validation issues.
//
// Keeping this in one place makes `check`, `publish`, and remote `run` report
// bundle-content failures with the same stable `CODE (path): message` shape.

/** Renders bundle issues as indented, human-readable terminal lines. */
export function formatBundleIssueLines(
  issues: ReadonlyArray<{ code: string; path?: string; message: string }>,
  indent = "  ",
): string[] {
  return issues.map((issue) =>
    issue.path
      ? `${indent}${issue.code} (${issue.path}): ${issue.message}`
      : `${indent}${issue.code}: ${issue.message}`,
  );
}
