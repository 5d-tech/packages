// The host side of the scene bridge (Portal.md, "Scene host requirements"),
// once, for every host. `createSceneBridgeHost` holds the rules and needs no
// DOM and no transport: it takes `post` and gives `receive`, so a host that
// keeps its session outside the page (a terminal client that relays the
// port) runs the same code as a browser host. `mountSceneFrame` is the
// browser adapter: the sandboxed iframe and its MessageChannel. The log
// helpers decide which installation is current and which events it gets.

import {
  type HostToScene,
  parseSceneToHost,
  SCENE_BOOTSTRAP_SOURCE,
  SCENE_IFRAME_ALLOW,
  SCENE_IFRAME_SANDBOX,
  SCENE_MESSAGE_MAX_BYTES,
  type SceneFileRefusal,
  type SceneFileStatus,
  type SceneHostContext,
  type SceneHostContextChange,
  type SceneMode,
  sceneMessageForEvent,
} from "./scene-bridge.ts";
import type { SceneLinkRefusal, SceneLinkStatus } from "./scene-links.ts";
import {
  type AgentEvent,
  type JsonValue,
  PortalError,
  type SceneCsp,
  type SetSceneEvent,
} from "./types.ts";

/** One installation: its `setScene` payload and the sequence of that event. */
export interface SceneInstallation {
  scene: SetSceneEvent;
  sequence: number;
}

/** The installation a host shows: the latest durable `setScene` that no
 * later `removeScene` for the same scene cleared. */
export function currentSceneInstallation(
  log: readonly AgentEvent[],
): SceneInstallation | undefined {
  let current: SceneInstallation | undefined;
  for (const event of log) {
    const payload = event.payload;
    if (event.sequence === undefined) continue;
    if (payload.type === "setScene")
      current = { scene: payload, sequence: event.sequence };
    else if (
      payload.type === "removeScene" &&
      payload.sceneId === current?.scene.sceneId
    )
      current = undefined;
  }
  return current;
}

/** The bridge message for one durable event after `installation`: the
 * protocol's rules (`sceneMessageForEvent`), and no `custom` output of
 * another scene. Undefined for an event at or before the installation. The
 * bridge host sets the generation. */
export function sceneMessageForInstallation(
  installation: SceneInstallation,
  event: AgentEvent,
  replay: boolean,
): HostToScene | undefined {
  if (event.sequence === undefined || event.sequence <= installation.sequence)
    return undefined;
  const payload = event.payload;
  if (
    payload.type === "custom" &&
    payload.sceneId !== installation.scene.sceneId
  )
    return undefined;
  return sceneMessageForEvent(event, "", replay, installation.scene.fileAccess);
}

/** The replay of `log` for `installation`, in log order. */
export function sceneReplay(
  installation: SceneInstallation,
  log: readonly AgentEvent[],
): HostToScene[] {
  const messages: HostToScene[] = [];
  for (const event of log) {
    const message = sceneMessageForInstallation(installation, event, true);
    if (message) messages.push(message);
  }
  return messages;
}

/** The host context of a host that draws nothing over the scene. */
const NO_INSETS: SceneHostContext = {
  ui: { safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } },
};

/** Most messages a scene may send in one second before the host stops it. */
export const SCENE_MESSAGE_RATE_LIMIT = 20;
/** Most `custom` requests one mounted scene may make. */
export const SCENE_REQUEST_LIMIT = 500;
/** How long a scene has to finish the handshake, in milliseconds. */
export const SCENE_READY_TIMEOUT_MS = 5000;

type Distribute<T> = T extends unknown ? Omit<T, "v" | "generation"> : never;
/** A host message before the bridge adds its version and generation. */
export type SceneHostMessage = Distribute<HostToScene>;

