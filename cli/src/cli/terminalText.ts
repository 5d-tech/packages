// Makes untrusted text safe to print to the developer's terminal.
//
// Text that a bundle or a remote server controls (agent names, the guest's
// agrt log) can hold terminal control sequences: OSC 52 writes the host
// clipboard, others retitle the window, move the cursor, or hide text. Each
// control code point is shown as a visible `\uXXXX` escape instead, so the
// terminal prints it rather than acting on it.

/** Escapes terminal and bidi-control code points in remote metadata. */
export function terminalSafeMetadata(value: string): string {
  return Array.from(value, escapeControl).join("");
}

/**
 * Escapes control code points in log text from the guest, like
 * {@link terminalSafeMetadata}, but keeps line feeds, tabs, and SGR color
 * sequences, so the log still reads as a log.
 */
export function terminalSafeLog(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const sgr = sgrLengthAt(text, i);
    if (sgr > 0) {
      out += text.slice(i, i + sgr);
      i += sgr;
      continue;
    }
    const char = String.fromCodePoint(text.codePointAt(i) ?? 0);
    out += char === "\n" || char === "\t" ? char : escapeControl(char);
    i += char.length;
  }
  return out;
}

/**
 * The length of the SGR sequence (`ESC [ <digits and ;> m`) at `i`, or 0
 * when there is none or it holds a parameter outside {@link sgrIsSafe}. The
 * guest's log uses SGR for colored output, so a safe one passes through
 * unchanged. An unsafe one (conceal, blink, reverse) gets its ESC escaped
 * like any other control code point.
 */
function sgrLengthAt(text: string, i: number): number {
  if (text[i] !== "\u001b" || text[i + 1] !== "[") return 0;
  let end = i + 2;
  while (end < text.length && /[0-9;]/.test(text[end] ?? "")) end += 1;
  if (text[end] !== "m") return 0;
  return sgrIsSafe(text.slice(i + 2, end)) ? end + 1 - i : 0;
}

/** True for a plain SGR parameter: reset, bold, dim, italic, underline, their resets, or a basic color. */
function isPlainSgr(n: number): boolean {
  return (
    n <= 4 ||
    (n >= 22 && n <= 24) ||
    (n >= 30 && n <= 37) ||
    n === 39 ||
    (n >= 40 && n <= 47) ||
    n === 49 ||
    (n >= 90 && n <= 97) ||
    (n >= 100 && n <= 107)
  );
}

/**
 * True when every parameter of an SGR sequence only sets a visible color or
 * a harmless style. The allowed set is 0 (reset), 1 bold, 2 dim, 3 italic,
 * 4 underline, 22-24, 30-37, 39, 40-47, 49, 90-97, 100-107, and 38/48 with
 * `5;n` or `2;r;g;b` (n, r, g, b in 0-255). Others, such as 8 (conceal),
 * could hide what the terminal shows. An empty parameter means 0.
 */
function sgrIsSafe(params: string): boolean {
  const values = params.split(";").map((p) => (p === "" ? 0 : Number(p)));
  const channel = (n: number | undefined) =>
    n !== undefined && n >= 0 && n <= 255;
  for (let i = 0; i < values.length; i += 1) {
    const n = values[i] ?? 0;
    if (n === 38 || n === 48) {
      const mode = values[i + 1];
      if (mode === 5 && channel(values[i + 2])) i += 2;
      else if (
        mode === 2 &&
        channel(values[i + 2]) &&
        channel(values[i + 3]) &&
        channel(values[i + 4])
      )
        i += 4;
      else return false;
    } else if (!isPlainSgr(n)) return false;
  }
  return true;
}

/** The `\uXXXX` escape for a control code point; any other character as-is. */
function escapeControl(character: string): string {
  const code = character.codePointAt(0) ?? 0;
  return isTerminalControlCodePoint(code)
    ? `\\u${code.toString(16).padStart(4, "0")}`
    : character;
}

/** True for C0/C1 controls, line separators, and bidi-formatting controls. */
function isTerminalControlCodePoint(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}
