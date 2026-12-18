// Long timers as the runtime's scheduled resumes (RuntimeMCP.md, "Scheduled
// resumes"). A sandbox that sleeps misses a timer on the loop's own clock, so
// a timer two minutes or more away is also stored in the runtime, which
// wakes the agent with a prompt of sender `{ kind: "trigger", handle:
// "resume" }` in the chat that set it (Portal.md, "Scheduled turns").
//
// A resume brings back only its prompt, so the prompt carries the timer: a
// line for people, then a marked line of JSON the loop reads back.

import { isRecord, readString } from "@5d-tech/agent-core";
import { type JsonValue, parseJsonText } from "@portal-protocol/core/v1";

/** A timer this far away, or further, is a scheduled resume too. */
export const LONG_TIMER_MS = 2 * 60_000;

/** How many times a failed call to store one timer's resume is tried. */
export const MAX_RESUME_ATTEMPTS = 3;

/** The runtime's tools for scheduled resumes. */
export const RESUME_TOOLS = {
  schedule: "schedule_resume",
  list: "list_scheduled_resumes",
  cancel: "cancel_scheduled_resume",
} as const;

/** The longest prompt `schedule_resume` takes. */
const MAX_PROMPT_CHARS = 4_000;

/** How the marked line starts. */
const MARK = "scene-loop timer:";

/** One timer occurrence, as a resume's prompt carries it. */
export type TimerMark = {
  event: string;
  args: JsonValue;
  /** When it is due (ms since the epoch). */
  at: number;
  /** For a `daily` timer, its "HH:MM". */
  daily: string | undefined;
  session: string;
};

/** The marked line's JSON. */
type MarkJson = {
  event: string;
  args: JsonValue;
  /** RFC 3339. */
  at: string;
  session: string;
  daily?: string;
};

/** The resume's prompt for one timer occurrence, or undefined when it is
 * too long for `schedule_resume` (large `args`). */
export function resumePrompt(mark: TimerMark): string | undefined {
  const json: MarkJson = {
    event: mark.event,
    args: mark.args,
    at: new Date(mark.at).toISOString(),
    session: mark.session,
  };
  if (mark.daily !== undefined) json.daily = mark.daily;
  const prompt = `The timer ${mark.event} is due. The agent's code handles this message; it needs no answer.\n\n${MARK} ${JSON.stringify(json)}`;
  return prompt.length > MAX_PROMPT_CHARS ? undefined : prompt;
}

/** The timer occurrence a resume's prompt carries, or undefined when the
 * prompt is not the loop's (a resume the model asked for). */
export function readTimerMark(prompt: string): TimerMark | undefined {
  const line = prompt
    .split("\n")
    .reverse()
    .find((text) => text.startsWith(MARK));
  if (line === undefined) return undefined;
  const json = parseJsonText(line.slice(MARK.length).trim());
  if (!isRecord(json)) return undefined;
  const event = readString(json.event);
  const at = new Date(readString(json.at) ?? Number.NaN).getTime();
  const session = readString(json.session);
  if (event === undefined || session === undefined || Number.isNaN(at))
    return undefined;
  return {
    event,
    args: json.args ?? null,
    at,
    daily: readString(json.daily),
    session,
  };
}
