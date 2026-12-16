// Keyboard editing, display-cell wrapping and scroll geometry for the Ink chat.
import { stripVTControlCharacters } from "node:util";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import { isPrintableInputSequence } from "./chat";

const segmenter = new Intl.Segmenter();

/** Cursor movement and wrapping must keep a visible character together. */
function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

/** An editable field and the cursor's grapheme offset. */
export interface LineState {
  value: string;
  cursor: number;
}

/** One editing operation on a {@link LineState}. */
export type LineEdit =
  | { kind: "insert"; text: string }
  | { kind: "backspace" }
  | { kind: "delete" }
  | { kind: "left" }
  | { kind: "right" }
  | { kind: "home" }
  | { kind: "end" }
  | { kind: "clear" }
  | { kind: "deleteWord" };

/** The key flags of Ink's `useInput` that the line editor reads. */
export interface LineKey {
  leftArrow: boolean;
  rightArrow: boolean;
  home: boolean;
  end: boolean;
  backspace: boolean;
  delete: boolean;
  ctrl: boolean;
  meta: boolean;
}

/** A field holding `value` with the cursor at its end. */
export function lineOf(value: string): LineState {
  return { value, cursor: graphemes(value).length };
}

/**
 * Text as it may enter a one-line field: line breaks (a multi-line paste)
 * become spaces, and every other control character is dropped.
 */
export function sanitizeLineText(text: string): string {
  return Array.from(text.replace(/\r\n|\r|\n/g, " "))
    .filter((char) => isPrintableInputSequence(char))
    .join("");
}

/** The Emacs-style control shortcuts terminals and shells share. */
const CTRL_EDITS = new Map<string, LineEdit>([
  ["a", { kind: "home" }],
  ["e", { kind: "end" }],
  ["u", { kind: "clear" }],
  ["w", { kind: "deleteWord" }],
  ["d", { kind: "delete" }],
  ["h", { kind: "backspace" }],
  ["b", { kind: "left" }],
  ["f", { kind: "right" }],
]);

/** Maps a navigation or deletion key to its edit, or undefined. */
function namedKeyEdit(key: LineKey): LineEdit | undefined {
  if (key.backspace) return { kind: "backspace" };
  if (key.delete) return { kind: "delete" };
  if (key.leftArrow) return { kind: "left" };
  if (key.rightArrow) return { kind: "right" };
  if (key.home) return { kind: "home" };
  if (key.end) return { kind: "end" };
  return undefined;
}

/**
 * Maps one `useInput` event to a line edit, or undefined when the event is
 * not an edit (Tab, Enter, arrows the transcript owns, an escape sequence).
 */
export function lineEditForKey(
  input: string,
  key: LineKey,
): LineEdit | undefined {
  if (key.ctrl) return CTRL_EDITS.get(input);
  const named = namedKeyEdit(key);
  if (named !== undefined) return named;
  if (key.meta || !isPrintableInputSequence(input)) return undefined;
  return { kind: "insert", text: input };
}

/** A chunk of typed input split at its first line break. */
export interface TypedChunk {
  /** The text before the line break (the whole chunk when there is none). */
  text: string;
  /** True when the chunk held a line break, i.e. Enter was part of it. */
  submits: boolean;
}

/**
 * Splits one input chunk at its first line break. A terminal, a script, or a
 * fast typist can deliver text and the Enter that follows it in a single
 * read (`"Say hi\r"`), which the TUI library then reports as one input
 * string instead of a text event plus a Return key. Text after the first
 * break is dropped: a one-line field submits once per chunk.
 */
export function splitTypedChunk(input: string): TypedChunk {
  const breakAt = input.search(/[\r\n]/);
  if (breakAt < 0) return { text: input, submits: false };
  return { text: input.slice(0, breakAt), submits: true };
}

/** The key flags the chat screen routes on, beyond the line editor's. */
export interface ChatKey extends LineKey {
  tab: boolean;
  return: boolean;
  shift?: boolean;
  upArrow: boolean;
  downArrow: boolean;
  pageUp: boolean;
  pageDown: boolean;
}

/** What one key event means to the chat screen. */
export type ChatKeyAction =
  | { kind: "switchFocus" }
  | { kind: "openScene" }
  | { kind: "submit" }
  | { kind: "newline" }
  /** Scroll the conversation; positive is toward older text. */
  | { kind: "scroll"; unit: "row" | "page"; direction: 1 | -1 }
  /** Edit the focused field, then submit it when the chunk held an Enter. */
  | { kind: "type"; edit: LineEdit | undefined; submits: boolean };

/**
 * Decides what one `useInput` event does: Tab switches fields, Enter submits,
 * the arrow and page keys scroll, and everything else is typing.
 */
export function chatKeyAction(input: string, key: ChatKey): ChatKeyAction {
  // Traditional terminals send GS. Kitty reports the bracket and its modifier.
  if (
    input === "\x1d" ||
    (input === "]" && key.ctrl && !key.shift && !key.meta)
  )
    return { kind: "openScene" };
  if (key.tab) return { kind: "switchFocus" };
  if (key.return) return { kind: key.meta || key.shift ? "newline" : "submit" };
  if (key.pageUp) return { kind: "scroll", unit: "page", direction: 1 };
  if (key.pageDown) return { kind: "scroll", unit: "page", direction: -1 };
  if (key.upArrow) return { kind: "scroll", unit: "row", direction: 1 };
  if (key.downArrow) return { kind: "scroll", unit: "row", direction: -1 };
  // Text and the Enter after it can arrive as one chunk; see splitTypedChunk.
  const chunk = splitTypedChunk(input);
  return {
    kind: "type",
    edit: lineEditForKey(chunk.text, key),
    submits: chunk.submits,
  };
}

