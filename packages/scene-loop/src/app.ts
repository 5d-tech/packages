// Declaring an app: `sceneApp` checks the definition and keeps it typed;
// `defineWorker` declares one model call with a fixed role.

import { type Schema, schemaError } from "@5d-tech/agent-core/scene";
import { type JsonValue, parseJsonText } from "@portal-protocol/core/v1";
import type { Static, TSchema } from "typebox";
import { modelJson } from "./models.ts";
import type { AnyEventDef, AppDef, Worker } from "./types.ts";

/** Names the loop keeps for itself. */
export const BUILT_IN = {
  /** Event: the scene cancels a task. */
  cancel: "loop.cancel",
  /** View: the tasks this session sees. */
  tasks: "loop.tasks",
  /** View: whether the model is working in this session. */
  turn: "loop.turn",
  /** Event the app may handle: a turn ended. */
  turnEnd: "turn.end",
} as const;

/** An app, ready to serve or to test. Its modules are folded in: `def`
 * holds every view, timer and tool, the modules' too. */
export type App<A, S> = {
  readonly def: AppDef<A, S>;
  /** The events, by name. */
  readonly events: Readonly<Record<string, AnyEventDef<A, S>>>;
  /** Events raised once the agent has started (modules' `resume`). */
  readonly starts: readonly string[];
  /** Events raised when a chat closes (modules' `close`). */
  readonly closes: readonly string[];
};

/** Module names the loop keeps. */
const KEPT = new Set(["loop", "kit", "turn"]);

/** Adds `parts` to `into`, refusing a name already there. */
function add<T>(
  into: Record<string, T>,
  parts: Record<string, T>,
  what: string,
) {
  for (const [name, part] of Object.entries(parts)) {
    if (Object.hasOwn(into, name))
      throw new Error(`two ${what}s are named ${name}`);
    into[name] = part;
  }
}

/** Declares a scene app. Throws on a definition that cannot work: a turn
 * tool or timer that names no event, a name the loop keeps, two modules
 * with one name, or two events, views or timers with one name. */
export function sceneApp<A, S>(def: AppDef<A, S>): App<A, S> {
  const own = def.events((event) => event);
  for (const name of Object.keys(own))
    if (name.startsWith("loop.") || name.startsWith("kit."))
      throw new Error(`${name}: names starting "loop." or "kit." are kept`);
  for (const view of Object.keys(def.views ?? {}))
    if (view.startsWith("loop."))
      throw new Error(`${view}: view names starting "loop." are kept`);

  // The modules, folded in under their names, in the order listed.
  const modules = def.modules ?? [];
  // Its type comes from the app's own events: every event, by name.
  const events = { ...own };
  const views = { ...def.views };
  const timers = { ...def.timers };
  const seen = new Set<string>();
  for (const module of modules) {
    if (KEPT.has(module.name) || seen.has(module.name))
      throw new Error(`module name ${module.name} is taken`);
    seen.add(module.name);
    const parts = module.parts<A, S>();
    add(events, parts.events, "event");
    add(views, parts.views, "view");
    add(timers, parts.timers, "timer");
  }

  // The model's tools: the app's own names, and "name.*" for everything a
  // module offers. A module's instructions come with its tools.
  const tools: string[] = [];
  for (const entry of def.turns.tools ?? []) {
    const offered = entry.endsWith(".*")
      ? modules.find((module) => `${module.name}.*` === entry)?.tools
      : [entry];
    if (offered === undefined)
      throw new Error(`turns.tools names ${entry}, which is not a module`);
    for (const tool of offered) {
      if (!Object.hasOwn(events, tool))
        throw new Error(`turns.tools names ${tool}, which is not an event`);
      if (!tools.includes(tool)) tools.push(tool);
    }
  }
  const system = [
    def.turns.system,
    ...modules
      .filter((module) =>
        tools.some((tool) => tool.startsWith(`${module.name}.`)),
      )
      .flatMap((module) => (module.system ? [module.system] : [])),
  ].join("\n\n");
  for (const timer of Object.keys(timers))
    if (!Object.hasOwn(events, timer))
      throw new Error(`the timer ${timer} is not an event`);

  const folded: AppDef<A, S> = {
    ...def,
    events: () => events,
    views,
    timers,
    turns: { ...def.turns, tools, system },
    state: {
      ...def.state,
      app: {
        load: async () => {
          for (const module of modules) await module.load();
          return def.state.app.load();
        },
        save: async (app) => {
          await def.state.app.save?.(app);
          for (const module of modules) await module.save();
        },
      },
    },
  };
  return {
    def: folded,
    events,
    starts: modules.flatMap((module) => (module.resume ? [module.resume] : [])),
    closes: modules.flatMap((module) => (module.close ? [module.close] : [])),
  };
}

/** A schema as plain JSON, for the checker and for tool definitions. */
export function schemaJson(schema: TSchema | undefined): Schema | undefined {
  if (schema === undefined) return undefined;
  const json = parseJsonText(JSON.stringify(schema));
  // SAFETY: a TypeBox schema is a JSON Schema object; the round trip only
  // drops its symbol keys.
  return json === undefined ? undefined : (json as Schema);
}

/** The error for a value that does not match `schema`, or undefined. */
export function mismatch(
  schema: TSchema | undefined,
  value: JsonValue,
): string | undefined {
  return schemaError(schemaJson(schema), value);
}

/** Declares a worker. With a `result` schema other than a string, the model
 * answers in JSON and the result is checked; without one, it is the text. */
export function defineWorker<T extends TSchema>(def: {
  model: string;
  system: string;
  result: T;
}): Worker<Static<T>>;
export function defineWorker(def: {
  model: string;
  system: string;
}): Worker<string>;
export function defineWorker<T extends TSchema>(def: {
  model: string;
  system: string;
  result?: T;
}): Worker<Static<T>> | Worker<string> {
  const schema = schemaJson(def.result);
  if (schema === undefined || schema.type === "string")
    return {
      model: def.model,
      system: def.system,
      format: undefined,
      parse: (text) => text.trim(),
    };
  const result = def.result;
  return {
    model: def.model,
    system: def.system,
    format: `Reply with one JSON value and nothing else. It must match this JSON Schema:\n${JSON.stringify(schema)}`,
    parse: (text): Static<T> => {
      const value = modelJson(text);
      if (value === undefined)
        throw new Error("the worker's model did not answer in JSON");
      const wrong = mismatch(result, value);
      if (wrong)
        throw new Error(`the worker's answer is not as agreed: ${wrong}`);
      // SAFETY: `value` matched the worker's result schema just above.
      return value as Static<T>;
    },
  };
}
