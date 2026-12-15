// Modules: reusable parts of a scene app, each with its own state, events,
// views and timers, and what it offers the model. An app lists them in
// `modules`; `sceneApp` folds each one into plain events, views and timers
// under its name (`screen.patch`, `screen.el:<id>`), so the loop itself knows
// nothing of modules.
//
// The contract:
//   - A module sees only its own state. It reads and changes another
//     module's state only through events: `loop.emit("screen.get")` returns
//     what the screen module chooses to answer.
//   - Each event still has exactly one handler. Modules are wired together
//     by configuration that names events (`images({ onReady: "screen.image" })`),
//     never by listening.
//   - Its tools are offered, not given: the app lists `"name.*"` (or single
//     events) in `turns.tools`. Its `system` text is added only when the
//     model gets at least one of its tools.
//   - `resume` runs once the agent starts and the module's state is loaded,
//     to pick up what a restart interrupted. `close` runs when a chat
//     closes; the module's state for that chat is dropped after it.
//
// A module's state lives here, in a closure typed by the module, so the app
// and the loop never hold it and never cast it.

import type {
  AnyEventDef,
  Loop,
  On,
  Reply,
  Scope,
  TimerSpec,
  ViewDef,
} from "./types.ts";

/** What a module declares. */
export type ModuleDef<M, S> = {
  /** Its namespace: lower case, no dots. Its events become `name.event`. */
  name: string;
  /** Its own state: `app` for every chat, `session` per chat (in memory). */
  state: {
    app: { load(): M | Promise<M>; save?(state: M): void | Promise<void> };
    session?(): S;
  };
  /** Its events. In a handler, `app` and `session` are the module's own. */
  events(on: On<M, S>): Record<string, AnyEventDef<M, S>>;
  views?: Record<string, ViewDef<M, S>>;
  timers?: Record<string, (scope: Scope<M, S>) => readonly TimerSpec[]>;
  /** What it offers the model: some of its events as tools, and
   * instructions for them. */
  model?: { tools?: readonly string[]; system?: string };
  /** Once the agent starts and the module's state is loaded. */
  resume?(scope: Scope<M, S>, loop: Loop<M, S>): Reply | Promise<Reply>;
  /** When a chat closes. Its state for that chat is dropped after. */
  close?(scope: Scope<M, S>, loop: Loop<M, S>): Reply | Promise<Reply>;
};

/** What a module adds to an app with state A and S. */
export type ModuleParts<A, S> = {
  events: Record<string, AnyEventDef<A, S>>;
  views: Record<string, ViewDef<A, S>>;
  timers: Record<string, (scope: Scope<A, S>) => readonly TimerSpec[]>;
};

/** A module, ready for an app's `modules` list. */
export type SceneModule = {
  readonly name: string;
  /** The events it offers as tools, by their full names. */
  readonly tools: readonly string[];
  readonly system: string | undefined;
  /** Its full event names for the two hooks, when it has them. */
  readonly resume: string | undefined;
  readonly close: string | undefined;
  /** Its events, views and timers, under its name, for any app. */
  parts<A, S>(): ModuleParts<A, S>;
  load(): Promise<void>;
  save(): Promise<void>;
};

/** Event names a module keeps for its hooks. */
const HOOKS = { resume: "resume", close: "close" } as const;

