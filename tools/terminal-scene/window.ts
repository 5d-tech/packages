// Waits for a desktop scene to be ready before showing its native window.
import type { SceneWindow } from "./raw.ts";

interface WindowStartup {
  window: SceneWindow;
  pageClosed(): boolean;
  mount(): Promise<void>;
  reveal(): Promise<void>;
}

/** Presents a ready window and discards the surface if startup is abandoned. */
export async function presentWindow(
  signal: AbortSignal,
  open: () => Promise<WindowStartup | undefined>,
  onShow: (window?: SceneWindow) => void,
  discard: () => Promise<void>,
): Promise<void> {
  if (signal.aborted) return;
  let shown = false;
  let unlisten: (() => void) | undefined;
  try {
    const startup = await open();
    if (!startup || signal.aborted) return;

    const { window } = startup;
    const hidden = Promise.withResolvers<void>();
    let stopped = false;
    /** Remember a hidden event even if the browser is still mounting. */
    const finish = () => {
      stopped = true;
      hidden.resolve();
    };
    const stopListening = window.onHidden(finish);
    signal.addEventListener("abort", finish, { once: true });
    unlisten = () => {
      onShow();
      stopListening();
      signal.removeEventListener("abort", finish);
    };
    const closed = () => window.closed || startup.pageClosed();
    if (stopped || closed()) return;
    try {
      await startup.mount();
      if (stopped || closed()) return;
      await startup.reveal();
    } catch (error) {
      if (closed()) return;
      throw error;
    }
    if (stopped || closed()) return;
    onShow(window);
    window.show();
    await hidden.promise;
    if (!window.closed) window.hide();
    shown = true;
  } finally {
    unlisten?.();
    if (!shown) await discard();
  }
}
