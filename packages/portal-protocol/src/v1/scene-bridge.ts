// The host-to-scene contract: what a host serves to run a scene document, and
// the local messages the two sides exchange over a MessagePort. These messages
// are NOT Portal events; they never reach the wire. One module holds both
// sides so a host's validator and the bootstrap it serves cannot drift.
//
// Trust model. Everything in a scene document is untrusted. The host serves
// the document from a dedicated origin with `SCENE_DOCUMENT_CSP`, in an iframe
// with `sandbox="allow-scripts"` (opaque origin). `buildSceneDocument` puts a
// small trusted bootstrap BEFORE the first untrusted byte; it defines
// `window.scene` and accepts exactly one MessagePort, from the parent only.
// The host validates every message from the port with `parseSceneToHost`,
// whether or not the document used the helper.

import { sceneDocumentCsp } from "./scene-csp.ts";
import { sceneFileAccessAllows } from "./scene-file-access.ts";
import {
  validSceneIdentifier,
  validSceneJson,
  validSceneString,
} from "./scene-limits.ts";
import {
  SCENE_LINK_URL_MAX_BYTES,
  type SceneLinkRefusal,
  type SceneLinkStatus,
} from "./scene-links.ts";
import type { AgentEvent, FileAddedEvent, JsonValue } from "./types.ts";

/** Version of the bridge messages. A host ignores any other version. */
export const SCENE_BRIDGE_VERSION = 1;

/** Response policy for a scene document and every file of a bundle. Scripts,
 * styles, images, fonts, media, and requests come only from the scene origin
 * itself (`'self'`: the files of the same installation, which is all the
 * scene host serves) plus inline script and style and `data:`/`blob:` media.
 * `'self'` matches the scene origin although the document's origin is opaque
 * (checked in Chromium and Firefox). `'wasm-unsafe-eval'` allows wasm
 * compilation. Workers start only from blob URLs and inherit the policy.
 * The policy blocks `eval`, frames by URL and form targets. A `srcdoc`
 * frame makes no request and inherits this policy and the sandbox.
 * `sandbox allow-scripts` repeats the iframe sandbox in the response, so the
 * document also has an opaque origin if someone opens its URL directly. A host
 * appends `frame-ancestors <its app origins>`. An installation with declared
 * egress gets `sceneDocumentCsp(csp)` instead (scene-csp.ts). */
export const SCENE_DOCUMENT_CSP = sceneDocumentCsp();

/**
 * The policy an APP page sends so that a frame it embeds can load, and can
 * navigate itself, only to the listed origins. This is the control that stops
 * a scene from sending data out by navigating its own frame: the scene's
 * `connect-src` cannot restrict navigation, the parent's `frame-src` does.
 * `origins` is the scene origin plus any other origin the app already frames.
 * With no origin the app frames nothing by URL (`srcdoc` frames still work).
 */
export function appFrameSourcePolicy(origins: readonly string[]): string {
  return `frame-src ${origins.length > 0 ? origins.join(" ") : "'none'"}`;
}

/** The `sandbox` attribute of the scene iframe. Never add `allow-same-origin`. */
export const SCENE_IFRAME_SANDBOX = "allow-scripts";

/** Feature policy of the scene iframe: every powerful feature is denied. */
export const SCENE_IFRAME_ALLOW =
  "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'; usb 'none'; fullscreen 'none'; display-capture 'none'";

/** Largest serialized message a host accepts from a scene: the custom data
 * bound plus a small envelope allowance. */
export const SCENE_MESSAGE_MAX_BYTES = 65_536 + 1024;

export type SceneMode = "replay" | "readOnly" | "live";

/** How far, in CSS pixels, host UI drawn over the scene reaches in from each
 * edge of the frame. Each side is a finite number >= 0. */
export interface SceneSafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Facts about the host's own user interface around the scene. This group is
 * the home for each later UI fact. Today it holds only the safe-area insets,
 * with the MCP Apps name `safeAreaInsets`. */
export interface SceneHostUi {
  safeAreaInsets: SceneSafeAreaInsets;
}

/** What the host tells a scene about how it shows it: sent whole in `init`,
 * then changed with `hostContextChanged`. Like MCP Apps' host context, except
 * that Portal puts the safe-area insets under `ui`. */