/** Declares a module. */
export function defineModule<M, S = undefined>(
  def: ModuleDef<M, S>,
): SceneModule {
  if (!/^[a-z][a-z0-9-]*$/u.test(def.name))
    throw new Error(
      `module name "${def.name}": lower case letters, digits and dashes`,
    );
  const table = def.events((event) => event);
  for (const name of Object.values(HOOKS))
    if (Object.hasOwn(table, name))
      throw new Error(`${def.name}.${name}: "${name}" is the module's hook`);
  for (const tool of def.model?.tools ?? [])
    if (!Object.hasOwn(table, tool))
      throw new Error(`${def.name}: model.tools names ${tool}, not an event`);

  let loaded: { state: M } | undefined;
  const sessions = new Map<string, S | undefined>();
  const own = (): M => {
    if (!loaded) throw new Error(`the module ${def.name} has not loaded`);
    return loaded.state;
  };
  const sessionOf = (sessionId: string | undefined) => {
    if (sessionId === undefined) return undefined;
    if (!sessions.has(sessionId))
      sessions.set(sessionId, def.state.session?.());
    return sessions.get(sessionId);
  };
  const scope = (sessionId: string | undefined): Scope<M, S> => ({
    app: own(),
    session: sessionOf(sessionId),
    sessionId,
  });
  /** The app's loop, with tasks that see this module's state. */
  const within = <A, S2>(loop: Loop<A, S2>): Loop<M, S> => ({
    ...loop,
    task: (label, work, options) =>
      loop.task(
        label,
        (task) =>
          work({
            ...task,
            state: () =>
              structuredClone({
                app: own(),
                session: sessionOf(task.sessionId),
              }),
          }),
        options,
      ),
  });

  /** An app-level event that runs one of the module's handlers. */
  function event<A, S2>(inner: AnyEventDef<M, S>): AnyEventDef<A, S2> {
    const outer: AnyEventDef<A, S2> = {
      run: (ctx, loop) =>
        inner.run(
          { ...scope(ctx.sessionId), args: ctx.args, origin: ctx.origin },
          within(loop),
        ),
    };
    if (inner.description !== undefined) outer.description = inner.description;
    if (inner.args !== undefined) outer.args = inner.args;
    if (inner.internal !== undefined) outer.internal = inner.internal;
    return outer;
  }

  /** An app-level hook event; `close` drops the chat's state after it. */
  function hook<A, S2>(
    run: NonNullable<ModuleDef<M, S>["resume"]>,
    after: (sessionId: string | undefined) => void,
  ): AnyEventDef<A, S2> {
    return {
      internal: true,
      run: async (ctx, loop) => {
        try {
          return await run(scope(ctx.sessionId), within(loop));
        } finally {
          after(ctx.sessionId);
        }
      },
    };
  }

  return {
    name: def.name,
    tools: (def.model?.tools ?? []).map((tool) => `${def.name}.${tool}`),
    system: def.model?.system,
    resume: def.resume ? `${def.name}.${HOOKS.resume}` : undefined,
    close: def.close ? `${def.name}.${HOOKS.close}` : undefined,
    parts<A, S2>(): ModuleParts<A, S2> {
      const events: Record<string, AnyEventDef<A, S2>> = {};
      for (const [name, inner] of Object.entries(table))
        events[`${def.name}.${name}`] = event<A, S2>(inner);
      if (def.resume)
        events[`${def.name}.${HOOKS.resume}`] = hook<A, S2>(
          def.resume,
          () => {},
        );
      if (def.close)
        events[`${def.name}.${HOOKS.close}`] = hook<A, S2>(
          def.close,
          (sessionId) => {
            if (sessionId !== undefined) sessions.delete(sessionId);
          },
        );
      const views: Record<string, ViewDef<A, S2>> = {};
      for (const [name, view] of Object.entries(def.views ?? {})) {
        const key = `${def.name}.${name}`;
        if (view.family) {
          const family: ViewDef<A, S2> = {
            family: true,
            of: (outer) => view.of(scope(outer.sessionId)),
          };
          if (view.model !== undefined) family.model = view.model;
          if (view.description !== undefined)
            family.description = view.description;
          views[key] = family;
        } else {
          const single: ViewDef<A, S2> = {
            of: (outer) => view.of(scope(outer.sessionId)),
          };
          if (view.model !== undefined) single.model = view.model;
          if (view.description !== undefined)
            single.description = view.description;
          views[key] = single;
        }
      }
      const timers: ModuleParts<A, S2>["timers"] = {};
      for (const [name, specs] of Object.entries(def.timers ?? {}))
        timers[`${def.name}.${name}`] = (outer) =>
          specs(scope(outer.sessionId));
      return { events, views, timers };
    },
    load: async () => {
      loaded = { state: await def.state.app.load() };
    },
    save: async () => {
      await def.state.app.save?.(own());
    },
  };
}
