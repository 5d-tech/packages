// terminalSafeLog: SGR color passes through, anything that could hide or
// rewrite what the terminal shows is escaped.

import { expect, test } from "bun:test";
import { terminalSafeLog } from "../src/cli/terminalText";

const ESC = "\u001b";

test("keeps safe SGR styles and colors", () => {
  for (const seq of [
    "[0m",
    "[m",
    "[1;31m",
    "[2m",
    "[3m",
    "[4m",
    "[22m",
    "[24m",
    "[39m",
    "[49m",
    "[90m",
    "[107m",
    "[38;5;208m",
    "[48;2;1;2;255m",
    "[1;38;2;10;20;30;4m",
  ]) {
    const text = `a${ESC}${seq}b`;
    expect(terminalSafeLog(text)).toBe(text);
  }
});

test("escapes SGR that hides, blinks, reverses or is malformed", () => {
  for (const seq of [
    "[8m",
    "[1;8m",
    "[008m",
    "[5m",
    "[7m",
    "[9m",
    "[28m",
    "[53m",
    "[38m",
    "[38;5m",
    "[38;5;256m",
    "[38;2;1;2m",
    "[38;7;1m",
    "[48;2;1;2;300m",
  ]) {
    expect(terminalSafeLog(`a${ESC}${seq}b`)).toBe(`a\\u001b${seq}b`);
  }
});

test("still escapes other controls and keeps newline and tab", () => {
  expect(terminalSafeLog(`x\n\t${ESC}]52;c;AA==\u0007`)).toBe(
    "x\n\t\\u001b]52;c;AA==\\u0007",
  );
});
