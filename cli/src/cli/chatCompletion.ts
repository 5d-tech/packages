// Completion at the composer caret. Workspace references stay relative to the agent.
import { formatFileReference } from "@portal-protocol/core/v1";
import { type LineState, lineOf, splitAtCursor } from "./chatInput";

export interface ChatFile {
  path: string;
  source: "workspace" | "session";
}
export interface Choice {
  value: string;
  detail: string;
}
export interface CompletionToken {
  kind: "command" | "file";
  query: string;
  range: string;
  start: number;
  end: number;
}

/** Finds the active token, keeping both sides of a mid-draft edit intact. */
export function completionToken(line: LineState): CompletionToken | undefined {
  const { before } = splitAtCursor(line);
  const after = line.value.slice(before.length);
  if (/^\/[\w-]*(?: \d*)?$/.test(before) && !after.trim())
    return {
      kind: "command",
      query: before.toLowerCase(),
      range: "",
      start: 0,
      end: line.value.length,
    };
  const match = /(?:^|\s)@([^\s@"]*)$/.exec(before);
  if (!match) return;
  const typed = match[1] ?? "";
  const suffix =
    (/^"(?:\\.|[^"\\])*"(?::L?\d+(?:-L?\d*)?)?/i.exec(after) ??
      /^[^\s@"]*/.exec(after))?.[0] ?? "";
  const range = /:(?:L)?(\d+(?:-(?:L)?\d*)?)$/i.exec(typed + suffix);
  return {
    kind: "file",
    query: typed.split(/:(?=L?\d)/i)[0] ?? "",
    range: range?.[1]?.replace(/L/gi, "") ?? "",
    start: before.length - typed.length - 1,
    end: before.length + suffix.length,
  };
}

/** Ranks a matching basename before a match elsewhere in the path. */
export function fileChoices(
  files: ChatFile[],
  token: Pick<CompletionToken, "query" | "range">,
): Choice[] {
  const query = token.query.toLowerCase();
  const ranked = files
    .flatMap((file) => {
      if (/\p{Cc}/u.test(file.path)) return [];
      const path = file.path.toLowerCase();
      if (!path.includes(query)) return [];
      const basename = path.split("/").at(-1) ?? path;
      return [
        {
          file,
          rank: basename.startsWith(query)
            ? 0
            : basename.includes(query)
              ? 1
              : 2,
        },
      ];
    })
    .sort((a, b) => a.rank - b.rank || a.file.path.localeCompare(b.file.path));
  return ranked.map(({ file }) => {
    const name = /[\s"]/.test(file.path)
      ? JSON.stringify(file.path)
      : file.path;
    const range = token.range ? `:${token.range}` : "";
    return {
      value:
        file.source === "workspace"
          ? `@${name}${range}`
          : formatFileReference(file.path) +
            (token.range ? ` (lines ${token.range})` : ""),
      detail: file.source,
    };
  });
}

/** Completes a token in place and leaves the caret just after the insertion. */
export function completeChoice(
  line: LineState,
  token: CompletionToken,
  choice: Choice,
): LineState {
  const prefix = line.value.slice(0, token.start) + choice.value;
  return { ...lineOf(prefix), value: prefix + line.value.slice(token.end) };
}
