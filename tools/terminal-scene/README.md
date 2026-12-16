# Portal scenes in a terminal

This folder is the scene renderer of `aex chat` and `aex run --tui`. It
shows an agent's approved scene in a terminal that speaks the Kitty graphics
protocol (Kitty, Ghostty, Rex). The CLI loads it only when a scene opens.
[CLI usage](../../cli/README.md)

## Try it

In a clone of [5d-tech/agents](https://github.com/5d-tech/agents), start
Tally with its scripted model. Then, from the root of this repository, attach
`aex` from source in a Kitty graphics terminal:

```sh
# in the agents clone
bun install
(cd tally && bun run dev -- --fake-model)
# in this repository
bun install --frozen-lockfile
bun cli/index.ts chat http://127.0.0.1:4760
```

Send a message, then press **Ctrl+]** to open the scene and **Ctrl+]** again
to return to chat. Click **+1**: the count updates when the agent publishes
the new value. An agent run with `aex run <agent>` in a terminal opens this
chat on the run's own session.

## How it fits together

- `renderer.ts` hosts one approved installation. The bridge runs in the CLI
  process (`createSceneBridgeHost` from `@portal-protocol/core/v1`, the same code
  as every other host), so Portal credentials never enter the browser. The
  trusted page (`scenePage.js`) holds the scene's iframe, relays its port,
  and draws the footer: the composer, approvals and activity.
- `assets.ts` serves the installation's files on a separate origin inside
  the browser. The browser context is offline: the CLI fetches approved
  session files and serves them to the iframe. Each asset response is capped
  at 100 MiB (32 MiB for the entry document), with a 30-second deadline.
- `surface.ts` chooses where the page renders (`--scene-renderer`): Pixel,
  raw shared memory, or Chromium PNG in the terminal, below, or a desktop
  window. `display.ts` owns the terminal while a scene is shown there: it
  forwards keys and the mouse and draws frames.

Scene code can send events to its agent, and the agent can use the tools and
writable VM mounts granted to it. The browser sandbox does not limit what the
agent itself may do.

## A desktop window

`--scene-renderer window` shows the same host page in a desktop window and
leaves the terminal to the chat. `auto` uses it when the terminal has no
Kitty graphics and the machine can show a window (not over SSH; on Linux,
with `DISPLAY` or `WAYLAND_DISPLAY`). The chat asks the terminal once, as
it starts (`probeKittyGraphics` in `cli/src/cli/terminalGraphics.ts`: a
graphics query, then a device attributes request that every terminal
answers). When the terminal gives no answer in 500 ms, the first open
decides instead: `display.ts` throws `KittyUnsupportedError` and the chat
switches to the window for the rest of the session.

The window is `raw/main.cjs` with `AEX_SCENE_WINDOW=1`: Electron, visible,
with the same sandbox, permission and navigation rules as the offscreen
renderers. Closing it or pressing Ctrl+] hides it and reports `hidden` on
the control socket, so the page stays loaded; `show` brings it back. Where
the Electron runtime is missing, Chromium opens the page in an ordinary
window instead; that window cannot hide, so closing it ends the page, and the
next `/scene` opens a new one and replays the log.

## Chromium with Kitty graphics (PNG)

Install the browser that matches the installed CLI's Playwright version, or set
`SCENE_CHROMIUM` to an existing Chromium executable:

```sh
aex scenes install
```

