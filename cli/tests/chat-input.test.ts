// Unit tests for the chat TUI's pure helpers: the one-line editor that
// replaces a TUI library's text input, and the transcript wrapping and
// windowing that replace its scroll box.

import { describe, expect, test } from "bun:test";
import {
  applyLineEdit,
  type ChatKey,
  chatKeyAction,
  editorWindow,
  type LineKey,
  lineEditForKey,
  lineOf,
  moveEditorRow,
  sanitizeLineText,
  splitAtCursor,
  splitTypedChunk,
  transcriptTop,
  wrapTranscript,
} from "../src/cli/chatInput";

/** A `useInput` key with every flag off except the ones given. */
function keyWith(flags: Partial<LineKey> = {}): LineKey {
  return {
    leftArrow: false,
    rightArrow: false,
    home: false,
    end: false,
    backspace: false,
    delete: false,
    ctrl: false,
    meta: false,
    ...flags,
  };
}

describe("lineEditForKey", () => {
  test("printable input inserts; escape sequences and meta chords do not", () => {
    expect(lineEditForKey("a", keyWith())).toEqual({
      kind: "insert",
      text: "a",
    });
    expect(lineEditForKey("héllo 😀", keyWith())).toEqual({
      kind: "insert",
      text: "héllo 😀",
    });
    expect(lineEditForKey("\x1B[A", keyWith())).toBeUndefined();
    expect(lineEditForKey("b", keyWith({ meta: true }))).toBeUndefined();
    expect(lineEditForKey("", keyWith())).toBeUndefined();
  });

  test("navigation and deletion keys map to their edits", () => {
    expect(lineEditForKey("", keyWith({ backspace: true }))).toEqual({
      kind: "backspace",
    });
    expect(lineEditForKey("", keyWith({ delete: true }))).toEqual({
      kind: "delete",
    });
    expect(lineEditForKey("", keyWith({ leftArrow: true }))).toEqual({
      kind: "left",
    });
    expect(lineEditForKey("", keyWith({ rightArrow: true }))).toEqual({
      kind: "right",
    });
    expect(lineEditForKey("", keyWith({ home: true }))).toEqual({
      kind: "home",
    });
    expect(lineEditForKey("", keyWith({ end: true }))).toEqual({ kind: "end" });
  });

  test("control chords follow the shell conventions and never insert", () => {
    expect(lineEditForKey("a", keyWith({ ctrl: true }))).toEqual({
      kind: "home",
    });
    expect(lineEditForKey("e", keyWith({ ctrl: true }))).toEqual({
      kind: "end",
    });
    expect(lineEditForKey("u", keyWith({ ctrl: true }))).toEqual({
      kind: "clear",
    });
    expect(lineEditForKey("w", keyWith({ ctrl: true }))).toEqual({
      kind: "deleteWord",
    });
    expect(lineEditForKey("x", keyWith({ ctrl: true }))).toBeUndefined();
  });
});