/** The start of the word left of `cursor`, skipping the spaces before it. */
function wordStart(chars: readonly string[], cursor: number): number {
  let at = cursor;
  while (at > 0 && /\s/u.test(chars[at - 1] ?? "")) at -= 1;
  while (at > 0 && !/\s/u.test(chars[at - 1] ?? "")) at -= 1;
  return at;
}

/** Applies one edit and returns the new field; the input is never mutated. */
export function applyLineEdit(
  state: LineState,
  edit: LineEdit,
  multiline = false,
): LineState {
  const chars = graphemes(state.value);
  const cursor = Math.min(Math.max(state.cursor, 0), chars.length);
  const join = (next: readonly string[], at: number): LineState => ({
    value: next.join(""),
    cursor: at,
  });
  switch (edit.kind) {
    case "insert": {
      const inserted = multiline
        ? stripVTControlCharacters(edit.text)
            .replace(/\r\n?/g, "\n")
            .split("\n")
            .map((line) => sanitizeLineText(line.replaceAll("\t", "    ")))
            .join("\n")
        : sanitizeLineText(edit.text);
      const prefix = chars.slice(0, cursor).join("") + inserted;
      return {
        value: prefix + chars.slice(cursor).join(""),
        cursor: graphemes(prefix).length,
      };
    }
    case "backspace":
      return cursor === 0
        ? join(chars, cursor)
        : join(
            [...chars.slice(0, cursor - 1), ...chars.slice(cursor)],
            cursor - 1,
          );
    case "delete":
      return join(
        [...chars.slice(0, cursor), ...chars.slice(cursor + 1)],
        cursor,
      );
    case "left":
      return join(chars, Math.max(cursor - 1, 0));
    case "right":
      return join(chars, Math.min(cursor + 1, chars.length));
    case "home":
      return join(chars, 0);
    case "end":
      return join(chars, chars.length);
    case "clear":
      return { value: "", cursor: 0 };
    case "deleteWord": {
      const start = wordStart(chars, cursor);
      return join([...chars.slice(0, start), ...chars.slice(cursor)], start);
    }
  }
}

/** A field cut around its cursor: the text before, the cursor cell, the text after. */
export interface CursorSplit {
  before: string;
  /** The character under the cursor; a space when the cursor is past the end. */
  at: string;
  after: string;
}

/** Splits a field around its cursor so the UI can draw the cursor cell. */
export function splitAtCursor(state: LineState): CursorSplit {
  const chars = graphemes(state.value);
  return {
    before: chars.slice(0, state.cursor).join(""),
    at: chars[state.cursor] ?? " ",
    after: chars.slice(state.cursor + 1).join(""),
  };
}

/** Wraps plain text to terminal cells, keeping indentation in preformatted lines. */
export function wrapTranscript(
  text: string,
  width: number,
  preformatted = false,
): string[] {
  return wrapAnsi(text, Math.max(1, Math.floor(width)), {
    hard: true,
    trim: !preformatted,
    wordWrap: !preformatted,
  }).split("\n");
}

/** One display line of the editor. Only the active row has a cursor. */
export interface EditorRow {
  text: string;
  cursor?: CursorSplit;
}

/** Logical offsets and text of each soft-wrapped row in the draft. */
function editorLayout(line: LineState, width: number) {
  const rows: { text: string; start: number }[] = [];
  let start = 0;
  let text = "";
  let cells = 0;
  const chars = graphemes(line.value);
  for (let i = 0; i <= chars.length; i++) {
    const char = chars[i];
    const end = char === undefined || char === "\n";
    const size = end ? 1 : stringWidth(char);
    if (cells && cells + size > Math.max(1, width)) {
      rows.push({ start, text });
      start = i;
      text = "";
      cells = 0;
    }
    if (end) {
      rows.push({ start, text });
      start = i + 1;
      text = "";
      cells = 0;
    } else {
      text += char;
      cells += size;
    }
  }
  const active = rows.findLastIndex((row) => row.start <= line.cursor);
  return { rows, active };
}

/** Shows at most height rows, keeping the caret on screen during edits. */
export function editorWindow(
  line: LineState,
  width: number,
  height: number,
): EditorRow[] {
  const { rows, active } = editorLayout(line, width);
  const top = Math.max(0, active - height + 1);
  return rows.slice(top, top + height).map(({ text, start }, i) =>
    i + top === active
      ? {
          text,
          cursor: splitAtCursor({ value: text, cursor: line.cursor - start }),
        }
      : { text },
  );
}

/** Moves the caret through a multiline draft at its current display column. */
export function moveEditorRow(
  line: LineState,
  width: number,
  direction: number,
): LineState | undefined {
  const { rows, active } = editorLayout(line, width);
  if (rows.length < 2) return;
  const current = rows[active];
  const next = rows[active + direction];
  if (!current || !next) return line;
  const column = stringWidth(
    graphemes(current.text)
      .slice(0, line.cursor - current.start)
      .join(""),
  );
  const chars = graphemes(next.text);
  let cells = 0;
  let offset = 0;
  for (const char of chars) {
    cells += stringWidth(char);
    if (cells > column) break;
    offset++;
  }
  const cursor = Math.min(
    next.start + offset,
    (rows[active + direction + 1]?.start ?? Infinity) - 1,
  );
  return { value: line.value, cursor };
}

/** Null follows live output. A fixed top row keeps the reading position when replies arrive. */
export function transcriptTop(
  total: number,
  height: number,
  anchor: number | null,
): number {
  const last = Math.max(0, total - height);
  return Math.max(0, Math.min(anchor ?? last, last));
}
