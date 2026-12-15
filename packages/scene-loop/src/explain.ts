// The app as a table: each event, who can raise it, and what it did so far
// (in a test, or since the agent started). A coding agent reads it to check
// its design: which inputs can cost a model turn, and which never do.

import type { App } from "./app.ts";
import { toolName } from "./loop.ts";

/** Explains `app`; `observed` adds what each event did. */
export function explain<A, S>(
  app: App<A, S>,
  observed?: ReadonlyMap<string, ReadonlySet<string>>,
): string {
  const def = app.def;
  const tools = new Set(def.turns.tools ?? []);
  const timers = new Set(Object.keys(def.timers ?? {}));
  const rows: string[][] = [];
  const names = [...(def.prompt ? ["prompt"] : []), ...Object.keys(app.events)];
  for (const name of names) {
    const event = Object.hasOwn(app.events, name)
      ? app.events[name]
      : undefined;
    const from: string[] = [];
    if (name === "prompt") from.push("chat");
    else if (!event?.internal) from.push("scene");
    if (tools.has(name)) from.push(`model (${toolName(name)})`);
    if (tools.has(name) && def.turns.shell) from.push("shell");
    if (timers.has(name)) from.push("timer");
    if (from.length === 0) from.push("code");
    const did = observed?.get(name);
    rows.push([
      name,
      from.join(", "),
      did === undefined
        ? "not run"
        : did.size === 0
          ? "state only"
          : [...did].sort().join(", "),
    ]);
  }
  const width = (column: number) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length), 5);
  const line = (row: string[]) =>
    `  ${(row[0] ?? "").padEnd(width(0))}  ${(row[1] ?? "").padEnd(width(1))}  ${row[2] ?? ""}`;
  const views = Object.entries(def.views ?? {}).map(
    ([name, view]) =>
      `${view.family ? `${name}:*` : name}${view.model ? " (model reads it)" : ""}`,
  );
  return [
    def.title,
    "",
    "Events",
    line(["event", "raised by", observed ? "did" : ""]),
    ...rows.map(line),
    "",
    `Views: ${views.join(", ") || "none"} (and loop.tasks, loop.turn)`,
    `Timers: ${[...timers].join(", ") || "none"}`,
    `Turns: model "${def.turns.model}"; tools ${[...tools].map(toolName).join(", ") || "none"}; runtime tools ${def.turns.runtime ? "yes" : "no"}; shell ${def.turns.shell ? "yes, in a sandbox" : "no"}`,
    `Chat: ${def.prompt ? "the prompt handler decides; a string reply costs no model call" : "every prompt is a model turn"}`,
  ].join("\n");
}