describe("applyLineEdit", () => {
  test("inserts at the cursor and advances it", () => {
    const state = applyLineEdit(
      { value: "hd", cursor: 1 },
      { kind: "insert", text: "ol" },
    );
    expect(state).toEqual({ value: "hold", cursor: 3 });
  });

  test("a pasted line break becomes a space and control characters drop", () => {
    expect(sanitizeLineText("a\r\nb\nc\td\x07")).toBe("a b cd");
    expect(applyLineEdit(lineOf(""), { kind: "insert", text: "x\ny" })).toEqual(
      {
        value: "x y",
        cursor: 3,
      },
    );
  });

  test("backspace and delete remove on each side and stop at the ends", () => {
    expect(
      applyLineEdit({ value: "abc", cursor: 2 }, { kind: "backspace" }),
    ).toEqual({
      value: "ac",
      cursor: 1,
    });
    expect(
      applyLineEdit({ value: "abc", cursor: 0 }, { kind: "backspace" }),
    ).toEqual({
      value: "abc",
      cursor: 0,
    });
    expect(
      applyLineEdit({ value: "abc", cursor: 1 }, { kind: "delete" }),
    ).toEqual({
      value: "ac",
      cursor: 1,
    });
    expect(
      applyLineEdit({ value: "abc", cursor: 3 }, { kind: "delete" }),
    ).toEqual({
      value: "abc",
      cursor: 3,
    });
  });

  test("the cursor moves by code point and clamps", () => {
    const emoji = lineOf("a😀");
    expect(emoji.cursor).toBe(2);
    expect(applyLineEdit(emoji, { kind: "backspace" })).toEqual({
      value: "a",
      cursor: 1,
    });
    expect(applyLineEdit(emoji, { kind: "right" }).cursor).toBe(2);
    expect(
      applyLineEdit({ value: "ab", cursor: 0 }, { kind: "left" }).cursor,
    ).toBe(0);
    expect(
      applyLineEdit({ value: "ab", cursor: 1 }, { kind: "home" }).cursor,
    ).toBe(0);
    expect(
      applyLineEdit({ value: "ab", cursor: 0 }, { kind: "end" }).cursor,
    ).toBe(2);
    expect(
      applyLineEdit({ value: "ab", cursor: 99 }, { kind: "left" }).cursor,
    ).toBe(1);
  });

  test("clear empties the field; deleteWord removes the word left of the cursor", () => {
    expect(applyLineEdit(lineOf("hello"), { kind: "clear" })).toEqual({
      value: "",
      cursor: 0,
    });
    expect(applyLineEdit(lineOf("say hi  "), { kind: "deleteWord" })).toEqual({
      value: "say ",
      cursor: 4,
    });
    expect(
      applyLineEdit({ value: "say hi", cursor: 3 }, { kind: "deleteWord" }),
    ).toEqual({
      value: " hi",
      cursor: 0,
    });
  });

  test("splitAtCursor exposes the cursor cell, a space past the end", () => {
    expect(splitAtCursor({ value: "abc", cursor: 1 })).toEqual({
      before: "a",
      at: "b",
      after: "c",
    });
    expect(splitAtCursor(lineOf("ab"))).toEqual({
      before: "ab",
      at: " ",
      after: "",
    });
  });
});

describe("splitTypedChunk", () => {
  test("text and the Enter after it can arrive as one chunk", () => {
    expect(splitTypedChunk("Say hi\r")).toEqual({
      text: "Say hi",
      submits: true,
    });
    expect(splitTypedChunk("Say hi\r\nmore")).toEqual({
      text: "Say hi",
      submits: true,
    });
    expect(splitTypedChunk("\n")).toEqual({ text: "", submits: true });
    expect(splitTypedChunk("Say hi")).toEqual({
      text: "Say hi",
      submits: false,
    });
  });
});

describe("chatKeyAction", () => {
  /** A chat key with every flag off except the ones given. */
  function chatKey(flags: Partial<ChatKey> = {}): ChatKey {
    return {
      ...keyWith(),
      tab: false,
      return: false,
      upArrow: false,
      downArrow: false,
      pageUp: false,
      pageDown: false,
      ...flags,
    };
  }

  test("Tab switches fields and Enter submits", () => {
    expect(chatKeyAction("", chatKey({ tab: true }))).toEqual({
      kind: "switchFocus",
    });
    expect(chatKeyAction("\r", chatKey({ return: true }))).toEqual({
      kind: "submit",
    });
  });

  test("Ctrl+] opens the scene with either terminal encoding; ] alone types normally", () => {
    expect(chatKeyAction("\x1d", chatKey())).toEqual({ kind: "openScene" });
    expect(chatKeyAction("]", chatKey({ ctrl: true }))).toEqual({
      kind: "openScene",
    });
    expect(chatKeyAction("]", chatKey())).toMatchObject({
      kind: "type",
      edit: { kind: "insert", text: "]" },
    });
  });

  test("arrow and page keys scroll, up toward older text", () => {
    expect(chatKeyAction("", chatKey({ pageUp: true }))).toEqual({
      kind: "scroll",
      unit: "page",
      direction: 1,
    });
    expect(chatKeyAction("", chatKey({ pageDown: true }))).toEqual({
      kind: "scroll",
      unit: "page",
      direction: -1,
    });
    expect(chatKeyAction("", chatKey({ upArrow: true }))).toEqual({
      kind: "scroll",
      unit: "row",
      direction: 1,
    });
    expect(chatKeyAction("", chatKey({ downArrow: true }))).toEqual({
      kind: "scroll",
      unit: "row",
      direction: -1,
    });
  });

  test("typing edits, and a chunk that ends in Enter also submits", () => {
    expect(chatKeyAction("a", chatKey())).toEqual({
      kind: "type",
      edit: { kind: "insert", text: "a" },
      submits: false,
    });
    expect(chatKeyAction("Say hi\r", chatKey())).toEqual({
      kind: "type",
      edit: { kind: "insert", text: "Say hi" },
      submits: true,
    });
    expect(chatKeyAction("\x1B[99~", chatKey())).toEqual({
      kind: "type",
      edit: undefined,
      submits: false,
    });
  });
});

