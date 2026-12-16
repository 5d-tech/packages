// Regression cases for terminal shortcuts that the browser must receive with modifiers.
import { expect, test } from "bun:test";
import { browserKey } from "./keyboard.ts";

test.each([
  ["\x1b[17;2~", "Shift+F6"],
  ["\x1b[107;9u", "Meta+KeyK"],
  ["\x1b[107;33u", "Meta+KeyK"],
  ["\x1b[107;10u", "Shift+Meta+KeyK"],
  ["\x1b[13;9u", "Meta+Enter"],
  ["\x1b[13;5u", "Control+Enter"],
  ["\x1b[13;2u", "Shift+Enter"],
  ["\x1b[107;5u", "Control+KeyK"],
  ["\x0b", "Control+KeyK"],
  ["\x1b[110;3u", "Alt+KeyN"],
  ["\x1b[1;10D", "Shift+Meta+ArrowLeft"],
  ["\x1b[43;9u", "Meta++"],
  ["\x1b[99;5u", "Control+KeyC"],
  ["\x1b[99;6u", "Shift+Control+KeyC"],
  ["\x1b[99;9u", "Meta+KeyC"],
  ["\x1b[Z", "Shift+Tab"],
  ["\x1b[17~", "F6"],
  ["\x1b[18~", "F7"],
])("forwards %j as %s", (sequence, chord) => {
  expect(browserKey(sequence)).toBe(chord);
});
