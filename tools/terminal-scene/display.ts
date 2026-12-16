// Displays the local scene demo in a Kitty graphics terminal using a headless browser.
import { once } from "node:events";
import { stdin, stdout } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import {
  deleteKittyImage,
  isKeyRelease,
  isKeyRepeat,
  StdinBuffer,
} from "@earendil-works/pi-tui";
import type { Page } from "playwright-core";
import type { quitConfirmation } from "../../cli/src/cli/quitConfirmation";

import { KittyFrames, terminalReport } from "./graphics.ts";
import { browserKey } from "./keyboard.ts";
import type { Surface } from "./surface.ts";

const CSI = "\x1b[";

/** The terminal did not answer the Kitty graphics query. `code` survives
 * the CLI's dynamic import, so the chat can fall back to a window. */
export class KittyUnsupportedError extends Error {
  readonly code = "kitty-unsupported";
  constructor() {
    super(
      "This terminal does not show Kitty graphics. Use Kitty, Ghostty or Rex, or --scene-renderer window.",
    );
  }
}
/** Forwards an SGR report, using CSS pixels or the center of the reported cell. */
async function pointer(
  page: Page,
  button: number,
  pressed: boolean,
  x: number,
  y: number,
) {
  await page.mouse.move(x, y);
  if (button === 64 || button === 65) {
    if (pressed) await page.mouse.wheel(0, button === 64 ? -90 : 90);
  } else if ((button & 3) === 0 && !(button & 32)) {
    if (pressed) await page.mouse.down();
    else await page.mouse.up();
  }
}

