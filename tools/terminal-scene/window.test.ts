// Covers desktop presentation (terminal-scene README, "A desktop window") with
// the real startup lifecycle and a fake native window. Cancellation skips show,
// page closure is a return to chat, and a genuine preparation error rejects.
import { expect, test } from "bun:test";
import { presentWindow } from "./window.ts";

type Startup = NonNullable<
  Awaited<ReturnType<Parameters<typeof presentWindow>[1]>>
>;

/** Puts a browser operation under the test's control. */
function barrier() {
  const entered = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: settled.resolve,
    reject: settled.reject,
    /** Signal entry before waiting for the browser. */
    async wait() {
      entered.resolve();
      await settled.promise;
    },
  };
}

/** Supplies the actual window contract with controllable startup and close events. */
function fixture(phase?: "open" | "mount" | "reveal") {
  const pending = barrier();
  const shown = Promise.withResolvers<void>();
  const signal = new AbortController();
  const actions: string[] = [];
  const listeners = new Set<() => void>();
  let pageClosed = false;
  const startup: Startup = {
    window: {
      show() {
        actions.push("show");
        shown.resolve();
      },
      hide() {
        actions.push("hide");
      },
      onHidden(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      closed: false,
    },
    pageClosed: () => pageClosed,
    async mount() {
      actions.push("mount");
      if (phase === "mount") await pending.wait();
    },
    async reveal() {
      actions.push("reveal");
      if (phase === "reveal") await pending.wait();
    },
  };
  return {
    actions,
    listeners,
    pending,
    shown: shown.promise,
    signal,
    /** Start the real lifecycle and track when a raise becomes possible. */
    show() {
      return presentWindow(
        signal.signal,
        async () => {
          actions.push("open");
          if (phase === "open") await pending.wait();
          return startup;
        },
        (window) => {
          if (window) actions.push("raise enabled");
        },
        async () => {
          actions.push("discard");
        },
      );
    },
    /** Close the page ahead of the window event. */
    closePage() {
      pageClosed = true;
    },
    /** Deliver a native hide event without ending the page. */
    hide() {
      for (const listener of listeners) listener();
    },
  };
}

test("an aborted signal skips window startup", async () => {
  const scene = fixture();
  scene.signal.abort();
  await scene.show();
  expect(scene.actions).toEqual([]);
});

test.each([
  ["open", ["open"]],
  ["mount", ["open", "mount"]],
  ["reveal", ["open", "mount", "reveal"]],
] as const)("cancellation during %s skips presentation", async (phase, calls) => {
  const scene = fixture(phase);
  const showing = scene.show();
  await scene.pending.entered;
  scene.signal.abort();
  scene.pending.release();
  await showing;
  expect(scene.actions).toEqual([...calls, "discard"]);
  expect(scene.listeners.size).toBe(0);
});

test("a native hide during mount persists after mount settles", async () => {
  const scene = fixture("mount");
  const showing = scene.show();
  await scene.pending.entered;
  scene.hide();
  scene.pending.release();
  await showing;
  expect(scene.actions).toEqual(["open", "mount", "discard"]);
});

test("a closed page can reject reveal before the window event arrives", async () => {
  const scene = fixture("reveal");
  const showing = scene.show();
  await scene.pending.entered;
  scene.closePage();
  scene.pending.reject(new Error("Target page has been closed"));
  await showing;
  expect(scene.listeners.size).toBe(0);
  expect(scene.actions).toEqual(["open", "mount", "reveal", "discard"]);
});

test("a genuine mount failure reaches chat even when it aborts startup", async () => {
  const scene = fixture("mount");
  const showing = scene.show();
  await scene.pending.entered;
  const failure = new Error("Mount script failed");
  scene.signal.abort();
  scene.pending.reject(failure);
  await expect(showing).rejects.toBe(failure);
  expect(scene.listeners.size).toBe(0);
  expect(scene.actions).toEqual(["open", "mount", "discard"]);
});

test("a presented window raises only after preparation and hides on return", async () => {
  const scene = fixture();
  const showing = scene.show();
  await scene.shown;
  scene.signal.abort();
  await showing;
  expect(scene.actions).toEqual([
    "open",
    "mount",
    "reveal",
    "raise enabled",
    "show",
    "hide",
  ]);
  expect(scene.listeners.size).toBe(0);
});
