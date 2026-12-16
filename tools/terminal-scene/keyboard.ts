// Translates the terminal's reported key chord to a Playwright keyboard press.
import { parseKey } from "@earendil-works/pi-tui";

const names = new Map([
  ["super", "Meta"],
  ["ctrl", "Control"],
  ["up", "ArrowUp"],
  ["down", "ArrowDown"],
  ["left", "ArrowLeft"],
  ["right", "ArrowRight"],
  ["clear", "Numpad5"],
  ["-", "Minus"],
  ["=", "Equal"],
  ["[", "BracketLeft"],
  ["]", "BracketRight"],
  [";", "Semicolon"],
  ["'", "Quote"],
  [",", "Comma"],
  [".", "Period"],
  ["/", "Slash"],
  ["\\", "Backslash"],
  ["`", "Backquote"],
]);

/** Keeps physical key codes for shortcuts so Chromium applies Shift to the key as well. */
export function browserKey(sequence: string): string | undefined {
  // Kitty distinguishes Meta (32) from Super (8). Chromium calls both Meta.
  const report = sequence.startsWith("\x1b[")
    ? sequence.replace(
        /;(\d+)(?=(?::[123])?[u~A-DHF]$)/,
        (field, value: string) => {
          const mods = Number(value) - 1;
          return mods & 32 ? `;${((mods & ~32) | 8) + 1}` : field;
        },
      )
    : sequence;
  const functionReport =
    report.startsWith("\x1b[") &&
    /^(1[1-57-9]|2[0134]);(\d+)~$/.exec(report.slice(2));
  if (functionReport) {
    const code = Number(functionReport[1]);
    const key =
      [11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 23, 24].indexOf(code) + 1;
    const mods = Number(functionReport[2]) - 1;
    return [
      mods & 4 && "Control",
      mods & 2 && "Alt",
      mods & 1 && "Shift",
      mods & 8 && "Meta",
      `F${key}`,
    ]
      .filter(Boolean)
      .join("+");
  }
  const chord = parseKey(report);
  // A final plus is itself the key, as in "super++".
  return chord
    ?.split(/\+(?!$)/)
    .map((part) => {
      if (/^[a-z]$/.test(part)) return `Key${part.toUpperCase()}`;
      if (/^[0-9]$/.test(part)) return `Digit${part}`;
      return names.get(part) ?? part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join("+");
}
