// What an assistant message says about files and cards, read when the
// message ends, before its `messageEnd`.
//
// - Files: a message that names a file in the session files folder, as
//   `files:<path>`, as an absolute path or `file://` URL inside the folder,
//   or as a bare relative path that exists there, gets the file published
//   first, so the reference resolves at its place in the log. A file it
//   names by path (not `files:`) is also added after the text as a
//   `resource` block, which clients show as an attachment.
// - Cards: an ```html fenced block whose body starts with `<` becomes an
//   HTML card after the text, at most two per message (`htmlFenceCards`).
//
// The text itself is never changed: its deltas are already on the wire,
// and `messageEnd` must agree with them (Portal.md, "Losslessness"). New
// blocks go after it. Code (fenced blocks and inline spans) is skipped when
// looking for paths.

import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  fileResource,
  isUploadPath,
  parseFileReference,
  validFilePath,
} from "@portal-protocol/core/v1";
import { publishFromRoot } from "./file-tools.ts";
import type { SceneSlot } from "./scenes.ts";

/** The most cards one message may add from its fenced blocks. */
export const MAX_FENCE_CARDS = 2;

/** The text with fenced code blocks and inline code spans blanked out, so
 * that a path inside code is not taken for a reference. Lengths are kept. */
export function withoutCode(text: string): string {
  const lines = text.split("\n");
  let fence: string | undefined;
  const kept = lines.map((line) => {
    const opener = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence === undefined && opener) {
      fence = opener;
      return " ".repeat(line.length);
    }
    if (fence !== undefined) {
      const closer = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line)?.[1];
      if (closer && closer[0] === fence[0] && closer.length >= fence.length)
        fence = undefined;
      return " ".repeat(line.length);
    }
    return line.replace(/(`+)[^`]*?\1/gu, (span) => " ".repeat(span.length));
  });
  return kept.join("\n");
}

/** A file the message names, by its session file path. */
export type NamedFile = { path: string; byPath: boolean };

/** True for a regular file at `path` inside `root`. */
function isFileIn(root: string, path: string): boolean {
  if (!validFilePath(path) || isUploadPath(path)) return false;
  try {
    return statSync(join(root, ...path.split("/"))).isFile();
  } catch {
    return false;
  }
}

/** Where a token ends: whitespace, or one of `)]>"'`<`. */
const TOKEN = /[^\s)\]>"'`<]+/u;

/**
 * The session files that `text` names: `files:<path>` references, absolute
 * paths and `file://` URLs inside `root`, and bare relative paths with an
 * extension that exist in `root` and not in `workspace`. Only files that
 * exist; each path once.
 */
export function namedFiles(
  text: string,
  root: string,
  workspace: string,
): NamedFile[] {
  const prose = withoutCode(text);
  const base = resolve(root);
  const found = new Map<string, NamedFile>();
  const add = (path: string, byPath: boolean) => {
    if (!isFileIn(base, path)) return;
    const seen = found.get(path);
    if (!seen || (byPath && !seen.byPath)) found.set(path, { path, byPath });
  };
  const trim = (token: string) => token.replace(/[.,;:!?]+$/u, "");

  for (const match of prose.matchAll(/files:[^\s)\]>"'`<]+/gu)) {
    const ref = parseFileReference(trim(match[0]));
    if (ref) add(ref.path, false);
  }
  for (const prefix of [`file://${base}/`, `${base}/`]) {
    let at = prose.indexOf(prefix);
    while (at !== -1) {
      const before = at > 0 ? prose[at - 1] : "";
      const bare = prefix.startsWith("/");
      if (!bare || !before || !/[A-Za-z0-9/:]/u.test(before)) {
        const rest = TOKEN.exec(prose.slice(at + prefix.length))?.[0] ?? "";
        let path = trim(rest);
        if (!bare) {
          try {
            path = decodeURIComponent(path);
          } catch {
            path = "";
          }
        }
        if (path) add(path, true);
      }
      at = prose.indexOf(prefix, at + prefix.length);
    }
  }
  for (const match of prose.matchAll(
    /(?:^|[\s([<"'*])(\.\/)?([A-Za-z0-9_][^\s)\]>"'`<:]*\.[A-Za-z0-9]+)/gu,
  )) {
    const path = trim(match[2] ?? "");
    if (!path || path.startsWith("/")) continue;
    if (resolve(workspace) !== base && existsSync(join(workspace, path)))
      continue;
    add(path, true);
  }
  return [...found.values()];
}

/** The markup of each top-level ```html fenced block whose body starts
 * with `<`, in order. A message keeps at most `MAX_FENCE_CARDS` of them as
 * cards, counting only those it accepts. Fences follow CommonMark: an
 * ```html block inside another fence (an example in a ~~~ block, say) is
 * part of that code, not a card. */
export function htmlFenceCards(text: string): string[] {
  const cards: string[] = [];
  let open: { mark: string; html: boolean; body: string[] } | undefined;
  for (const line of text.split("\n")) {
    if (open === undefined) {
      const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      const mark = opener?.[1];
      const info = (opener?.[2] ?? "").trim();
      // A backtick fence's info string has no backticks.
      if (mark && !(mark[0] === "`" && info.includes("`")))
        open = {
          mark,
          html: mark[0] === "`" && info.toLowerCase() === "html",
          body: [],
        };
      continue;
    }
    const closer = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line)?.[1];
    if (
      closer &&
      closer[0] === open.mark[0] &&
      closer.length >= open.mark.length
    ) {
      const body = open.body.join("\n").trim();
      if (open.html && body.startsWith("<")) cards.push(body);
      open = undefined;
      continue;
    }
    open.body.push(line);
  }
  return cards;
}

/**
 * A Pi extension that, when an assistant message ends, publishes the
 * session files it names and queues a `resource` block for each one named
 * by path (`slot.messageBlocks`). `root` is the files folder, `workspace`
 * the working directory. A file that cannot be published is left as text.
 */
export function fileReferences(
  slot: SceneSlot,
  root: string,
  workspace: string,
): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("message_end", async (event) => {
      if (event.message.role !== "assistant" || !slot.turn) return undefined;
      const text = event.message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("");
      const turn = slot.turn;
      for (const file of namedFiles(text, root, workspace)) {
        try {
          // Published once per path and turn, unless the model publishes
          // again; a path already current stays as it is.
          if (turn.fileInfo(file.path) === undefined)
            await publishFromRoot(turn, root, file.path);
          if (file.byPath) slot.messageBlocks.push(fileResource(file.path));
        } catch (error) {
          console.error(
            `portal-pi: turn ${turn.turnId}: ${file.path} was not published: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return undefined;
    });
  };
}
