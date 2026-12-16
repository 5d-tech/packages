// Controls the offscreen window over Chromium’s debugging pipe and a private presenter socket.

import { EventEmitter, once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { type BrowserContext, chromium, type Page } from "playwright-core";
import { browserEnv } from "./browser-env.ts";
import type { KittyFrames } from "./graphics.ts";
import { renderPixel } from "./pixel.ts";
import { scenePointer } from "./scene-pointer.ts";

type Size = { width: number; height: number };

type Presenter = "raw" | "pixel" | "window";

/** Starts `raw/main.cjs` in an isolated local Electron profile and connects
 * to its one page and its control socket. */
async function launchElectron(
  args: string[],
  presenter: Presenter,
  extra: Record<string, string> = {},
) {
  const executable =
    process.platform === "darwin"
      ? "Electron.app/Contents/MacOS/Electron"
      : "electron";
  const packaged = fileURLToPath(new URL("./raw/dist/", import.meta.url));
  const runtime = resolve(process.env.AEX_SCENE_RUNTIME ?? packaged);
  const bundled = (name: string) => join(runtime, name);
  const executablePath = process.env.SCENE_ELECTRON ?? bundled(executable);
  await access(executablePath).catch(() => {
    throw new Error(
      "Install Electron in tools/terminal-scene/raw/dist or set SCENE_ELECTRON to its executable.",
    );
  });
  const required = {
    pixel: ["pixel.cjs", "pixel.node"],
    raw: ["shm.node"],
    window: [],
  }[presenter];
  await Promise.all(required.map((name) => access(bundled(name)))).catch(() => {
    throw new Error(
      presenter === "pixel"
        ? "Build the Pixel scene runtime with sh tools/terminal-scene/raw/build-pixel.sh"
        : "Build the raw viewer addon with sh tools/terminal-scene/raw/build.sh",
    );
  });
  const directory = await mkdtemp(join(tmpdir(), "aex-raw-"));
  const address = join(directory, "frames.sock");
  const server = createServer();
  const connected = Promise.withResolvers<Socket>();
  let socket: Socket | undefined;
  let context: BrowserContext | undefined;
  server.once("connection", (client) => {
    socket = client;
    client.on("error", () => client.destroy());
    server.close();
    connected.resolve(client);
  });
  const close = async () => {
    socket?.destroy();
    if (server.listening) server.close();
    try {
      await context?.close();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  };
  try {
    server.listen(address);
    await once(server, "listening");
    const profile = join(directory, "profile");
    const env = browserEnv();
    env.SCENE_FRAME_SOCKET = address;
    if (presenter === "pixel") {
      env.AEX_PIXEL_PRESENTER = bundled("pixel.cjs");
      env.AEX_PIXEL_NATIVE = bundled("pixel.node");
      for (const key of ["TERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION"]) {
        const value = process.env[key];
        if (value) env[key] = value;
      }
      if (process.env.SSH_TTY || process.env.SSH_CONNECTION) env.SSH_TTY = "1";
    } else if (presenter === "raw") env.AEX_SCENE_ADDON = bundled("shm.node");
    Object.assign(env, extra);
    context = await chromium.launchPersistentContext(profile, {
      executablePath,
      chromiumSandbox: true,
      viewport: null,
      serviceWorkers: "block",
      acceptDownloads: false,
      ignoreDefaultArgs: true,
      timeout: 12000,
      args: [
        ...args,
        "--remote-debugging-pipe",
        `--user-data-dir=${profile}`,
        fileURLToPath(new URL("./raw/main.cjs", import.meta.url)),
      ],
      env,
    });
    const page: Page =
      context.pages()[0] ??
      (await context.waitForEvent("page", { timeout: 8000 }));
    const timeout = setTimeout(
      () => connected.reject(new Error("Scene renderer did not connect")),
      8000,
    );
    const channel = await connected.promise.finally(() =>
      clearTimeout(timeout),
    );
    return { page, channel, directory, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** What the renderer controls of a scene shown in a desktop window. */
export interface SceneWindow {
  /** Shows the window and brings it to the front. */
  show(): void;
  /** Hides the window; the page stays loaded. */
  hide(): void;
  /** Calls `listener` when the person closes the window or presses Ctrl+],
   * and when the window process goes away. */
  onHidden(listener: () => void): () => void;
  /** True once the window process has gone; the page is gone with it. */
  readonly closed: boolean;
}

/** Shows the scene's host page in an Electron desktop window, for a
 * terminal without Kitty graphics. */
export async function openWindow(size: Size, args: string[], title: string) {
  const { page, channel, close } = await launchElectron(args, "window", {
    AEX_SCENE_WINDOW: "1",
    AEX_SCENE_WINDOW_SIZE: `${size.width} ${size.height}`,
    AEX_SCENE_WINDOW_TITLE: title,
  });
  const events = new EventEmitter<{ hidden: [] }>();
  let closed = false;
  createInterface({ input: channel }).on("line", (line) => {
    if (line === "hidden") events.emit("hidden");
  });
  channel.once("close", () => {
    closed = true;
    events.emit("hidden");
  });
  const window: SceneWindow = {
    show: () => {
      if (!channel.destroyed) channel.write("show\n");
    },
    hide: () => {
      if (!channel.destroyed) channel.write("hide\n");
    },
    onHidden(listener) {
      events.on("hidden", listener);
      return () => events.off("hidden", listener);
    },
    get closed() {
      return closed;
    },
  };
  return { page, window, close };
}

/** Opens an isolated local Electron profile and connects to its one offscreen page. */
export async function openRaw(size: Size, args: string[], pixel = false) {
  const { page, channel, directory, close } = await launchElectron(
    args,
    pixel ? "pixel" : "raw",
  );
  try {
    const lines = pixel ? undefined : createInterface({ input: channel });
    const geometry = new EventEmitter<{ resize: [Size] }>();
    let currentSize = size;
    const resize = (next: Size) => {
      currentSize = next;
      geometry.emit("resize", next);
      channel.write(`size ${next.width} ${next.height}\n`);
    };
    resize(size);
    return {
      page,
      pixel,
      scenePointer: scenePointer(page),
      resize,
      close,
      /** Returns false when Kitty cannot read shared memory and PNG capture should take over. */
      async render(frames: KittyFrames, signal: AbortSignal) {
        if (!lines)
          return renderPixel(
            directory,
            channel,
            frames,
            signal,
            currentSize,
            geometry,
          );
        if (signal.aborted) return true;
        if (channel.destroyed)
          throw new Error("The offscreen renderer disconnected.");
        const done = Promise.withResolvers<boolean>();
        let supported = true;
        let stopping = false;
        let stopTimeout: ReturnType<typeof setTimeout> | undefined;
        let transfer = Promise.resolve();
        const stop = () => {
          if (stopping) return;
          stopping = true;
          stopTimeout = setTimeout(() => {
            channel.destroy();
            done.reject(
              new Error("Timed out stopping the offscreen renderer."),
            );
          }, 1500);
          channel.write("stop\n");
        };
        const disconnected = () =>
          done.reject(new Error("The offscreen renderer disconnected."));
        const receive = (line: string) => {
          if (line === "stopped") return done.resolve(supported);
          if (stopping) return;
          if (line === "unavailable") {
            supported = false;
            stop();
            return;
          }
          const match = /^(\/aex-[0-9a-f]{20}) (\d+) (\d+)$/.exec(line);
          if (!match?.[1]) {
            done.reject(new Error("Invalid offscreen frame descriptor"));
            return;
          }
          transfer = frames
            .drawShared(match[1], Number(match[2]), Number(match[3]))
            .then((accepted) => {
              if (stopping) return;
              if (accepted) channel.write("ack\n");
              else {
                supported = false;
                stop();
              }
            })
            .catch((error) => {
              channel.destroy();
              done.reject(error);
            });
        };
        lines.on("line", receive);
        channel.once("close", disconnected);
        signal.addEventListener("abort", stop, { once: true });
        channel.write("start\n");
        try {
          return await done.promise;
        } finally {
          clearTimeout(stopTimeout);
          lines.off("line", receive);
          channel.off("close", disconnected);
          signal.removeEventListener("abort", stop);
          await transfer;
        }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
