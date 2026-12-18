// Owns the browser independently of terminal visibility, so hiding a scene preserves its DOM.

import { EventEmitter } from "node:events";
import { chromium, type Page } from "playwright-core";
import {
  offscreenBackends,
  type SceneRendererMode,
} from "../../cli/src/cli/sceneRendererMode.ts";
import { browserEnv, offlineBrowserArgs } from "./browser-env.ts";
import { openRaw, openWindow, type SceneWindow } from "./raw.ts";

export interface Surface {
  page: Page;
  raw?: Awaited<ReturnType<typeof openRaw>>;
  /** Set when the page is in a desktop window instead of the terminal. */
  window?: SceneWindow;
  close(): Promise<void>;
}

/** Size of a new scene window, in CSS pixels. */
export const WINDOW_SIZE = { width: 1024, height: 720 };

/**
 * Opens the host page in a desktop window: Electron when the scene runtime
 * is installed, else Chromium as an app window. A Chromium window cannot be
 * hidden: closing it ends the surface, and the next show opens a new one.
 */
export async function openWindowSurface(title: string): Promise<Surface> {
  try {
    return await openWindow(WINDOW_SIZE, offlineBrowserArgs, title);
  } catch {
    return openChromiumWindow(title);
  }
}

/** The chat displays just the first line of a browser startup error. */
function browserLaunchFailed(error: Error): never {
  if (
    error instanceof Error &&
    /executable (doesn.t exist|does not exist)/i.test(error.message)
  ) {
    throw new Error(
      process.env.SCENE_CHROMIUM
        ? "Check SCENE_CHROMIUM or unset it and run `aex scenes install` before restarting aex."
        : "Run `aex scenes install` in another terminal to install Chromium.",
      { cause: error },
    );
  }
  throw error;
}

async function openChromiumWindow(_title: string): Promise<Surface> {
  const browser = await chromium
    .launch({
      headless: false,
      chromiumSandbox: true,
      env: browserEnv(),
      args: [
        ...offlineBrowserArgs,
        `--window-size=${WINDOW_SIZE.width},${WINDOW_SIZE.height}`,
      ],
      executablePath: process.env.SCENE_CHROMIUM,
    })
    .catch(browserLaunchFailed);
  try {
    const page = await browser.newPage({
      viewport: null,
      acceptDownloads: false,
      serviceWorkers: "block",
    });
    const events = new EventEmitter<{ hidden: [] }>();
    let closed = false;
    page.once("close", () => {
      closed = true;
      events.emit("hidden");
    });
    const window: SceneWindow = {
      show: () => void page.bringToFront().catch(() => {}),
      hide: () => {},
      onHidden(listener) {
        events.on("hidden", listener);
        return () => events.off("hidden", listener);
      },
      get closed() {
        return closed;
      },
    };
    return { page, window, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** Open the preferred browser, trying the next backend on startup failure in auto mode. */
export async function openSurface(
  size: { width: number; height: number },
  mode: SceneRendererMode,
): Promise<Surface> {
  const args = offlineBrowserArgs;
  for (const backend of offscreenBackends(mode)) {
    try {
      const raw = await openRaw(size, args, backend === "pixel");
      return { page: raw.page, raw, close: raw.close };
    } catch (error) {
      if (mode !== "auto") throw error;
    }
  }
  const browser = await chromium
    .launch({
      chromiumSandbox: true,
      env: browserEnv(),
      args,
      executablePath: process.env.SCENE_CHROMIUM,
    })
    .catch(browserLaunchFailed);
  try {
    const page = await browser.newPage({
      viewport: size,
      acceptDownloads: false,
      serviceWorkers: "block",
    });
    return { page, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
