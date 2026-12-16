// Sandboxed scene window shared by the scene presenters: raw and Pixel render
// it offscreen and stream frames to the terminal; window mode
// (AEX_SCENE_WINDOW=1) shows it as a desktop window instead.
const { randomBytes } = require("node:crypto");
const { connect } = require("node:net");
const { createInterface } = require("node:readline");
const { app, BrowserWindow } = require("electron");
const { join, dirname } = require("node:path");
const windowed = process.env.AEX_SCENE_WINDOW === "1";
const startPixel =
  !windowed &&
  process.env.AEX_PIXEL_PRESENTER &&
  require(process.env.AEX_PIXEL_PRESENTER);
const shm =
  startPixel || windowed
    ? undefined
    : require(process.env.AEX_SCENE_ADDON ?? "./dist/shm.node");

app.enableSandbox();
if (!windowed) {
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  app.dock?.hide();
}

/** Denies what the trusted host page and its scene never need: new windows,
 * downloads, permissions, and navigation to anything but http(s). */
function harden(contents) {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.session.on("will-download", (event) => event.preventDefault());
  contents.session.setPermissionCheckHandler(() => false);
  contents.session.setPermissionRequestHandler((_wc, _permission, reply) =>
    reply(false),
  );
  contents.on("will-navigate", (event, url) => {
    if (!/^https?:\/\//.test(url)) event.preventDefault();
  });
}

/** A desktop window for a terminal without Kitty graphics. Closing it, or
 * Ctrl+], hides it and tells aex the person returned to chat; `show` brings
 * it back. It quits when aex closes the socket. */
function showWindow() {
  const [width, height] = (process.env.AEX_SCENE_WINDOW_SIZE ?? "1024 720")
    .split(" ")
    .map(Number);
  const win = new BrowserWindow({
    show: false,
    width,
    height,
    title: process.env.AEX_SCENE_WINDOW_TITLE || "Scene",
    backgroundColor: "#171717",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const contents = win.webContents;
  harden(contents);
  // Keep the agent-independent title, not the page's.
  win.on("page-title-updated", (event) => event.preventDefault());
  const socket = connect(process.env.SCENE_FRAME_SOCKET);
  const lines = createInterface({ input: socket });
  let quitting = false;
  const hide = () => {
    if (!win.isVisible()) return;
    win.hide();
    socket.write("hidden\n");
  };
  win.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    hide();
  });
  contents.on("before-input-event", (event, input) => {
    if (
      input.type === "keyDown" &&
      input.control &&
      input.code === "BracketRight"
    ) {
      event.preventDefault();
      hide();
    }
  });
  lines.on("line", (line) => {
    if (line === "show") {
      win.show();
      win.focus();
      app.focus({ steal: true });
    } else if (line === "hide") win.hide();
  });
  const quit = () => {
    quitting = true;
    app.quit();
  };
  socket.on("error", quit);
  socket.on("close", quit);
  win.loadURL("about:blank");
}

app.whenReady().then(() => (windowed ? showWindow() : renderOffscreen()));

/** The offscreen window of the raw and Pixel presenters. */
function renderOffscreen() {
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    useContentSize: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      offscreen:
        startPixel && process.platform === "darwin"
          ? { useSharedTexture: true, sharedTexturePixelFormat: "argb" }
          : true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  const contents = win.webContents;
  // The offscreen frame rate also paces requestAnimationFrame. At 240 an
  // animated scene rendered and published 240 frames a second without lower
  // input latency, so render at the terminal's 60.
  const VISIBLE_FPS = 60;
  // While chat covers the scene, keep the page live at 1 fps so agent events
  // still apply, and publish nothing.
  const HIDDEN_FPS = 1;
  contents.setFrameRate(VISIBLE_FPS);
  harden(contents);
  const socket = connect(process.env.SCENE_FRAME_SOCKET);
  const lines = createInterface({ input: socket });
  let enabled = false;
  // Set once shared memory fails: display.ts then screencasts PNG from this
  // page, so it must keep painting after the raw stream stops.
  let screencast = false;
  let pending;
  let latest;
  let presenter;

  // invalidate() paints the current frame at once; the 1 fps clock would
  // otherwise hold the first frame back for up to a second.
  function show() {
    contents.setFrameRate(VISIBLE_FPS);
    contents.startPainting();
    contents.invalidate();
  }

  function hide() {
    if (screencast) return;
    contents.stopPainting();
    contents.setFrameRate(HIDDEN_FPS);
  }

  function release() {
    if (pending) shm.release(pending);
    pending = undefined;
  }

  function paint() {
    if (!enabled || pending || !latest) return;
    const image = latest;
    latest = undefined;
    const { width, height } = image.getSize();
    // invalidate() can emit an empty paint before Chromium's first composite.
    if (!width || !height) return;
    const bytes = image.toBitmap();
    const name = `/aex-${randomBytes(10).toString("hex")}`;
    try {
      if (bytes.length !== width * height * 4)
        throw new Error("Invalid bitmap size");
      shm.publish(name, bytes);
    } catch {
      enabled = false;
      screencast = true;
      socket.write("unavailable\n");
      return;
    }
    pending = name;
    socket.write(`${name} ${width} ${height}\n`);
  }

  contents.on("paint", (event, dirty, image) => {
    if (startPixel) {
      try {
        presenter?.paint(event, dirty, image);
      } catch (error) {
        socket.write(`pixel-error ${error.message}\n`);
      } finally {
        event.texture?.release();
      }
      return;
    }
    if (!enabled) return;
    latest = image;
    paint();
  });
  lines.on("line", (line) => {
    const display = /^pixel (\d+) (\d+) (\d+) (\d+)$/.exec(line);
    if (startPixel && display) {
      const [, cols, rows, widthPx, heightPx] = display.map(Number);
      try {
        presenter = startPixel(
          {
            socket: join(dirname(process.env.SCENE_FRAME_SOCKET), "pixel.sock"),
            cols,
            rows,
            widthPx,
            heightPx,
          },
          process.env,
          (error) => {
            if (error) socket.write(`pixel-error ${error}\n`);
          },
        );
        show();
      } catch (error) {
        socket.write(`pixel-error ${error.message}\n`);
      }
    } else if (line === "start") {
      enabled = true;
      show();
    } else if (line === "ack" || line === "stop") {
      if (line === "stop") {
        presenter?.stop();
        presenter = undefined;
        enabled = false;
        latest = undefined;
        hide();
        socket.write("stopped\n");
      }
      release();
      paint();
    } else {
      const size = /^size (\d+) (\d+)$/.exec(line);
      if (size) win.setContentSize(Number(size[1]), Number(size[2]));
    }
  });
  socket.on("error", (error) => {
    console.error(error.message);
    app.quit();
  });
  socket.on("close", () => app.quit());
  app.on("will-quit", () => {
    presenter?.stop();
    enabled = false;
    release();
  });
  win.loadURL("about:blank");
}