/** Displays Chromium screencast frames and forwards terminal input until Ctrl+C. */
export async function displayScene(
  open: (
    size: { width: number; height: number },
    terminal: KittyFrames,
  ) => Promise<Surface>,
  signal?: AbortSignal,
  onQuit?: () => void,
  focusMessage?: (page: Page) => Promise<void>,
  confirmQuit?: ReturnType<typeof quitConfirmation>,
  copy?: () => Promise<void>,
) {
  if (signal?.aborted) return;
  if (!stdin.isTTY || !stdout.isTTY)
    throw new Error("Open the preview in an interactive terminal.");
  const buffer = new StdinBuffer();
  const read = (chunk: string) => buffer.process(chunk);
  const stop = new AbortController();
  const quit = () => stop.abort();
  const frames = new KittyFrames(buffer, stop.signal);
  let painting = Promise.resolve();
  let capturing: Promise<void> | undefined;
  let detach: (() => Promise<void>) | undefined;
  let pixelMouseSupported = false;
  let pixels = false;
  let surface: Surface | undefined;
  let page: Page | undefined;
  let entered = false;
  let supported = false;
  let cell = { width: 8, height: 16 };
  const viewport = () => ({
    width: stdout.columns * cell.width,
    height: stdout.rows * cell.height,
  });
  let work = Promise.resolve();
  let failure: Error | undefined;
  const fail = (error: Error) => {
    if (!stop.signal.aborted) failure = error;
    quit();
  };
  const crashed = () =>
    fail(new Error("Chromium stopped rendering the scene."));
  const exit = () => {
    onQuit?.();
    quit();
  };
  type InputJob = { run: (active: Page) => Promise<void> };
  let pendingMotion: InputJob | undefined;
  const enqueue = (run: InputJob["run"], motion = false) => {
    const active = page;
    if (!active || stop.signal.aborted) return;
    if (motion && pendingMotion) {
      pendingMotion.run = run;
      return;
    }
    const job = { run };
    pendingMotion = motion ? job : undefined;
    work = work
      .then(async () => {
        if (pendingMotion === job) pendingMotion = undefined;
        if (!stop.signal.aborted) await job.run(active);
      })
      .catch(fail);
  };
  const fit = () =>
    enqueue(async (active) => {
      const size = viewport();
      if (surface?.raw) {
        surface.raw.resize(size);
        return;
      }
      const old = active.viewportSize();
      if (old?.width !== size.width || old.height !== size.height)
        await active.setViewportSize(size);
    });
  let highSurrogate = "";
  buffer.on("data", (sequence) => {
    if (
      sequence.length === 1 &&
      sequence.charCodeAt(0) >= 0xd800 &&
      sequence.charCodeAt(0) <= 0xdbff
    ) {
      confirmQuit?.reset();
      highSurrogate = sequence;
      return;
    }
    if (
      highSurrogate &&
      sequence.length === 1 &&
      sequence.charCodeAt(0) >= 0xdc00 &&
      sequence.charCodeAt(0) <= 0xdfff
    ) {
      const text = highSurrogate + sequence;
      highSurrogate = "";
      confirmQuit?.reset();
      return enqueue((active) => active.keyboard.insertText(text));
    }
    highSurrogate = "";
    if (signal && sequence === "\x1d") return quit();
    if (sequence === `\x1b_Gi=${frames.id};OK\x1b\\`) {
      supported = true;
      return;
    }
    if (sequence.startsWith("\x1b_G")) return;
    if (sequence === `${CSI}?1016;1$y` || sequence === `${CSI}?1016;2$y`) {
      pixelMouseSupported = true;
      return;
    }
    const size =
      sequence.startsWith(CSI) &&
      /^6;(\d+);(\d+)t$/.exec(sequence.slice(CSI.length));
    if (size) {
      if (Number(size[1]) > 0 && Number(size[2]) > 0)
        cell = { width: Number(size[2]), height: Number(size[1]) };
      fit();
      return;
    }
    if (terminalReport(sequence)) return;
    const mouse =
      sequence.startsWith(CSI) &&
      /^<(\d+);(\d+);(\d+)([Mm])$/.exec(sequence.slice(CSI.length));
    if (mouse) {
      // SGR modifier bits do not change the reported mouse button.
      const button = Number(mouse[1]) & ~28;
      const pressed = mouse[4] === "M";
      if (pressed && !(button & 32)) confirmQuit?.reset();
      const x = pixels
        ? Number(mouse[2]) - 1
        : (Number(mouse[2]) - 0.5) * cell.width;
      const y = pixels
        ? Number(mouse[3]) - 1
        : (Number(mouse[3]) - 0.5) * cell.height;
      enqueue(
        async (active) => {
          if (
            !surface?.raw ||
            !(await surface.raw.scenePointer(button, pressed, x, y))
          )
            await pointer(active, button, pressed, x, y);
        },
        pressed && !!(button & 32),
      );
    } else {
      if (isKeyRelease(sequence)) return;
      const key = browserKey(sequence);
      if (sequence === "\x03" || key === "Control+KeyC") {
        if (isKeyRepeat(sequence)) return;
        if (!confirmQuit || confirmQuit.press()) exit();
        else if (entered && surface?.raw?.pixel) {
          // Pixel pushes its own keyboard mode. Enable repeat/release reports
          // in that mode so holding the first press cannot confirm the exit.
          void frames.send(`${CSI}=2;2u`).catch(fail);
        }
        return;
      }
      confirmQuit?.reset();
      if (signal && key === "Control+BracketRight") return quit();
      if (
        copy &&
        (key === "F7" || key === "Meta+KeyC" || key === "Shift+Control+KeyC")
      ) {
        if (!isKeyRepeat(sequence)) enqueue(copy);
        return;
      }
      if (key === "F6" && focusMessage) return enqueue(focusMessage);
      if (key) enqueue((active) => active.keyboard.press(key));
      else if (sequence && !/\p{Cc}/u.test(sequence))
        enqueue((active) => active.keyboard.type(sequence));
    }
  });
  buffer.on("paste", (value) => {
    confirmQuit?.reset();
    enqueue((active) => active.keyboard.insertText(value));
  });
  const wasRaw = stdin.isRaw;
  const measure = () => {
    fit();
    void frames.send(`${CSI}16t`).catch(fail);
  };
  signal?.addEventListener("abort", quit);
  process.once("SIGTERM", exit);
  process.once("SIGHUP", exit);
  process.once("SIGINT", exit);
  try {
    await frames.open();
    if (stop.signal.aborted) return;
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", read);
    await frames.send(
      `\x1b_Ga=q,i=${frames.id},f=24,s=1,v=1;AAAA\x1b\\${CSI}?1016$p`,
    );
    measure();
    for (let i = 0; !supported && !stop.signal.aborted && i < 40; i++)
      await delay(25);
    if (stop.signal.aborted) return;
    if (!supported) throw new KittyUnsupportedError();
    surface = await open(viewport(), frames);
    if (!surface.raw?.pixel && !stop.signal.aborted) await frames.probe();
    page = surface.page;
    page.once("crash", crashed);
    if (stop.signal.aborted) return;
    const session = await page.context().newCDPSession(page);
    detach = () => session.detach().catch(() => {});
    session.on("close", () => {
      if (!stop.signal.aborted) {
        failure = new Error("The browser session closed.");
        quit();
      }
    });

    if (stop.signal.aborted) return;
    entered = true;
    stdout.on("resize", measure);
    measure();
    pixels = pixelMouseSupported;
    if (!surface.raw?.pixel)
      await frames.send(
        `\x1b[?1049h\x1b[>${confirmQuit ? 3 : 1}u\x1b[?25l\x1b[?1002h\x1b[?1006h\x1b[?2004h${pixels ? "\x1b[?1016h" : ""}`,
      );

    session.on("Page.screencastFrame", ({ data, sessionId }) => {
      painting = painting
        .then(async () => {
          if (stop.signal.aborted) return;
          await frames.draw(data, stdout.columns, stdout.rows);
          if (!stop.signal.aborted)
            await session.send("Page.screencastFrameAck", { sessionId });
        })
        .catch(fail);
    });
    const startPng = () =>
      session.send("Page.startScreencast", {
        format: "png",
        maxFramesInFlight: 1,
        sendLastFrame: true,
      });
    if (surface.raw) {
      capturing = surface.raw
        .render(frames, stop.signal)
        .then(async (accepted) => {
          if (!accepted && !stop.signal.aborted) await startPng();
        })
        .catch((error: Error) => {
          failure ??= error;
          quit();
        });
    } else await startPng();
    if (!stop.signal.aborted) await once(stop.signal, "abort");
  } finally {
    quit();
    stdout.off("resize", measure);
    stdin.off("data", read);
    stdin.setRawMode(wasRaw);
    stdin.pause();
    signal?.removeEventListener("abort", quit);
    page?.off("crash", crashed);
    await capturing;
    await detach?.();
    await work;
    await painting;
    buffer.destroy();
    if (entered && !surface?.raw?.pixel)
      await frames
        .restore(
          `${deleteKittyImage(frames.id)}\x1b[?1016l\x1b[?2004l\x1b[?1006l\x1b[?1002l\x1b[?25h\x1b[<u\x1b[?1049l`,
        )
        .catch(() => {});

    await frames.close();
    process.off("SIGTERM", exit);
    process.off("SIGHUP", exit);
    process.off("SIGINT", exit);
  }
  if (failure) throw failure;
}
