// Shell commands the model runs, and events they raise. A command raises an
// event by printing one line:
//
//   __EVENT={"event":"add","args":{"by":3}}
//
// The loop reads the command's output line by line, so any language that
// can print can drive the app: a bash loop, a Python script, a cron line.
// Only the events the model may raise as tools are allowed.

import { spawn } from "node:child_process";
import { isRecord, readString } from "@5d-tech/agent-core";
import type { JsonValue } from "@portal-protocol/core/v1";
import { parseJsonText } from "@portal-protocol/core/v1";

export const EVENT_MARKER = "__EVENT=";

/** An event a line asked for, or what was wrong with the line. */
export type Marked =
  | { readonly event: string; readonly args: JsonValue }
  | { readonly error: string };

/** The event on `line`, if it is a marker line. */
export function markedEvent(line: string): Marked | undefined {
  const at = line.indexOf(EVENT_MARKER);
  if (at === -1) return undefined;
  const parsed = parseJsonText(line.slice(at + EVENT_MARKER.length).trim());
  if (!isRecord(parsed))
    return { error: `not a JSON object after ${EVENT_MARKER}: ${line}` };
  const event = readString(parsed.event);
  if (event === undefined)
    return { error: `no "event" in ${EVENT_MARKER} line: ${line}` };
  return { event, args: parsed.args ?? null };
}

export type ShellOptions = {
  readonly cwd: string | undefined;
  readonly signal: AbortSignal;
  /** Kills the command after this long; undefined: never. */
  readonly timeoutMs: number | undefined;
  /** Each line it prints on stdout, in order. The next line waits for it. */
  onLine(line: string): Promise<void>;
};

export type ShellResult = {
  readonly code: number | null;
  /** The signal that ended it, when one did (a kill, a cancel). */
  readonly signal: NodeJS.Signals | null;
  /** The end of what it printed on stderr. */
  readonly stderr: string;
  readonly timedOut: boolean;
};

const STDERR_KEEP = 4_000;

/** The only variables a command sees. An allowlist, so the run's
 * credentials (AGRT_AUTH_TOKEN, PORTAL_BEARER_TOKEN, an API key) and the
 * runtime's address (RT_URL) never reach code the model wrote: the RT is
 * the app's to use, from a turn or a task, not a script's. */
const PASSED = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "TMPDIR",
  "SHELL",
  "AEX_PROJECT_DIR",
  "WORKSPACE_ROOT",
  "BUNDLE_ROOT",
  "STATE_ROOT",
  "FILES_ROOT",
];

/** The environment for a command: `PASSED` from `env`, nothing else. */
export function shellEnv(env: Record<string, string | undefined>) {
  return Object.fromEntries(
    PASSED.flatMap((name) => {
      const value = env[name];
      return value === undefined ? [] : [[name, value] as const];
    }),
  );
}

/** Runs `command` with bash, line by line. */
export function runShell(
  command: string,
  options: ShellOptions,
): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    // A process group of its own, so a kill ends what it started too.
    const child = spawn("bash", ["-c", command], {
      cwd: options.cwd,
      env: shellEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let timedOut = false;
    const kill = () => {
      if (child.pid === undefined || child.exitCode !== null) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    };
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            kill();
          }, options.timeoutMs);
    options.signal.addEventListener("abort", kill, { once: true });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_KEEP);
    });

    // Lines in order: the next waits until the last one was handled.
    let lines: Promise<void> = Promise.resolve();
    let partial = "";
    const handle = (line: string) => {
      lines = lines.then(() => options.onLine(line));
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      const parts = (partial + chunk).split("\n");
      partial = parts.pop() ?? "";
      for (const line of parts) handle(line);
    });

    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      options.signal.removeEventListener("abort", kill);
      if (partial) handle(partial);
      lines.then(
        () => resolve({ code, signal, stderr: stderr.trim(), timedOut }),
        reject,
      );
    });
  });
}

/** What the model reads about the marker, in the tools' descriptions. */
export function markerHelp(events: readonly string[]): string {
  return `To raise an event, print one line: ${EVENT_MARKER}{"event":"<name>","args":{...}}. Events: ${events.join(", ") || "none"}. Flush each line (python -u, or flush=True).`;
}

const KNOWN = ["bash", "python3", "node", "bun", "deno", "jq", "curl"];

/** Which of the usual interpreters and tools the shell has. */
export async function interpreters(shell: {
  readonly cwd: string | undefined;
}): Promise<string[]> {
  const found: string[] = [];
  await runShell(
    KNOWN.map((name) => `command -v ${name} >/dev/null && echo ${name}`).join(
      "; ",
    ),
    {
      cwd: shell.cwd,
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
      onLine: async (line) => {
        if (line.trim()) found.push(line.trim());
      },
    },
  ).catch(() => undefined);
  return found;
}