describe("wrapTranscript", () => {
  test("moves whole words to the next row and keeps explicit breaks", () => {
    expect(wrapTranscript("you > say hi to everyone", 12)).toEqual([
      "you > say hi",
      "to everyone",
    ]);
    expect(wrapTranscript("a\n\nb", 10)).toEqual(["a", "", "b"]);
  });

  test("cuts a word longer than a row", () => {
    expect(wrapTranscript("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrapTranscript("x abcdefgh", 4)).toEqual(["x", "abcd", "efgh"]);
  });

  test("a zero or fractional width still terminates", () => {
    expect(wrapTranscript("ab", 0)).toEqual(["a", "b"]);
    expect(wrapTranscript("ab cd", 2.9)).toEqual(["ab", "cd"]);
  });
});

test("new output holds the reading position until the reader returns to live", () => {
  expect(transcriptTop(8, 3, null)).toBe(5);
  expect(transcriptTop(12, 3, 4)).toBe(4);
  expect(transcriptTop(12, 3, null)).toBe(9);
  expect(transcriptTop(2, 3, 5)).toBe(0);
});

test("multiline paste retains lines and indentation, and emoji occupy real terminal cells", () => {
  const draft = applyLineEdit(
    lineOf(""),
    { kind: "insert", text: "a\r\n  中👩‍💻" },
    true,
  );
  expect(draft).toEqual({ value: "a\n  中👩‍💻", cursor: 6 });
  expect(applyLineEdit(draft, { kind: "backspace" }).value).toBe("a\n  中");
  expect(editorWindow(draft, 4, 2)).toEqual([
    { text: "  中" },
    { text: "👩‍💻", cursor: { before: "👩‍💻", at: " ", after: "" } },
  ]);
  expect(wrapTranscript("中中中", 4)).toEqual(["中中", "中"]);
  expect(wrapTranscript("  a  b", 8, true)).toEqual(["  a  b"]);
  expect(editorWindow({ ...lineOf("abcdefghij"), cursor: 1 }, 4, 1)).toEqual([
    { text: "abcd", cursor: { before: "a", at: "b", after: "cd" } },
  ]);
});

test("arrow keys keep the display column in soft-wrapped and multiline drafts", () => {
  const draft = lineOf("中a\n123\nab");
  expect(moveEditorRow(draft, 8, -1)?.cursor).toBe(5);
  expect(moveEditorRow({ ...draft, cursor: 5 }, 8, -1)?.cursor).toBe(1);
  expect(moveEditorRow(lineOf("123456"), 3, -1)?.cursor).toBe(3);
  expect(moveEditorRow(lineOf("short"), 10, -1)).toBeUndefined();
});

test("vertical movement round trips at an exact wrap boundary", () => {
  const end = lineOf("abc");
  const up = moveEditorRow(end, 3, -1);
  if (!up) throw new Error("missing previous row");
  expect(moveEditorRow(up, 3, 1)).toEqual(end);
});
