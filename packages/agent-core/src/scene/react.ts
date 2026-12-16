// React hooks over a scene kit. The scene passes its own React, so the kit
// does not depend on one:
//
//   import * as React from "react";
//   import { createKit } from "@5d-tech/agent-core/scene";
//   import { kitHooks } from "@5d-tech/agent-core/scene/react";
//   const kit = createKit(window.scene, contract);
//   export const { useSlot, useBusy, usePush, useJobs } = kitHooks(React, kit);

import type { JsonValue } from "@portal-protocol/core/v1";
import type { Job, Kit } from "./kit.ts";

/** The parts of React the hooks use. */
export type ReactLike = {
  useSyncExternalStore<T>(
    subscribe: (onChange: () => void) => () => void,
    getSnapshot: () => T,
  ): T;
  useEffect(
    effect: () => undefined | (() => void),
    deps: readonly unknown[],
  ): void;
  useRef<T>(value: T): { current: T };
  useState<T>(value: T): [T, (value: T) => void];
};

export function kitHooks(react: ReactLike, kit: Kit) {
  /** A slot's value, re-rendered when the agent sets it. */
  function useSlot(name: string): JsonValue | undefined {
    return react.useSyncExternalStore(
      (onChange) => kit.slot(name, onChange),
      () => kit.get(name),
    );
  }

  /** True while the model works, after the kit's delay. */
  function useBusy(delayMs?: number): boolean {
    const [busy, setBusy] = react.useState(false);
    react.useEffect(() => kit.onBusy(setBusy, delayMs), [delayMs]);
    return busy;
  }

  /** Calls `fn` for each push of this name; the newest `fn` is used. */
  function usePush(
    name: string,
    fn: (data: JsonValue, replay: boolean) => void,
  ): void {
    const latest = react.useRef(fn);
    latest.current = fn;
    react.useEffect(
      () => kit.on(name, (data, replay) => latest.current(data, replay)),
      [name],
    );
  }

  /** Background work, re-rendered as it changes. */
  function useJobs(): readonly Job[] {
    const snapshot = react.useRef<readonly Job[]>([]);
    return react.useSyncExternalStore(
      (onChange) =>
        kit.onJob(() => {
          snapshot.current = [...kit.jobs().values()];
          onChange();
        }),
      () => snapshot.current,
    );
  }

  return { useSlot, useBusy, usePush, useJobs };
}