Chromium emits PNG frames through the DevTools screencast API. When the
terminal confirms it can read a local temporary file, the renderer sends the
filename for each frame and waits for the terminal to acknowledge it. Over
SSH, or when file transfer is unavailable, it sends the image through the
TTY. Input continues during frame writes. Terminals with pixel mouse support
can place a selection between characters in the same terminal cell.
[Kitty graphics protocol](https://sw.kovidgoyal.net/kitty/graphics-protocol/)

The renderer requests Kitty keyboard reporting while a scene is shown and
forwards Command, Control, Option/Alt, and Shift shortcuts to the focused
browser control. In Buffer, **Ctrl-K** opens the minibuffer and
**Ctrl-Enter** sends the current selection or paragraph. On macOS, Buffer
also accepts **Cmd-K** and **Cmd-Enter** when the terminal forwards them.
Ghostty on macOS binds Cmd-K to clear the terminal and Cmd-Enter to toggle
fullscreen; to forward both for one window:

```sh
open -na Ghostty --args '--keybind=super+k=csi:107;9u' '--keybind=super+enter=csi:13;9u' \
  -e "$(command -v aex)" chat http://localhost:4780
```

[Ghostty keybindings](https://ghostty.org/docs/config/keybind)

### Raw RGBA over local shared memory

To try the offscreen Chromium path in a local Rex pane, build the native
addon and open a scene with `--scene-renderer raw`. The build needs a C
compiler and Node development headers. Set `NODE_INCLUDE_DIR` if the headers
are installed outside Node's prefix.

```sh
sh tools/terminal-scene/raw/build.sh
bun cli/index.ts chat http://127.0.0.1:4780 --scene-renderer raw
```

Install the Electron release for your platform under
`tools/terminal-scene/raw/dist/` (`Electron.app` on macOS, the unpacked
distribution containing `electron` on Linux), or set `SCENE_ELECTRON` to
the absolute path of its executable. The macOS ARM64 prototype was tested
with Electron 45.4.1. [Electron releases](https://github.com/electron/electron/releases/tag/v45.4.1)

The built CLI looks for `raw/dist/` beside its installed renderer. You can also set
`AEX_SCENE_RUNTIME` to the absolute path of a trusted directory containing
`shm.node` and Electron. Keep that directory outside writable VM mounts.
Select `--scene-renderer png` to force PNG.

Electron paints the page into a CPU bitmap. The addon copies its pixels
into a private POSIX shared-memory object, swapping blue and red for Kitty's
RGBA format. Only the object name and dimensions cross the terminal. The
renderer waits for acknowledgement and keeps the latest pending paint during
a slow transfer. SSH selects PNG. A local terminal that
rejects shared memory falls back to PNG in the same page.

On an Apple M5 Pro in Rex, three 6.5-second trials at 960×640 gave the
following input-to-terminal-acknowledgement latencies. The driver injected
60 drag updates per second and matched a page-side input marker to the
pixels in the acknowledged frame. Display scanout is outside the measurement.

| Scene action | Headless Chromium PNG, median / p95 | Electron RGBA, median / p95 |
| --- | ---: | ---: |
| Buffer text selection | 33.7 / 39.9 ms | 11.5 / 13.7 ms |
| Croaker camera rotation | 33.1 / 36.9 ms | 29.5 / 44.8 ms |

Electron used Metal for Croaker and headless Chromium used SwiftShader.
As a control, two trials with PNG capture in the same GPU-backed Electron
window measured 18.0 ms median for Buffer and 34.3 ms for Croaker.

### PixelGUI renderer

On macOS and Linux, `aex chat` and `aex run --tui` try PixelGUI first.
If its runtime cannot start, local macOS Rex tries raw shared memory next,
and all supported terminals can fall back to Chromium PNG. Use
`--scene-renderer pixel` to require PixelGUI. It shares the scene host,
approval flow, composer, and
keyboard shortcuts with the other renderers. On macOS it presents Chromium’s
IOSurface and damage rectangle to Pixel. Linux uses Electron’s bitmap and
damage rectangle. Pixel negotiates the terminal image transport.

The developer kit installs the host runtime during setup and `aex upgrade`.
For a source checkout, install Electron as described above, then build
the optional presenter with Bun and Node. The build puts the JavaScript
bundle and platform-specific native binding alongside Electron. For a built
CLI, point it at that directory:

```sh
sh tools/terminal-scene/raw/build-pixel.sh
export AEX_SCENE_RUNTIME="$PWD/tools/terminal-scene/raw/dist"
aex chat http://localhost:18994
```

Choose a runtime outside writable VM mounts. You can also set
`SCENE_ELECTRON` to a separately installed Electron executable. Pixel’s
React dependency is bundled into the presenter. The compiled CLI also
ships the build script in `dist/scenes/raw/`.

On macOS arm64 (M5 Pro, local Rex, Electron 45.4.1, PixelGUI 0.3.4),
three 6.5-second trials per scene and backend at 960×640 gave:

| Scene action | Raw median / p95 | Pixel median / p95 | Raw / Pixel image payload |
| --- | ---: | ---: | ---: |
| Buffer text selection | 11.7 / 13.5 ms | 11.8 / 14.4 ms | 141.0 / 15.3 MiB/s |
| Croaker camera rotation | 30.2 / 31.7 ms | 27.6 / 45.0 ms | 148.1 / 132.4 MiB/s |

The driver injected 60 drag updates per second through the terminal input
handler. A colored marker identified the input in each frame. A Kitty query
following the complete raw image or synchronized Pixel update measured Rex’s
acknowledgement. The latency ends before display scanout. Payload counts RGBA
pixels referenced by terminal commands, including the marker, even when only
the shared-memory name crosses the TTY. Both backends displayed about 60
distinct input updates per second. Pixel reduced Buffer’s image payload by
89%. Croaker’s median improved, while its p95 increased.