export interface SceneBridgeHostOptions {
  /** The installation's `sceneId` and `initialState`, sent in `init`. */
  scene: Pick<SetSceneEvent, "sceneId" | "initialState">;
  /** Posts one message on the host's end of the scene's port. */
  post(message: HostToScene): void;
  /** The messages for the log so far, in order (`sceneReplay`). Called once,
   * when the scene is ready; later events go through `event`, so none is
   * lost or repeated if the log is read at that moment. */
  replay(): Iterable<HostToScene>;
  /** Sends one scene `custom` command. A rejection's `code` (or message)
   * is the refusal code the scene sees. */
  send(name: string, data: JsonValue): Promise<{ sequence: number }>;
  /** Whether the host takes scene input now. Default: always. */
  canSend?(): boolean;
  /** Shows the conversation instead of the scene. Returns false when the
   * host cannot. Without it, `minimize` is refused. */
  minimize?(): boolean;
  /** Saves a file for the user. Without it, `saveFile` is refused with
   * `unsupported-host`. */
  saveFile?(
    name: string,
    bytes: ArrayBuffer | undefined,
  ): Promise<{
    status: SceneFileStatus;
    code?: SceneFileRefusal;
    name?: string;
  }>;
  /** Opens a link after the user agrees. Without it, `openLink` is refused
   * with `unsupported-host`. */
  openLink?(
    url: string,
  ): Promise<{ status: SceneLinkStatus; code?: SceneLinkRefusal }>;
  /** What the host draws over the scene. Default: nothing (zero insets). */
  hostContext?: SceneHostContext;
  /** Called once, when the scene has replayed; the host then sends `status`. */
  onReady?(): void;
  /** Called once when the host stops the scene, with text for the user. */
  onError(message: string): void;
  /** The channel's generation. Default: a random UUID. */
  generation?: string;
  /** Default `SCENE_READY_TIMEOUT_MS`. */
  readyTimeoutMs?: number;
}

export interface SceneBridgeHost {
  readonly generation: string;
  /** True once the scene has replayed and may send. */
  readonly live: boolean;
  /** Handles one message from the scene's port. `bytes` is the ArrayBuffer
   * that a `saveFile` message carries beside its JSON members. */
  receive(data: JsonValue | undefined, bytes?: ArrayBuffer): void;
  /** Posts one live message (`event`, `fileAdded` or `fileRemoved`) once
   * the scene is ready; before that, `replay` covers it. */
  event(message: HostToScene | SceneHostMessage): void;
  /** Posts the scene's status once it is live. */
  status(mode: SceneMode, busy: boolean, visible?: boolean): void;
  /** Posts a change to the host context once the scene has `init`. */
  hostContextChanged(change: SceneHostContextChange): void;
  /** The frame loaded a second document: the channel is revoked. */
  navigated(): void;
  /** Stops the bridge; later calls do nothing. */
  dispose(): void;
}

