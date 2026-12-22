// Shared terminal UI primitives: ANSI styling (NO_COLOR-aware), relative time
// and byte formatting, a single-line stderr spinner, an arrow-key interactive
// picker, and actionable CLI error formatting.
//
// Uses only Node built-ins so the bundled CLI stays dependency-light and works
// identically under Node and Bun.

import { emitKeypressEvents, type Key } from "node:readline";

/** Minimal writable stream shape the UI helpers need (injectable in tests). */
export interface WritableTerminal {
  isTTY?: boolean;
  write(chunk: string): void;
}

/** True when ANSI colors should be emitted on `stream`. */
export function isColorEnabled(
  stream: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") return true;
  return Boolean(stream.isTTY);
}

function wrapAnsiCode(
  open: string,
  close: string,
  text: string,
  stream?: { isTTY?: boolean },
): string {
  return isColorEnabled(stream) ? `\x1b[${open}m${text}\x1b[${close}m` : text;
}

/** Subtle ANSI styles that collapse to plain text when color is disabled. */
export const style = {
  bold: (text: string, stream?: { isTTY?: boolean }) =>
    wrapAnsiCode("1", "22", text, stream),
  dim: (text: string, stream?: { isTTY?: boolean }) =>
    wrapAnsiCode("2", "22", text, stream),
  red: (text: string, stream?: { isTTY?: boolean }) =>
    wrapAnsiCode("31", "39", text, stream),
  green: (text: string, stream?: { isTTY?: boolean }) =>
    wrapAnsiCode("32", "39", text, stream),
  yellow: (text: string, stream?: { isTTY?: boolean }) =>
    wrapAnsiCode("33", "39", text, stream),
  cyan: (text: string, stream?: { isTTY?: boolean }) =>
    wrapAnsiCode("36", "39", text, stream),
  orange: (text: string, stream?: { isTTY?: boolean }) =>
    wrapAnsiCode("38;5;202", "39", text, stream),
};