export interface SceneHostContext {
  ui: SceneHostUi;
}

/** The `hostContext` of a `hostContextChanged`: only the members that
 * changed. `ui` merges key by key into the current `ui`, so a `ui` without
 * `safeAreaInsets` keeps the current insets. */
export interface SceneHostContextChange {
  ui?: Partial<SceneHostUi>;
}

/** Messages the host posts to the scene. */
export type HostToScene =
  | {
      v: 1;
      type: "init";
      generation: string;
      sceneId: string;
      initialState: JsonValue;
      /** What the host knows about how it shows the scene. A conforming host
       * always sends it, with `ui.safeAreaInsets`; a host that draws nothing
       * over the scene sends zero insets. */
      hostContext: SceneHostContext;
    }
  | {
      v: 1;
      type: "hostContextChanged";
      generation: string;
      /** Only the members that changed. The bootstrap merges it member by
       * member into the current host context, and `ui` key by key into the
       * current `ui`; a present `ui.safeAreaInsets` is the whole object. */
      hostContext: SceneHostContextChange;
    }
  | {
      v: 1;
      type: "event";
      generation: string;
      event: AgentEvent;
      replay: boolean;
    }
  | {
      v: 1;
      type: "fileAdded";
      generation: string;
      path: string;
      sha256: string;
      size: number;
      mimeType: string;
      replay: boolean;
    }
  | {
      v: 1;
      type: "fileRemoved";
      generation: string;
      path: string;
      replay: boolean;
    }
  | {
      v: 1;
      type: "microphone";
      generation: string;
      samples: Float32Array | null;
      sampleRate: number;
    }
  | { v: 1; type: "replayEnd"; generation: string }
  | {
      v: 1;
      type: "status";
      generation: string;
      mode: SceneMode;
      busy: boolean;
      /** False while the host shows the conversation instead of the scene.
       * A hidden scene keeps receiving events but cannot act. */
      visible: boolean;
    }
  | {
      v: 1;
      type: "commandResult";
      generation: string;
      requestId: string;
      status: "accepted" | "rejected" | "indeterminate";
      code?: string;
      sequence?: number;
    }
  | {
      v: 1;
      type: "fileResult";
      generation: string;
      requestId: string;
      status: SceneFileStatus;
      /** Why, when the file was not saved. */
      code?: SceneFileRefusal;
      /** The name the host saved under, when it saved. */
      name?: string;
    }
  | {
      v: 1;
      type: "viewResult";
      generation: string;
      requestId: string;
      /** `hidden` when the host now shows the conversation. */
      status: "hidden" | "refused";
      code?: SceneViewRefusal;
    }
  | {
      v: 1;
      type: "linkResult";
      generation: string;
      requestId: string;
      status: SceneLinkStatus;
      /** Why, when the host refused before asking the user. */
      code?: SceneLinkRefusal;
    };

/** Scene lifecycle events a host never forwards as `event` messages. */
const UNFORWARDED_EVENTS: readonly string[] = [
  "setScene",
  "setSceneView",
  "removeScene",
];

/** Command echoes a host never forwards as `event` messages. */
const UNFORWARDED_ECHOES: readonly string[] = [
  "sceneRejected",
  "addFile",
  "removeFile",
];

/**
 * The message, if any, a host posts to a scene for one durable event, in log
 * order (Portal.md, "The bridge"): a `fileAdded` or `fileRemoved` message
 * for a file event under one of the installation's `fileAccess` prefixes,
 * nothing for any other file event, for `setScene`, `setSceneView`,
 * `removeScene`, or for a `sceneRejected`, `addFile`, or `removeFile` echo,
 * and an `event` message for anything else. A transient event (no
 * `sequence`) gets nothing.
 */
export function sceneMessageForEvent(
  event: AgentEvent,
  generation: string,
  replay: boolean,
  fileAccess: readonly string[] | undefined,
): HostToScene | undefined {
  const payload = event.payload;
  if (event.sequence === undefined || UNFORWARDED_EVENTS.includes(payload.type))
    return undefined;
  if (payload.type === "fileAdded" || payload.type === "fileRemoved") {
    if (!sceneFileAccessAllows(fileAccess, payload.path)) return undefined;
    return payload.type === "fileAdded"
      ? fileAddedMessage(payload, generation, replay)
      : { v: 1, type: "fileRemoved", generation, path: payload.path, replay };
  }
  if (
    payload.type === "echoCommand" &&
    UNFORWARDED_ECHOES.includes(payload.command.type)
  )
    return undefined;
  return { v: 1, type: "event", generation, event, replay };
}