/** UTF-8 length of a string. */
function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The host side of one mounted scene's bridge. */
export function createSceneBridgeHost(
  options: SceneBridgeHostOptions,
): SceneBridgeHost {
  const generation = options.generation ?? crypto.randomUUID();
  const requestIds = new Set<string>();
  let ready = false;
  let live = false;
  let disposed = false;
  let outstanding = false;
  let burst = 0;
  let windowStart = Date.now();
  const timeout = setTimeout(
    () => fail("Scene did not become ready."),
    options.readyTimeoutMs ?? SCENE_READY_TIMEOUT_MS,
  );

  function post(message: HostToScene | SceneHostMessage) {
    if (disposed) return;
    // SAFETY: `message` is a HostToScene, or one with `v` and `generation`
    // left out (SceneHostMessage); setting both gives the same member back.
    options.post({ ...message, v: 1, generation } as HostToScene);
  }

  function dispose() {
    disposed = true;
    clearTimeout(timeout);
  }

  /** Stops the scene with trusted text, never scene-authored markup. */
  function fail(message: string) {
    if (disposed) return;
    dispose();
    options.onError(message);
  }

  async function custom(requestId: string, name: string, data: JsonValue) {
    const result = { type: "commandResult", requestId } as const;
    if (requestIds.has(requestId))
      return post({ ...result, status: "rejected", code: "duplicate-request" });
    if (outstanding || options.canSend?.() === false)
      return post({ ...result, status: "rejected", code: "not-ready-or-busy" });
    if (requestIds.size >= SCENE_REQUEST_LIMIT)
      return fail("Scene reached its request limit.");
    requestIds.add(requestId);
    outstanding = true;
    try {
      const accepted = await options.send(name, data);
      post({ ...result, status: "accepted", sequence: accepted.sequence });
    } catch (error) {
      // A Portal error's code, else the message: what the scene's promise
      // rejects with.
      const code =
        error instanceof PortalError
          ? error.code
          : error instanceof Error && error.message
            ? error.message
            : "rejected";
      post({
        ...result,
        status:
          code === "delivery-indeterminate" ? "indeterminate" : "rejected",
        code,
      });
    } finally {
      outstanding = false;
    }
  }

  async function saveFile(
    requestId: string,
    name: string,
    bytes: ArrayBuffer | undefined,
  ) {
    const result = { type: "fileResult", requestId } as const;
    if (!options.saveFile)
      return post({ ...result, status: "refused", code: "unsupported-host" });
    try {
      const saved = await options.saveFile(name, bytes);
      post({ ...result, ...saved });
    } catch {
      post({ ...result, status: "refused", code: "invalid-file" });
    }
  }

  async function openLink(requestId: string, url: string) {
    const result = { type: "linkResult", requestId } as const;
    if (!options.openLink)
      return post({ ...result, status: "refused", code: "unsupported-host" });
    try {
      post({ ...result, ...(await options.openLink(url)) });
    } catch {
      post({ ...result, status: "refused", code: "blocked" });
    }
  }

  function receive(data: JsonValue | undefined, bytes?: ArrayBuffer) {
    if (disposed) return;
    const now = Date.now();
    if (now - windowStart > 1000) {
      burst = 0;
      windowStart = now;
    }
    if (++burst > SCENE_MESSAGE_RATE_LIMIT)
      return fail("Scene exceeded the message rate limit.");
    // The size check runs after structured clone; it is not a memory sandbox.
    let encoded: string | undefined;
    try {
      encoded = JSON.stringify(data);
    } catch {
      return fail("Scene sent invalid JSON.");
    }
    if (encoded === undefined || utf8Length(encoded) > SCENE_MESSAGE_MAX_BYTES)
      return fail("Scene message exceeded the size limit.");
    const message = parseSceneToHost(data, generation);
    if (!message) return;
    switch (message.type) {
      case "ready": {
        if (ready) return;
        ready = true;
        post({ type: "status", mode: "replay", busy: true, visible: true });
        post({
          type: "init",
          sceneId: options.scene.sceneId,
          initialState: options.scene.initialState ?? null,
          hostContext: options.hostContext ?? NO_INSETS,
        });
        for (const replayed of options.replay()) post(replayed);
        post({ type: "replayEnd" });
        return;
      }
      case "replayed":
        if (!ready || live) return;
        live = true;
        clearTimeout(timeout);
        options.onReady?.();
        return;
      case "minimize": {
        const hidden = live && options.minimize?.() === true;
        post(
          hidden
            ? {
                type: "viewResult",
                requestId: message.requestId,
                status: "hidden",
              }
            : {
                type: "viewResult",
                requestId: message.requestId,
                status: "refused",
                code: live ? "not-visible" : "not-live",
              },
        );
        return;
      }
      case "saveFile":
        void saveFile(message.requestId, message.name, bytes);
        return;
      case "openLink":
        void openLink(message.requestId, message.url);
        return;
      case "custom":
        if (live) void custom(message.requestId, message.name, message.data);
        return;
    }
  }

  return {
    generation,
    get live() {
      return live && !disposed;
    },
    receive,
    event(message) {
      if (ready) post(message);
    },
    status(mode, busy, visible = true) {
      if (live) post({ type: "status", mode, busy, visible });
    },
    hostContextChanged(change) {
      if (ready) post({ type: "hostContextChanged", hostContext: change });
    },
    navigated() {
      fail(
        "Scene navigated. The channel was revoked; a request may already have escaped.",
      );
    },
    dispose,
  };
}

/**
 * The policy of a scene document mounted through `srcdoc`. A `srcdoc`
 * document has no response headers, so the policy is a meta tag, and a meta
 * tag cannot carry `sandbox` (the iframe attribute does). It names no
 * `'self'`: with no URL of its own, the document would match its parent's
 * origin, where the host and often the agent live. Declared egress is added
 * as in `sceneDocumentCsp`.
 */