/** Formats a byte count into a short human-readable string (e.g. `12.4 MB`). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[index]}`;
}

/** Formats an ISO timestamp string as a compact relative time (`2h ago`). */
export function formatRelativeTime(
  iso: string,
  now: number = Date.now(),
): string {
  const date = new Date(iso);
  const ms = date.getTime();
  if (Number.isNaN(ms)) return iso;
  const diffSec = Math.floor((now - ms) / 1000);
  if (diffSec < 45) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d ago`;
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const month = months[date.getUTCMonth()];
  const day = date.getUTCDate();
  const sameYear = date.getUTCFullYear() === new Date(now).getUTCFullYear();
  return sameYear
    ? `${month} ${day}`
    : `${month} ${day}, ${date.getUTCFullYear()}`;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** Handle for a single-line stderr spinner. */
export interface Spinner {
  /** Starts (or updates) the spinner with `text`. */
  start(text: string): void;
  /** Updates the spinner text without resetting the animation phase. */
  update(text: string): void;
  /** Stops the spinner and optionally prints a success line. */
  succeed(text?: string): void;
  /** Stops the spinner and optionally prints a failure line. */
  fail(text?: string): void;
  /** Stops the spinner and clears its line completely. */
  stop(): void;
}

/**
 * Creates a single-line animated spinner on `stream` (default: stderr).
 * On non-TTY streams or under CI, animation is disabled so logs stay clean.
 */
export function createSpinner(
  stream: WritableTerminal = process.stderr,
  env: NodeJS.ProcessEnv = process.env,
): Spinner {
  const interactive = Boolean(stream.isTTY) && !env.CI;
  let timer: ReturnType<typeof setInterval> | undefined;
  let frame = 0;
  let current = "";
  let active = false;

  const render = () => {
    if (!interactive || !active) return;
    const glyph = style.cyan(
      SPINNER_FRAMES[frame % SPINNER_FRAMES.length] ?? "⠋",
      stream,
    );
    stream.write(`\r\x1b[2K${glyph} ${current}`);
  };

  const clear = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (interactive && active) {
      stream.write("\r\x1b[2K");
    }
    active = false;
  };

  return {
    start(text) {
      current = text;
      if (!interactive) return;
      active = true;
      render();
      if (!timer) {
        timer = setInterval(() => {
          frame += 1;
          render();
        }, 80);
        timer.unref?.();
      }
    },
    update(text) {
      current = text;
      if (interactive && active) render();
    },
    succeed(text) {
      clear();
      if (text && interactive) {
        stream.write(`${style.green("✓", stream)} ${text}\n`);
      }
    },
    fail(text) {
      clear();
      if (text && interactive) {
        stream.write(`${style.red("✗", stream)} ${text}\n`);
      }
    },
    stop() {
      clear();
    },
  };
}

/** One selectable row in {@link pickInteractive}. */
export interface PickItem {
  value: string;
  label: string;
  detail?: string;
  /** Single-character shortcut key (e.g. `"n"` for new session). */
  shortcut?: string;
}

/** Keep the provider's order within each tier, with exact IDs first. */
export function searchItems(
  items: readonly PickItem[],
  query: string,
): readonly PickItem[] {
  const text = query.trim().toLowerCase();
  if (!text) return items;
  const words = text.split(/\s+/u);
  const exact: PickItem[] = [];
  const matches: PickItem[] = [];
  const fuzzy: PickItem[] = [];
  for (const item of items) {
    const id = item.value.toLowerCase();
    const label = item.label.toLowerCase();
    if (id === text) exact.push(item);
    else if (words.every((word) => id.includes(word) || label.includes(word)))
      matches.push(item);
    else {
      let offset = 0;
      if (
        Array.from(text).every((letter) => {
          offset = id.indexOf(letter, offset) + 1;
          return offset > 0;
        })
      )
        fuzzy.push(item);
    }
  }
  return [...exact, ...matches, ...fuzzy];
}

/**
 * Renders an arrow-key interactive menu on a TTY and resolves to the selected
 * item's `value` (or `undefined` if cancelled with Esc / Ctrl+C).
 */
export async function pickInteractive(
  title: string,
  items: readonly PickItem[],
  opts: {
    stdin?: NodeJS.ReadStream;
    stdout?: NodeJS.WriteStream;
    initialIndex?: number;
    searchable?: boolean;
  } = {},
): Promise<string | undefined> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  if (items.length === 0) return undefined;

  let index = Math.max(0, Math.min(opts.initialIndex ?? 0, items.length - 1));
  let renderedLines = 0;
  let query = "";
  let matches = items;

  const draw = () => {
    if (renderedLines > 0) {
      stdout.write(`\x1b[${renderedLines}A\r\x1b[J`);
    }
    const count = opts.searchable
      ? Math.max(1, Math.min(7, (stdout.rows || 24) - 5))
      : matches.length;
    const start = Math.max(
      0,
      Math.min(index - Math.floor(count / 2), matches.length - count),
    );
    const width = Math.max(16, (stdout.columns || 100) - 6);
    const clip = (text: string) =>
      opts.searchable && text.length > width
        ? `${text.slice(0, width - 1)}…`
        : text;
    const lines = [style.bold(clip(title), stdout)];
    if (opts.searchable) {
      lines.push(
        clip(`  ${matches.length}/${items.length} · Search: ${query}`),
      );
      if (!matches.length) lines.push("  No matches");
    }
    for (const [i, item] of matches.slice(start, start + count).entries()) {
      const selected = start + i === index;
      const pointer = selected ? style.cyan("❯", stdout) : " ";
      const label = clip(item.label);
      const detail = item.detail ? `  ${style.dim(item.detail, stdout)}` : "";
      lines.push(
        `  ${pointer} ${selected ? style.bold(label, stdout) : label}${detail}`,
      );
    }
    lines.push(
      style.dim(clip("  ↑/↓ move · enter select · esc cancel"), stdout),
    );
    stdout.write(`${lines.join("\n")}\n`);
    renderedLines = lines.length;
  };

  const clear = () => {
    if (renderedLines > 0) {
      stdout.write(`\x1b[${renderedLines}A\r\x1b[J`);
      renderedLines = 0;
    }
  };

  const wasRaw = Boolean(stdin.isRaw);
  emitKeypressEvents(stdin);
  if (stdin.isTTY) stdin.setRawMode(true);
  stdin.resume();

  return await new Promise<string | undefined>((resolve) => {
    const finish = (value: string | undefined) => {
      stdin.off("keypress", onKey);
      if (stdin.isTTY) stdin.setRawMode(wasRaw);
      stdin.pause();
      clear();
      resolve(value);
    };

    const onKey = (str: string, key: Key | undefined) => {
      if (key?.ctrl && key.name === "c") {
        finish(undefined);
        return;
      }
      if (key?.name === "escape") {
        finish(undefined);
        return;
      }
      if (opts.searchable) {
        if (key?.name === "backspace" || (key?.ctrl && key.name === "u")) {
          query = key.ctrl ? "" : Array.from(query).slice(0, -1).join("");
        } else if (
          str &&
          !key?.ctrl &&
          !key?.meta &&
          /^[^\p{C}]+$/u.test(str)
        ) {
          query = (query + str).slice(0, 256);
        } else if (!matches.length) return;
        else if (key?.name === "up" || key?.name === "down") {
          index =
            (index + (key.name === "up" ? -1 : 1) + matches.length) %
            matches.length;
          draw();
          return;
        } else {
          if (key?.name === "return" || key?.name === "enter")
            finish(matches[index]?.value);
          return;
        }
        matches = searchItems(items, query);
        index = 0;
        draw();
        return;
      }
      if (key?.name === "up" || str === "k") {
        index = (index - 1 + items.length) % items.length;
        draw();
        return;
      }
      if (key?.name === "down" || str === "j") {
        index = (index + 1) % items.length;
        draw();
        return;
      }
      if (key?.name === "return" || key?.name === "enter") {
        finish(items[index]?.value);
        return;
      }
      if (str && /^[1-9]$/.test(str)) {
        const num = Number(str) - 1;
        if (num < items.length) {
          finish(items[num]?.value);
          return;
        }
      }
      if (str) {
        const lower = str.toLowerCase();
        const hit = items.find((it) => it.shortcut?.toLowerCase() === lower);
        if (hit) {
          finish(hit.value);
        }
      }
    };

    stdin.on("keypress", onKey);
    draw();
  });
}

/** Suggests a concrete next step for common CLI failure messages. */
export function errorHint(message: string): string | undefined {
  const lower = message.toLowerCase();
  if (
    lower.includes("not logged in") ||
    lower.includes("no stored credentials") ||
    lower.includes("unauthorized") ||
    lower.includes("401")
  ) {
    // The run error already explains the login and provider setup paths.
    if (lower.includes("`aex login`")) return undefined;
    return "Run `aex login` to sign in, or pass `--api-url` for BYO model mode.";
  }
  if (lower.includes("agent.json") && lower.includes("enoent")) {
    return "Run `aex init <name>` to scaffold a new agent, or pass a path / `@owner/name`.";
  }
  if (
    lower.includes("econnrefused") ||
    lower.includes("fetch failed") ||
    lower.includes("enotfound")
  ) {
    return "Check your network connection or platform URL (`aex config get platform`).";
  }
  if (lower.includes("microsandbox") && lower.includes("native")) {
    return "Run `aex doctor` to inspect your local microsandbox setup.";
  }
  return undefined;
}

/** Formats a CLI command error message with subtle color and an optional hint.
 * `hintOverride` replaces the hint read from the message. */
export function formatCliError(
  command: string,
  message: string,
  stream: { isTTY?: boolean } = process.stderr,
  hintOverride?: string,
): string {
  const prefix = style.red(`${command} failed:`, stream);
  const hint = hintOverride ?? errorHint(message);
  return hint
    ? `${prefix} ${message}\n${style.dim(`hint: ${hint}`, stream)}`
    : `${prefix} ${message}`;
}