/**
 * The `event` message for one live `textDelta` (Portal.md, "Live text
 * deltas"): `replay` is false, and the event has no `sequence`. Nothing for
 * any other event, so a host calls it only for an event that
 * `sceneMessageForEvent` dropped for having no `sequence`. Whether the scene
 * is live and has opted in is the host's rule.
 */
export function sceneMessageForTransient(
  event: AgentEvent,
  generation: string,
): HostToScene | undefined {
  if (event.sequence !== undefined || event.payload.type !== "textDelta")
    return undefined;
  return { v: 1, type: "event", generation, event, replay: false };
}

/** The bridge message for one `fileAdded` payload. */
function fileAddedMessage(
  payload: FileAddedEvent,
  generation: string,
  replay: boolean,
): HostToScene {
  return {
    v: 1,
    type: "fileAdded",
    generation,
    path: payload.path,
    sha256: payload.sha256,
    size: payload.size,
    mimeType: payload.mimeType,
    replay,
  };
}

/** Why a host refused a scene's `minimize` request. */
export type SceneViewRefusal = "not-live" | "not-visible";

/** What became of one `saveFile` request. `declined` is the user's answer;
 * `refused` is the host's, before the user was asked. */
export type SceneFileStatus = "saved" | "declined" | "refused";

/** Why a host refused to save a file. */
export type SceneFileRefusal =
  | "not-live"
  | "not-visible"
  | "busy"
  | "too-large"
  | "unsupported-type"
  | "invalid-file"
  | "blocked"
  | "unsupported-host";

/** Messages a scene posts to the host. `custom` becomes a `custom` command
 * after the host's own checks. `saveFile` asks the host to save a file for the
 * user; its bytes travel beside this JSON envelope, as the `bytes` ArrayBuffer
 * of the same posted message, and are checked by the host (scene-files.ts).
 * `saveFile` never reaches the agent and adds nothing to the log. `minimize`
 * asks the host to show the conversation instead of the scene; it is local to
 * the host, like the user's own "Return to chat". `openLink` asks the host to
 * open a URL outside the frame, after the user agrees in host UI
 * (scene-links.ts); it is host-local too. */
export type SceneToHost =
  | { v: 1; type: "ready"; generation: string }
  | { v: 1; type: "replayed"; generation: string }
  | {
      v: 1;
      type: "custom";
      generation: string;
      requestId: string;
      name: string;
      data: JsonValue;
    }
  | {
      v: 1;
      type: "saveFile";
      generation: string;
      requestId: string;
      /** The scene's suggested file name. Untrusted; see `sceneFileName`. */
      name: string;
    }
  | { v: 1; type: "minimize"; generation: string; requestId: string }
  | {
      v: 1;
      type: "openLink";
      generation: string;
      requestId: string;
      /** The URL to open. Untrusted; see `sceneLinkTarget`. */
      url: string;
    };

/** Longest suggested file name a host reads, in UTF-8 bytes. */
export const SCENE_FILE_NAME_MAX_BYTES = 255;