export function sceneSrcdocCsp(csp?: SceneCsp): string {
  const connect = csp?.connectDomains?.length
    ? csp.connectDomains.join(" ")
    : "'none'";
  const resource = (csp?.resourceDomains ?? [])
    .map((origin) => ` ${origin}`)
    .join("");
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'wasm-unsafe-eval'${resource}`,
    `style-src 'unsafe-inline'${resource}`,
    `connect-src ${connect}`,
    `img-src data: blob:${resource}`,
    `font-src data:${resource}`,
    `media-src data: blob:${resource}`,
    "frame-src 'none'",
    "worker-src blob:",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "webrtc 'block'",
  ].join("; ");
}

/** The `srcdoc` of a one-document scene: the policy, then the bootstrap,
 * then the untrusted source as it is. */
export function buildSceneSrcdoc(html: string, csp?: SceneCsp): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${sceneSrcdocCsp(csp)}"><script>${SCENE_BOOTSTRAP_SOURCE}</script></head><body>${html}</body></html>`;
}

/** The members of an iframe element that `mountSceneFrame` uses. */
interface SceneIframe {
  title: string;
  referrerPolicy: string;
  src: string;
  srcdoc: string;
  readonly dataset: { [key: string]: string | undefined };
  readonly contentWindow: {
    postMessage(
      message: { type: "connect"; generation: string },
      targetOrigin: string,
      transfer: MessagePort[],
    ): void;
  } | null;
  setAttribute(name: string, value: string): void;
  addEventListener(type: "load", listener: () => void): void;
  remove(): void;
}

/** The element the scene's iframe replaces the children of. Its document
 * makes the iframe. */
export interface SceneFrameContainer {
  readonly ownerDocument: { createElement(tagName: "iframe"): SceneIframe };
  replaceChildren(...nodes: SceneIframe[]): void;
}

export interface SceneFrameOptions
  extends Omit<SceneBridgeHostOptions, "post" | "generation" | "scene"> {
  /** The URL of the served document (`buildSceneDocument` behind
   * `sceneDocumentCsp`). Without it the document is mounted from
   * `scene.html` through `srcdoc`. */
  documentUrl?: string;
}

export interface SceneFrame {
  readonly bridge: SceneBridgeHost;
  /** See `SceneBridgeHost.event`. */
  event(message: HostToScene | SceneHostMessage): void;
  /** See `SceneBridgeHost.status`. */
  status(mode: SceneMode, busy: boolean, visible?: boolean): void;
  /** Removes the frame and revokes its channel. */
  dispose(): void;
}

/**
 * Mounts one installation in a sandboxed iframe in `container`, in a
 * browser. Each mount has its own generation and channel; a second document
 * load stops the scene.
 */
export function mountSceneFrame(
  container: SceneFrameContainer,
  scene: Pick<SetSceneEvent, "sceneId" | "title" | "initialState" | "csp"> & {
    html?: string;
  },
  options: SceneFrameOptions,
): SceneFrame {
  const frame = container.ownerDocument.createElement("iframe");
  const channel = new MessageChannel();
  let loads = 0;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    bridge.dispose();
    channel.port1.close();
    channel.port2.close();
    frame.remove();
  };
  const bridge = createSceneBridgeHost({
    ...options,
    scene,
    post: (message) => channel.port1.postMessage(message),
    onError(message) {
      close();
      options.onError(message);
    },
  });
  channel.port1.onmessage = ({ data }) =>
    bridge.receive(
      data,
      data?.bytes instanceof ArrayBuffer ? data.bytes : undefined,
    );
  frame.title = scene.title ?? "Scene";
  frame.setAttribute("sandbox", SCENE_IFRAME_SANDBOX);
  frame.setAttribute("allow", SCENE_IFRAME_ALLOW);
  frame.referrerPolicy = "no-referrer";
  frame.dataset.sceneId = scene.sceneId;
  frame.addEventListener("load", () => {
    if (closed) return;
    if (++loads > 1) return bridge.navigated();
    frame.contentWindow?.postMessage(
      { type: "connect", generation: bridge.generation },
      "*",
      [channel.port2],
    );
  });
  if (options.documentUrl) frame.src = options.documentUrl;
  else frame.srcdoc = buildSceneSrcdoc(scene.html ?? "", scene.csp);
  container.replaceChildren(frame);
  return {
    bridge,
    event: (message) => bridge.event(message),
    status: (mode, busy, visible) => bridge.status(mode, busy, visible),
    dispose: close,
  };
}
