// Optional browser backend, loaded only when the user opens an offered installation.
import { readFile } from "node:fs/promises";
import {
  createSceneBridgeHost,
  parseFileReference,
  SCENE_IFRAME_ALLOW,
  SCENE_IFRAME_SANDBOX,
  SCENE_MESSAGE_MAX_BYTES,
  type SceneBridgeHost,
  type SceneInstallation,
  sceneBundleType,
  sceneFileAccessAllows,
  sceneFileUrlPath,
  sceneMessageForInstallation,
  sceneReplay,
  sceneSessionFileType,
} from "@portal-protocol/core/v1";
import type { Frame, Page } from "playwright-core";
import type {
  OfferedScene,
  SceneNotice,
  SceneRendererMode,
} from "../../cli/src/cli/chatScenes";
import { quitConfirmation } from "../../cli/src/cli/quitConfirmation";
import { type Asset, serveAsset } from "./assets";
import { copySelection } from "./clipboard";
import { displayScene } from "./display";
import type { KittyFrames } from "./graphics";
import { HOST, SCENES } from "./origins";
import type { SceneWindow } from "./raw";
import { openSurface, openWindowSurface, type Surface } from "./surface";
import { presentWindow } from "./window";

/** The page's side: it holds the iframe and relays its port to the bridge
 * host, which runs here (@portal-protocol/core's `createSceneBridgeHost`). */
interface BrowserHost {
  mount(payload: string): void;
  post(message: string): void;
  visible(value: boolean): void;
  notice(value: SceneNotice): void;
}
declare global {
  interface Window {
    sceneHost: BrowserHost;
  }
}

const html = `<!doctype html>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box }
  body { margin:0; display:flex; flex-direction:column; height:100vh; background:#171717; color:#eee; font:14px system-ui }
  #viewport, iframe { width:100%; min-height:0; flex:1; border:0; display:flex }
  footer { flex:none; padding:5px 8px; border-top:1px solid #444 }
  #approval, #commands { max-height:22vh; overflow:auto }
  #approval { white-space:pre-wrap; overflow-wrap:anywhere; color:#f5cf8b }
  #commands button { display:block; width:100%; text-align:left; border:0 }
  #commands button[aria-selected=true] { background:#394352 }
  form { display:flex; align-items:center; gap:6px }
  textarea, button { font:inherit; color:inherit; border:1px solid #555; border-radius:4px; padding:4px 8px }
  textarea { min-width:0; flex:1; background:#202020; field-sizing:content; max-height:5lh; resize:none }
  button { cursor:pointer; background:#303030 }
  button:disabled { opacity:.6; cursor:default }
  :focus-visible { outline:2px solid #81b4ff; outline-offset:-1px }
  output { color:#f5cf8b }
  #activity { display:block; color:#bbb; font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis }
  kbd { color:#bbb; font:12px monospace }
  @media (max-width:420px) { kbd { display:none } }
</style>
<main id="viewport"></main>
<footer aria-label="aex terminal controls"><div id="approval" role="status"></div><div id="commands" role="listbox" aria-label="Chat commands" hidden></div><form>
  <label for="message" title="aex terminal controls">aex</label>
  <textarea id="message" rows="1" aria-label="Message or slash command" placeholder="Message or /command (F6)" autocomplete="off" aria-controls="commands"></textarea>
  <button id="send" type="submit">Send</button>
  <button id="copy" type="button" title="Copy selected text (F7)">Copy <kbd>F7</kbd></button>
  <button id="chat" type="button" title="Open chat (Ctrl+])">Chat <kbd>Ctrl+]</kbd></button>
</form><span id="quit-hint" role="status"></span><span id="activity" role="status"></span><output role="status"></output></footer>
<script type="module" src="/host.js"></script>`;