/** True for a JSON object (not an array, not null). */
function isRecord(
  value: JsonValue | undefined,
): value is { [key: string]: JsonValue } {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/**
 * Validates one message from a scene's port. Returns undefined for anything
 * that is not a well-formed message of this version and this generation, so a
 * message from a replaced installation is dropped. A `custom` message must
 * carry a bounded request ID and name and bounded finite JSON data: the same
 * limits the wire command has, checked before the host builds that command.
 * A `saveFile` message must carry a bounded request ID and suggested name; its
 * bytes are not JSON and are not seen here. A `minimize` message carries only
 * a bounded request ID. An `openLink` message carries a bounded request ID and
 * a URL of at most `SCENE_LINK_URL_MAX_BYTES`; the URL itself is checked by
 * `sceneLinkTarget`.
 */
export function parseSceneToHost(
  value: JsonValue | undefined,
  generation: string,
): SceneToHost | undefined {
  if (!isRecord(value)) return undefined;
  if (value.v !== SCENE_BRIDGE_VERSION || value.generation !== generation)
    return undefined;
  if (value.type === "ready" || value.type === "replayed")
    return { v: 1, type: value.type, generation };
  if (value.type === "minimize")
    return validSceneIdentifier(value.requestId)
      ? { v: 1, type: "minimize", generation, requestId: value.requestId }
      : undefined;
  if (value.type === "openLink")
    return validSceneIdentifier(value.requestId) &&
      validSceneString(value.url, SCENE_LINK_URL_MAX_BYTES)
      ? {
          v: 1,
          type: "openLink",
          generation,
          requestId: value.requestId,
          url: value.url,
        }
      : undefined;
  if (value.type === "saveFile")
    return validSceneIdentifier(value.requestId) &&
      validSceneString(value.name, SCENE_FILE_NAME_MAX_BYTES, true)
      ? {
          v: 1,
          type: "saveFile",
          generation,
          requestId: value.requestId,
          name: value.name,
        }
      : undefined;
  if (value.type !== "custom") return undefined;
  if (
    !validSceneIdentifier(value.requestId) ||
    !validSceneIdentifier(value.name) ||
    !Object.hasOwn(value, "data") ||
    !validSceneJson(value.data)
  )
    return undefined;
  return {
    v: 1,
    type: "custom",
    generation,
    requestId: value.requestId,
    name: value.name,
    data: value.data,
  };
}

/** What `scene.onStatus` reports: whether input is possible now. */
export interface SceneStatus {
  mode: SceneMode;
  busy: boolean;
  visible: boolean;
}

/**
 * The API the bootstrap defines as `window.scene`, for scene authors who
 * write TypeScript. `import type { SceneWindowApi } from "@portal-protocol/core/v1"`
 * and declare `window.scene: SceneWindowApi`; nothing else is imported, since
 * a scene has no network and the host supplies the object.
 */
export interface SceneWindowApi {
  /** `fn(initialState)`, once, before replay. */
  onInit(fn: (initialState: JsonValue) => void): void;
  /** `fn(event, replay)` for each durable event the scene may receive: the
   * replay of the log first (`replay` true), then live events. With
   * `{ transient: true }` `fn` also gets each `textDelta` the host forwards
   * while the scene is live (no `sequence`, `replay` false); otherwise it
   * gets durable events only. */
  onEvent(
    fn: (event: AgentEvent, replay: boolean) => void,
    options?: { transient?: boolean },
  ): void;
  /** `fn(file, replay)` for each session file added under the scene's
   * declared file access. The file is at `files/<path>` (encoded as in a
   * `files:` reference) under the installation's base. */
  onFileAdded(
    fn: (
      file: { path: string; sha256: string; size: number; mimeType: string },
      replay: boolean,
    ) => void,
  ): void;
  /** `fn({ path }, replay)` for each removal under the declared prefixes. */
  onFileRemoved(fn: (file: { path: string }, replay: boolean) => void): void;
  /** Live mono PCM in Hz. Capture ends with (null, 0). */
  onMicrophone(
    fn: (samples: Float32Array | null, sampleRate: number) => void,
  ): void;
  /** `fn(status)` whenever the mode, busy state, or visibility changes. */
  onStatus(fn: (status: SceneStatus) => void): void;
  /** The current host context, a frozen snapshot: zero insets before `init`,
   * then the `init` value with each `hostContextChanged` merged in. The same
   * insets are on the root element as the CSS custom properties
   * `--scene-safe-area-inset-top`, `-right`, `-bottom` and `-left`. */
  readonly hostContext: SceneHostContext;
  /** `fn(hostContext)` after each `hostContextChanged` is merged. Not called
   * for `init`: the `init` value is in `hostContext` before `onInit` handlers
   * run. */
  onHostContextChanged(fn: (hostContext: SceneHostContext) => void): void;
  /** Sends one `custom` command. Resolves `{ sequence }` on acceptance;
   * rejects with an Error whose message is the refusal code. */
  send(name: string, data: JsonValue): Promise<{ sequence: number }>;
  /** Asks the host to save a file for the user (being replaced by chat
   * artifacts). */
  saveFile(
    name: string,
    bytes: ArrayBuffer | ArrayBufferView,
  ): Promise<{ name: string }>;
  /** Asks the host to show the conversation instead of the scene. */
  minimize(): Promise<void>;
  /** Asks the host to open a URL outside the scene, after the user agrees.
   * Resolves when the host opened it; rejects with `declined` or a refusal
   * code. A click on a plain `<a href>` and `window.open(url)` call this. */
  openLink(url: string): Promise<void>;
}

/**
 * The trusted script at the top of every served scene document. It is plain
 * browser JavaScript kept as text, because a host serves it and never runs it.
 * It defines `window.scene`:
 *
 *   scene.onInit(fn)     fn(initialState)       once, before replay
 *   scene.onEvent(fn, { transient })
 *                        fn(event, replay)      durable and live Portal events;
 *                                              also each textDelta when
 *                                              transient is true (default false)
 *   scene.onFileAdded(fn)   fn({ path, sha256, size, mimeType }, replay)
 *                                              a file under declared file access
 *   scene.onFileRemoved(fn) fn({ path }, replay)
 *   scene.onStatus(fn)   fn({ mode, busy, visible })
 *                                              mode: "replay" | "readOnly" | "live";
 *                                              visible: false while hidden
 *   scene.hostContext    { ui: { safeAreaInsets: { top, right, bottom, left } } }
 *                                              current value, frozen
 *   scene.onHostContextChanged(fn) fn(hostContext)
 *                                              after each hostContextChanged
 *   scene.send(name, data) -> Promise            resolves on command ACCEPTANCE
 *   scene.saveFile(name, bytes) -> Promise       resolves { name } when SAVED;
 *                                                rejects with "declined" or the
 *                                                host's refusal code
 *   scene.minimize() -> Promise                  resolves when the host shows
 *                                                the conversation instead
 *   scene.openLink(url) -> Promise               resolves when the host OPENED
 *                                                the URL; rejects with "declined"
 *                                                or the host's refusal code
 *
 * A hidden scene cannot send, save, or open a link; there is no way for a
 * scene to show itself again.
 *
 * Links. The frame cannot open a tab, and navigating the frame itself stops
 * the scene, so the bootstrap turns link clicks into `openLink`. A capture
 * listener on `window` notes each `click` and middle-button `auxclick` whose
 * target is inside an `<a href>` or `<area href>`. Fragment links within the
 * document and `javascript:` links are left alone. The decision waits for the
 * end of the bubble phase, so a scene that handles the click itself (a
 * router, for example) and calls `preventDefault()` keeps it; if the scene
 * stops propagation, the decision runs in the next microtask instead. Then,
 * unless the scene prevented it, the bootstrap prevents the navigation, and
 * for a URL on another origin it calls `openLink`. A link to the scene's own
 * origin does nothing: it would replace the approved document. `window.open`
 * calls `openLink` and returns null. None of this proves a click: scene code
 * can post `openLink` itself, so the host asks the user for every link that
 * is not one of its own pages (Portal.md, "Host pages").
 *
 * Host context. The bootstrap keeps the host context the host sent in `init`
 * and merges each later `hostContextChanged` into it, member by member, and
 * `ui` key by key: a `ui` without `safeAreaInsets`, or a `ui` that is not an
 * object, keeps the current insets. It ignores members it does not know,
 * reads a side that is not a finite number >= 0 as 0, and uses zero insets
 * when `init` has no usable `hostContext.ui.safeAreaInsets` (an older host).
 * A `hostContextChanged` before `init` is ignored. It sets the insets on
 * `document.documentElement` as `--scene-safe-area-inset-top`,
 * `-right`, `-bottom` and `-left` (`<number>px`): `0px` when it starts, then
 * on `init` and each `hostContextChanged`, before any handler runs.
 *
 * It accepts one `connect` message, only from `parent`, takes the generation
 * from it, and ignores every later window message. The document URL is not a
 * secret from the scene, so the bootstrap holds no secret.
 */
export const SCENE_BOOTSTRAP_SOURCE = `(() => {
  let port;
  let generation;
  let mode = "replay";
  let busy = true;
  let visible = true;
  let initialized = false;
  let hostContext;
  const handlers = { microphone: [], init: [], event: [], status: [], fileAdded: [], fileRemoved: [], hostContext: [] };
  const sides = ["top", "right", "bottom", "left"];
  const side = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);
  const readInsets = (value) => {
    const insets = value && typeof value === "object" ? value : {};
    return Object.freeze({ top: side(insets.top), right: side(insets.right), bottom: side(insets.bottom), left: side(insets.left) });
  };
  const setHostContext = (safeAreaInsets) => {
    hostContext = Object.freeze({ ui: Object.freeze({ safeAreaInsets }) });
    const root = document.documentElement;
    if (!root || !root.style) return;
    for (const name of sides) root.style.setProperty("--scene-safe-area-inset-" + name, safeAreaInsets[name] + "px");
  };
  const isObject = (value) => Boolean(value) && typeof value === "object";
  const changedInsets = (change) => {
    const ui = isObject(change) ? change.ui : undefined;
    return isObject(ui) && Object.hasOwn(ui, "safeAreaInsets") ? readInsets(ui.safeAreaInsets) : hostContext.ui.safeAreaInsets;
  };
  setHostContext(readInsets(undefined));
  const requests = new Map();
  const fail = (code) => Promise.reject(new Error(code));
  const api = Object.freeze({
    onMicrophone(handler) { handlers.microphone.push(handler); },
    onInit(handler) { handlers.init.push(handler); },
    onEvent(handler, options) { handlers.event.push({ handler, transient: Boolean(options) && options.transient === true }); },
    onFileAdded(handler) { handlers.fileAdded.push(handler); },
    onFileRemoved(handler) { handlers.fileRemoved.push(handler); },
    onStatus(handler) { handlers.status.push(handler); },
    get hostContext() { return hostContext; },
    onHostContextChanged(handler) { handlers.hostContext.push(handler); },
    send(name, data) {
      if (!port) return fail("scene-not-connected");
      if (!visible) return fail("not-visible");
      // A turn in progress does not hold a send back: the agent handles a
      // scene call at once and queues other input.
      if (mode !== "live") return fail("not-ready-or-busy");
      const requestId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        requests.set(requestId, { resolve, reject });
        port.postMessage({ v: 1, generation, type: "custom", requestId, name, data });
      });
    },
    saveFile(name, bytes) {
      if (!port) return fail("scene-not-connected");
      if (mode !== "live") return fail("not-live");
      if (!visible) return fail("not-visible");
      const view = ArrayBuffer.isView(bytes) ? bytes : new Uint8Array(bytes);
      const copy = new Uint8Array(view.byteLength);
      copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
      const requestId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        requests.set(requestId, { resolve, reject });
        port.postMessage({ v: 1, generation, type: "saveFile", requestId, name: String(name), bytes: copy.buffer }, [copy.buffer]);
      });
    },
    minimize() {
      if (!port) return fail("scene-not-connected");
      if (mode !== "live") return fail("not-live");
      if (!visible) return fail("not-visible");
      const requestId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        requests.set(requestId, { resolve, reject });
        port.postMessage({ v: 1, generation, type: "minimize", requestId });
      });
    },
    openLink(url) {
      if (!port) return fail("scene-not-connected");
      if (mode !== "live") return fail("not-live");
      if (!visible) return fail("not-visible");
      const requestId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        requests.set(requestId, { resolve, reject });
        port.postMessage({ v: 1, generation, type: "openLink", requestId, url: String(url) });
      });
    },
  });
  window.scene = api;
  const decided = new WeakSet();
  const links = new WeakMap();
  const linkOf = (event) => {
    const target = event.target;
    const anchor = target && typeof target.closest === "function" ? target.closest("a[href], area[href]") : null;
    if (!anchor) return undefined;
    try { return new URL(anchor.getAttribute("href"), document.baseURI); } catch { return undefined; }
  };
  const inDocument = (url) => url.origin === location.origin && url.pathname === location.pathname && url.search === location.search && url.hash !== "";
  const decide = (event, url) => {
    if (decided.has(event)) return;
    decided.add(event);
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (url.origin !== location.origin) api.openLink(url.href).catch(() => {});
  };
  const capture = (event) => {
    if (event.type === "auxclick" && event.button !== 1) return;
    const url = linkOf(event);
    if (!url || url.protocol === "javascript:" || inDocument(url)) return;
    links.set(event, url);
    for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
      const stop = event[name];
      event[name] = function () {
        queueMicrotask(() => decide(event, url));
        return stop.call(this);
      };
    }
  };
  const bubble = (event) => {
    const url = links.get(event);
    if (url) decide(event, url);
  };
  for (const type of ["click", "auxclick"]) {
    window.addEventListener(type, capture, true);
    window.addEventListener(type, bubble);
  }
  window.open = (url) => {
    try { api.openLink(new URL(String(url), document.baseURI).href).catch(() => {}); } catch {}
    return null;
  };
  function receive({ data }) {
    if (!data || data.v !== 1 || data.generation !== generation) return;
    if (data.type === "init") {
      initialized = true;
      const ui = isObject(data.hostContext) ? data.hostContext.ui : undefined;
      setHostContext(readInsets(isObject(ui) ? ui.safeAreaInsets : undefined));
      for (const h of handlers.init) h(data.initialState);
    }
    if (data.type === "hostContextChanged" && initialized) {
      setHostContext(changedInsets(data.hostContext));
      for (const h of handlers.hostContext) h(hostContext);
    }
    if (data.type === "event") for (const h of handlers.event) if (h.transient || data.event.sequence !== undefined) h.handler(data.event, data.replay);
    if (data.type === "fileAdded") for (const h of handlers.fileAdded) h({ path: data.path, sha256: data.sha256, size: data.size, mimeType: data.mimeType }, data.replay);
    if (data.type === "fileRemoved") for (const h of handlers.fileRemoved) h({ path: data.path }, data.replay);
    if (data.type === "microphone" && mode === "live" && visible) {
      for (const h of handlers.microphone) h(data.samples, data.sampleRate);
    }
    if (data.type === "status") {
      mode = data.mode;
      busy = data.busy;
      visible = data.visible !== false;
      for (const h of handlers.status) h({ mode, busy, visible });
    }
    if (data.type === "replayEnd") port.postMessage({ v: 1, generation, type: "replayed" });
    if (data.type === "commandResult") {
      const request = requests.get(data.requestId);
      if (!request) return;
      requests.delete(data.requestId);
      if (data.status === "accepted") request.resolve({ sequence: data.sequence });
      else request.reject(new Error(data.code || data.status));
    }
    if (data.type === "fileResult") {
      const request = requests.get(data.requestId);
      if (!request) return;
      requests.delete(data.requestId);
      if (data.status === "saved") request.resolve({ name: data.name });
      else request.reject(new Error(data.code || data.status));
    }
    if (data.type === "viewResult") {
      const request = requests.get(data.requestId);
      if (!request) return;
      requests.delete(data.requestId);
      if (data.status === "hidden") {
        visible = false;
        request.resolve();
      }
      else request.reject(new Error(data.code || data.status));
    }
    if (data.type === "linkResult") {
      const request = requests.get(data.requestId);
      if (!request) return;
      requests.delete(data.requestId);
      if (data.status === "opened") request.resolve();
      else request.reject(new Error(data.code || data.status));
    }
  }
  function connect(event) {
    const message = event.data;
    if (event.source !== parent || port || !event.ports[0]) return;
    if (!message || message.type !== "connect" || String(message.generation) !== message.generation) return;
    generation = message.generation;
    port = event.ports[0];
    window.removeEventListener("message", connect);
    port.onmessage = receive;
    port.postMessage({ v: 1, generation, type: "ready" });
  }
  window.addEventListener("message", connect);
})();`;

/**
 * Composes the document a host serves for one installation: the bootstrap
 * first, then the untrusted source as it is. The source is not rewritten or
 * sanitized; the response policy and the sandbox are the boundary. A literal
 * "</script>" cannot occur in the bootstrap, so the untrusted bytes cannot
 * start inside it.
 */
export function buildSceneDocument(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><script>${SCENE_BOOTSTRAP_SOURCE}</script></head><body>${html}</body></html>`;
}
