// Relay Pixel's standalone terminal stream while the scene is visible. The chat
// owns stdin and dispatches user input to the approved page as in the raw backend.

import { type EventEmitter, once } from "node:events";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { stdout } from "node:process";
import { createInterface } from "node:readline";
import type { KittyFrames } from "./graphics.ts";

type Size = { width: number; height: number };

/** Bridge the renderer to the TTY, including capability probes and resize reports. */
export async function renderPixel(
  directory: string,
  control: Socket,
  frames: KittyFrames,
  signal: AbortSignal,
  size: Size,
  geometry: EventEmitter<{ resize: [Size] }>,
) {
  if (signal.aborted) return true;
  if (control.destroyed) throw new Error("Pixel renderer disconnected.");
  const server = createServer();
  const output = new AbortController();
  let terminal: Socket | undefined;
  const done = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  let draining: Promise<void> | undefined;
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    done.resolve();
  };
  let stopReports: (() => void) | undefined;
  const resize = (next: Size) => {
    size = next;
    terminal?.write(
      `\x1b[48;${stdout.rows};${stdout.columns};${size.height};${size.width}t`,
    );
  };
  geometry.on("resize", resize);
  const disconnected = () => {
    fail(new Error("Pixel renderer disconnected."));
    stopped.resolve();
  };
  const lines = createInterface({ input: control });
  lines.on("line", (line) => {
    if (line === "stopped") stopped.resolve();
    else if (line.startsWith("pixel-error ")) fail(new Error(line.slice(12)));
  });
  server.once("connection", (socket) => {
    terminal = socket;
    server.close();
    stopReports = frames.onReport((report) => socket.write(report));
    draining = (async () => {
      try {
        for await (const chunk of socket)
          await frames.send(chunk, output.signal);
      } catch (error) {
        // Pixel closes its duplex socket on stop. A final, unread terminal
        // reply can turn that close into ECONNRESET even after the last draw.
        if (
          !(
            signal.aborted &&
            error instanceof Error &&
            "code" in error &&
            error.code === "ECONNRESET"
          )
        )
          fail(error instanceof Error ? error : new Error(String(error)));
      } finally {
        if (!signal.aborted && !failure)
          fail(new Error("Pixel terminal stream closed."));
        stopReports?.();
        done.resolve();
      }
    })();
  });
  const stop = () => {
    stopReports?.();
    done.resolve();
  };
  const timer = setTimeout(() => {
    if (!terminal) fail(new Error("Pixel did not connect to the terminal."));
  }, 10000);
  control.once("close", disconnected);
  signal.addEventListener("abort", stop, { once: true });
  try {
    server.listen(join(directory, "pixel.sock"));
    await once(server, "listening");
    if (signal.aborted) return true;
    control.write(
      `pixel ${stdout.columns} ${stdout.rows} ${size.width} ${size.height}\n`,
    );
    await done.promise;
  } finally {
    clearTimeout(timer);
    if (!control.destroyed) control.write("stop\n");
    const timeout = setTimeout(() => {
      output.abort();
      terminal?.destroy();
      control.destroy();
      fail(new Error("Timed out stopping the Pixel renderer."));
      stopped.resolve();
    }, 2500);
    if (!control.destroyed) await stopped.promise;
    await draining;
    clearTimeout(timeout);
    control.off("close", disconnected);
    signal.removeEventListener("abort", stop);
    geometry.off("resize", resize);
    stopReports?.();
    lines.close();
    if (server.listening) server.close();
  }
  if (failure) {
    if (terminal)
      await frames
        .restore(
          "\x1b[?2048l\x1b[?2031l\x1b[?2004l\x1b[?1004l\x1b[?1016l\x1b[?1006l\x1b[?1003l\x1b[?25h\x1b[?1049l",
        )
        .catch(() => {});
    throw failure;
  }
  return true;
}