/** Keeps one approved browser page alive between visits to the chat. */
export function createRenderer(offer: OfferedScene, mode: SceneRendererMode) {
  const { scene, session, sequence } = offer;
  const installation: SceneInstallation = { scene, sequence };
  // The scene's title as text, for the window title.
  const pageTitle = (scene.title ?? "Scene")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const filesRoot = `${session.fileUrl()}/`;
  const prefix = `/${crypto.randomUUID()}/`;
  const lifetime = new AbortController();
  let surface: Surface | undefined;
  let terminal: KittyFrames | undefined;
  let shownWindow: SceneWindow | undefined;

  let visible = false;
  let closed = false;
  let back: (() => void) | undefined;
  let failure: Error | undefined;
  let unsubscribeNotice: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let bridge: SceneBridgeHost | undefined;
  let busy = session.state.isStreaming;

  /** Only a host control or a physical terminal shortcut can request a copy. */
  const copy = async () => {
    if (!visible || closed || !surface || !terminal) return;
    const page = surface.page;
    const message = await copySelection(page, terminal).then(
      (copied) => (copied ? "Copied." : "Select text to copy."),
      () => "Could not copy the selection.",
    );
    await page.locator("footer output").evaluate((output, text) => {
      output.textContent = text;
    }, message);
  };

  /** Resolve only the paths and versions that belonged to the approved installation. */
  function asset(path: string): Asset | undefined {
    if (closed || !path.startsWith(prefix)) return;
    path = path.slice(prefix.length);
    const entry = path === (scene.entry ?? "index.html");
    if (path.startsWith("files/")) {
      const ref = parseFileReference(`files:${path.slice(6)}`);
      if (
        !ref ||
        sceneFileUrlPath(ref.path) !== path ||
        !sceneFileAccessAllows(scene.fileAccess, ref.path)
      )
        return;
      return {
        entry: false,
        type: sceneSessionFileType(ref.path, ref.path),
        url: session.fileUrl(ref.path),
        token: offer.token,
      };
    }
    if (!scene.files)
      return entry ? { entry, text: scene.html, type: "text/html" } : undefined;
    if (!Object.hasOwn(scene.files, path)) return;
    const file = scene.files[path];
    if (file?.text !== undefined)
      return {
        entry,
        text: file.text,
        type: sceneBundleType(path) ?? "application/octet-stream",
      };
    const version = offer.bundle?.files[path];
    if (version)
      return {
        entry,
        type: entry ? "text/html" : sceneSessionFileType(path, version.path),
        url: session.fileUrl(version.path, version.sha256),
        size: version.size,
        token: offer.token,
      };
  }

  /** Route every browser request locally. Portal credentials stay in the Node process. */
  async function mount(page: Page) {
    const source = import.meta.url.endsWith(".ts");
    const host = await readFile(
      new URL(source ? "./scenePage.js" : "./host.js", import.meta.url),
      "utf8",
    );
    const scripts = new Map([
      ["/host.js", host],
      [
        "/sdk.js",
        `export const SCENE_IFRAME_ALLOW=${JSON.stringify(SCENE_IFRAME_ALLOW)},SCENE_IFRAME_SANDBOX=${JSON.stringify(SCENE_IFRAME_SANDBOX)},SCENE_MESSAGE_MAX_BYTES=${SCENE_MESSAGE_MAX_BYTES}`,
      ],
    ]);
    // Chromium drops focus from the editor inside an iframe when a host control
    // takes focus. Remember that element in its own frame for the return trip.
    await page.addInitScript((hostOrigin) => {
      if (window === window.top) return;
      let lastControl: HTMLElement | undefined;
      document.addEventListener("focusin", (event) => {
        const target = event.composedPath()[0];
        if (target instanceof HTMLElement) lastControl = target;
      });
      window.addEventListener("message", (event) => {
        if (
          event.source === parent &&
          event.origin === hostOrigin &&
          event.data === "aex.focusScene" &&
          lastControl?.isConnected
        )
          lastControl.focus({ preventScroll: true });
      });
    }, HOST);
    const context = page.context();
    await context.setOffline(true);
    await context.routeWebSocket("**/*", (ws) => ws.close());
    // Page routes handle the approved installation. Other pages get no network route.
    await context.route("**/*", (route) => route.abort());
    await page.route("**/*", async (route) => {
      const req = route.request(),
        url = new URL(req.url());
      if (
        !closed &&
        url.origin === SCENES &&
        req.frame().parentFrame() === page.mainFrame()
      ) {
        try {
          return await serveAsset(
            page,
            route,
            (file) => file.href.startsWith(filesRoot),
            () => asset(url.pathname),
            lifetime.signal,
          );
        } catch {
          return route.abort("failed");
        }
      }
      if (
        closed ||
        url.origin !== HOST ||
        req.frame() !== page.mainFrame() ||
        req.method() !== "GET"
      )
        return route.abort();
      if (url.pathname === "/" && req.isNavigationRequest())
        return route.fulfill({
          contentType: "text/html",
          body: html.replace(
            '<meta charset="utf-8">',
            `<meta charset="utf-8"><title>${pageTitle}</title>`,
          ),
          headers: {
            "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-src ${SCENES}; base-uri 'none'; form-action 'none'`,
          },
        });
      const body = scripts.get(url.pathname);
      return body && !req.isNavigationRequest()
        ? route.fulfill({ contentType: "text/javascript", body })
        : route.abort();
    });
    const trusted = (frame: Frame) =>
      !closed && frame === page.mainFrame() && frame.url() === `${HOST}/`;
    // The page relays the scene's port; the bridge host checks every message.
    await page.exposeBinding("sceneMessage", ({ frame }, text: string) => {
      if (trusted(frame)) bridge?.receive(JSON.parse(text));
    });
    await page.exposeBinding("sceneNavigated", ({ frame }) => {
      if (trusted(frame)) bridge?.navigated();
    });
    await page.exposeBinding(
      "chatCommandChoices",
      ({ frame }, prefix: string) => {
        if (!trusted(frame) || !visible) return [];
        return offer.commands.choices(prefix);
      },
    );
    await page.exposeBinding(
      "submitChatPrompt",
      async ({ frame }, text: string, approvalId: string | null) => {
        if (!trusted(frame) || !visible) return false;
        if (text.trimStart().startsWith("/"))
          return offer.commands.run(text, approvalId);
        return offer.submitPrompt(text);
      },
    );
    await page.exposeBinding("copySelection", ({ frame }) => {
      if (trusted(frame)) return copy();
    });
    await page.exposeBinding("returnToChat", ({ frame }) => {
      if (trusted(frame) && visible) back?.();
    });
    await page.exposeBinding("sceneFailure", ({ frame }, message: string) => {
      if (trusted(frame)) {
        failure = new Error(message);
        back?.();
      }
    });
    await page.goto(`${HOST}/`, { waitUntil: "load" });
    let deliveries = Promise.resolve();
    /** Keep a discarded window's deliveries from affecting its replacement. */
    const current = () =>
      !closed &&
      (mode !== "window" ||
        (surface?.page === page &&
          !surface.window?.closed &&
          !page.isClosed()));
    /** Page calls run in order: the bridge's posts, mount, status. */
    const deliver = (run: () => Promise<void>) => {
      deliveries = deliveries
        .then(() => (current() ? run() : undefined))
        .then(
          () => undefined,
          (err) => {
            if (current()) {
              failure = err;
              back?.();
            }
          },
        );
    };
    const live = createSceneBridgeHost({
      scene,
      post: (message) =>
        deliver(() =>
          page.evaluate(
            (text) => window.sceneHost.post(text),
            JSON.stringify(message),
          ),
        ),
      // Read when the scene is ready; later events arrive through onEvent.
      replay: () => sceneReplay(installation, session.log),
      canSend: () => visible,
      send: (name, data) => session.custom(scene.sceneId, name, data),
      minimize: () => {
        if (!visible) return false;
        back?.();
        return true;
      },
      onReady: () => live.status("live", busy, visible),
      onError: (message) => {
        failure = new Error(message);
        back?.();
      },
    });
    bridge = live;
    const { sceneId, title } = scene;
    deliver(() =>
      page.evaluate(
        (data) => window.sceneHost.mount(data),
        JSON.stringify({
          scene: { sceneId, title },
          documentUrl: SCENES + prefix + (scene.entry ?? "index.html"),
          generation: live.generation,
          windowed: mode === "window",
        }),
      ),
    );
    unsubscribe = session.onEvent((event) => {
      const type = event.payload.type;
      if (type === "turnStart" || type === "turnEnd") {
        busy = type === "turnStart";
        live.status("live", busy, visible);
      }
      const message = sceneMessageForInstallation(installation, event, false);
      if (message) live.event(message);
    });
    await deliveries;
    unsubscribeNotice = offer.subscribeNotice((notice) => {
      deliveries = deliveries
        .then(async () => {
          if (current())
            await page.evaluate(
              (value) => window.sceneHost.notice(value),
              notice,
            );
        })
        .catch(() => {});
    });
  }
  /** Dispose of a window that closed or never finished starting. */
  async function discardWindow() {
    const ended = surface;
    surface = undefined;
    bridge?.dispose();
    bridge = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    unsubscribeNotice?.();
    unsubscribeNotice = undefined;
    await ended?.close().catch(() => {});
  }

  /** Shows the scene in a desktop window until the person returns to chat. */
  async function showWindow(signal: AbortSignal) {
    const stop = AbortSignal.any([signal, lifetime.signal]);
    if (stop.aborted) return;
    await presentWindow(
      stop,
      async () => {
        if (surface?.window?.closed || surface?.page.isClosed())
          await discardWindow();
        if (stop.aborted) return;
        const opening = !surface;
        surface ??= await openWindowSurface(scene.title ?? "Scene");
        const candidate = surface;
        if (!candidate.window)
          throw new Error("The scene surface has no window.");
        return {
          window: candidate.window,
          pageClosed: () => candidate.page.isClosed(),
          async mount() {
            if (opening) await mount(candidate.page);
            if (failure) throw failure;
          },
          reveal: () =>
            candidate.page.evaluate(() => window.sceneHost.visible(true)),
        };
      },
      (window) => {
        shownWindow = window;
        if (window) bridge?.status("live", busy, true);
      },
      discardWindow,
    );
    if (failure) throw failure;
  }

  return {
    /** Brings an open scene window to the front. */
    raise() {
      if (visible) shownWindow?.show();
    },
    async show(signal: AbortSignal, hide: () => void, quit: () => void) {
      back = hide;
      visible = true;
      if (mode === "window") {
        const conceal = () => {
          visible = false;
          bridge?.status("live", busy, false);
        };
        signal.addEventListener("abort", conceal, { once: true });
        try {
          await showWindow(signal);
        } finally {
          signal.removeEventListener("abort", conceal);
          visible = false;
          bridge?.status("live", busy, false);
          back = undefined;
          if (surface && !closed && !surface.window?.closed)
            await surface.page
              .evaluate(() => window.sceneHost?.visible(false))
              .catch(() => {});
        }
        return;
      }
      const confirmQuit = quitConfirmation((message) => {
        void surface?.page
          .evaluate((hint) => {
            const element = document.getElementById("quit-hint");
            if (element) element.textContent = hint;
          }, message)
          .catch(() => {});
      });
      const conceal = () => {
        visible = false;
        bridge?.status("live", busy, false);
      };
      signal.addEventListener("abort", conceal, { once: true });
      try {
        await displayScene(
          async (size, frames) => {
            terminal = frames;
            if (!surface) {
              surface = await openSurface(size, mode);
              if (closed) return surface;
              await mount(surface.page);
            }
            if (failure) throw failure;
            await surface.page.evaluate(() => window.sceneHost.visible(true));
            bridge?.status("live", busy, true);
            return surface;
          },
          signal,
          quit,
          (page) => page.locator("#message").focus(),
          confirmQuit,
          copy,
        );
        if (failure) throw failure;
      } finally {
        terminal = undefined;
        confirmQuit.reset();
        signal.removeEventListener("abort", conceal);
        visible = false;
        bridge?.status("live", busy, false);
        back = undefined;
        if (surface && !closed)
          await surface.page
            .evaluate(() => window.sceneHost?.visible(false))
            .catch(() => {});
      }
    },
    async close() {
      closed = true;
      lifetime.abort();
      visible = false;
      bridge?.dispose();
      unsubscribeNotice?.();
      unsubscribe?.();
      await surface?.close();
    },
  };
}
