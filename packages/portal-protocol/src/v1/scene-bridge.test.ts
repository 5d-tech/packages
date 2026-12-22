// Checks the host-side validator and the served document of the scene bridge,
// and runs the bootstrap against a fake window to check what it hands a scene.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  buildSceneDocument,
  type HostToScene,
  parseSceneToHost,
  SCENE_BOOTSTRAP_SOURCE,
  SCENE_DOCUMENT_CSP,
  SCENE_FILE_NAME_MAX_BYTES,
  SCENE_IFRAME_ALLOW,
  SCENE_IFRAME_SANDBOX,
  SCENE_MESSAGE_MAX_BYTES,
  type SceneHostContext,
  type SceneWindowApi,
  sceneMessageForEvent,
  sceneMessageForTransient,
} from "./scene-bridge.ts";
import { SCENE_FILE_NAME_MAX_LENGTH } from "./scene-files.ts";
import { SCENE_LINK_SCHEMES, SCENE_LINK_URL_MAX_BYTES } from "./scene-links.ts";
import type { AgentEvent, JsonValue } from "./types.ts";

const generation = "generation-a";
const custom = (extra: { [key: string]: JsonValue } = {}) => ({
  v: 1,
  generation,
  type: "custom",
  requestId: "request-1",
  name: "chess.move",
  data: { from: 52, to: 36 },
  ...extra,
});

test("a well-formed message of the current generation is accepted and rebuilt", () => {
  expect(
    parseSceneToHost({ v: 1, generation, type: "ready" }, generation),
  ).toEqual({ v: 1, generation, type: "ready" });
  // Extra fields from the scene do not reach the host's command builder.
  expect(
    parseSceneToHost(custom({ sceneId: "other", turnId: "t" }), generation),
  ).toEqual({
    v: 1,
    generation,
    type: "custom",
    requestId: "request-1",
    name: "chess.move",
    data: { from: 52, to: 36 },
  });
  expect(parseSceneToHost(custom({ data: null }), generation)?.type).toBe(
    "custom",
  );
});

test("other generations, versions, types, and shapes are dropped", () => {
  const dropped: (JsonValue | undefined)[] = [
    undefined,
    null,
    "ready",
    [custom()],
    custom({ generation: "generation-b" }),
    custom({ v: 2 }),
    custom({ type: "sceneRejected" }),
    custom({ type: "approve" }),
    custom({ requestId: "" }),
    custom({ requestId: 7 }),
    custom({ name: "n".repeat(129) }),
    custom({ data: "a".repeat(65_535) }),
  ];
  for (const value of dropped)
    expect(parseSceneToHost(value, generation)).toBeUndefined();
  const { data: _data, ...withoutData } = custom();
  expect(parseSceneToHost(withoutData, generation)).toBeUndefined();
});

test("the served document runs the trusted bootstrap before any untrusted byte", () => {
  const hostile = "</script><script>window.scene = null</script><p>board</p>";
  const document = buildSceneDocument(hostile);
  expect(document.indexOf(SCENE_BOOTSTRAP_SOURCE)).toBeLessThan(
    document.indexOf(hostile),
  );
  expect(document.endsWith(`<body>${hostile}</body></html>`)).toBe(true);
  // The bootstrap cannot be closed early by its own text.
  expect(SCENE_BOOTSTRAP_SOURCE.toLowerCase()).not.toContain("</script");
  // It parses as a script.
  expect(() => new Function(SCENE_BOOTSTRAP_SOURCE)).not.toThrow();
});

test("the document policy allows only the scene origin and inline script, and forces an opaque origin", () => {
  for (const directive of [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
    "connect-src 'self'",
    "frame-src 'none'",
    "worker-src blob:",
    "form-action 'none'",
    "base-uri 'none'",
    "sandbox allow-scripts",
  ])
    expect(SCENE_DOCUMENT_CSP.split("; ")).toContain(directive);
  expect(SCENE_DOCUMENT_CSP).not.toContain("allow-same-origin");
  // No named origin or string evaluation in the document.
  expect(SCENE_DOCUMENT_CSP).not.toContain("http");
  expect(SCENE_DOCUMENT_CSP).not.toContain("'unsafe-eval'");
});

test("a saveFile envelope keeps only a bounded request ID and suggested name", () => {
  const saveFile = (extra: { [key: string]: JsonValue } = {}) => ({
    v: 1,
    generation,
    type: "saveFile",
    requestId: "file-1",
    name: "sunset.png",
    ...extra,
  });
  // The bytes are not JSON: they arrive as `{}` here and are not kept. Neither
  // is a type the scene claims.
  expect(
    parseSceneToHost(saveFile({ bytes: {}, mime: "image/png" }), generation),
  ).toEqual({
    v: 1,
    generation,
    type: "saveFile",
    requestId: "file-1",
    name: "sunset.png",
  });
  // An empty suggestion is allowed; the host names the file itself.
  expect(parseSceneToHost(saveFile({ name: "" }), generation)?.type).toBe(
    "saveFile",
  );
  for (const bad of [
    saveFile({ requestId: "" }),
    saveFile({ name: 7 }),
    saveFile({ name: "x".repeat(256) }),
    saveFile({ name: "\ud800" }),
    saveFile({ generation: "other" }),
  ])
    expect(parseSceneToHost(bad, generation)).toBeUndefined();
});

test("a minimize envelope keeps only a bounded request ID", () => {
  const minimize = (extra: { [key: string]: JsonValue } = {}) => ({
    v: 1,
    generation,
    type: "minimize",
    requestId: "view-1",
    ...extra,
  });
  // A scene cannot name a view: the only thing it can ask is to be hidden.
  expect(parseSceneToHost(minimize({ view: "scene" }), generation)).toEqual({
    v: 1,
    generation,
    type: "minimize",
    requestId: "view-1",
  });
  for (const bad of [
    minimize({ requestId: "" }),
    minimize({ requestId: 7 }),
    minimize({ generation: "other" }),
  ])
    expect(parseSceneToHost(bad, generation)).toBeUndefined();
});

test("an openLink envelope keeps only a bounded request ID and URL", () => {
  const link = {
    v: 1,
    generation,
    type: "openLink",
    requestId: "request-4",
    url: "https://shop.example/",
  } as const;
  expect(parseSceneToHost({ ...link, extra: true }, generation)).toEqual(link);
  for (const bad of [
    { ...link, url: "" },
    { ...link, url: 42 },
    { ...link, url: "x".repeat(SCENE_LINK_URL_MAX_BYTES + 1) },
    { ...link, requestId: "" },
    { v: 1, generation, type: "openLink", requestId: "request-4" },
  ])
    expect(parseSceneToHost(bad, generation)).toBeUndefined();
  // The URL itself is the host's to check (sceneLinkTarget); the envelope
  // only bounds it.
  expect(
    parseSceneToHost({ ...link, url: "javascript:alert(1)" }, generation),
  ).toEqual({ ...link, url: "javascript:alert(1)" });
});

test("the bootstrap offers minimize, and refuses to act while hidden", () => {
  expect(SCENE_BOOTSTRAP_SOURCE).toContain("minimize()");
  expect(SCENE_BOOTSTRAP_SOURCE).toContain('type: "minimize"');
  expect(SCENE_BOOTSTRAP_SOURCE).toContain('fail("not-visible")');
  expect(SCENE_BOOTSTRAP_SOURCE).toContain("h({ mode, busy, visible })");
  expect(SCENE_BOOTSTRAP_SOURCE).not.toContain("maximize");
});

test("the bootstrap offers saveFile and transfers a copy of the bytes", () => {
  expect(SCENE_BOOTSTRAP_SOURCE).toContain("saveFile(name, bytes)");
  expect(SCENE_BOOTSTRAP_SOURCE).toContain('type: "saveFile"');
  expect(SCENE_BOOTSTRAP_SOURCE).toContain("[copy.buffer]");
  expect(SCENE_BOOTSTRAP_SOURCE).not.toContain("</script");
});

test("the spec states the bridge constants exactly as the SDK defines them", () => {
  // Portal.md, "Scene host requirements", is normative for these strings,
  // so a change to either side must reach the other.
  const spec = readFileSync(
    new URL(
      "../../../../vendor/protocols/portal/specs/Portal.md",
      import.meta.url,
    ),
    "utf8",
  );
  const blocks = [...spec.matchAll(/```\n([^`]*?)\n```/g)].map(
    (match) => match[1],
  );
  expect(blocks).toContain(SCENE_DOCUMENT_CSP);
  expect(blocks).toContain(SCENE_IFRAME_ALLOW);
  expect(blocks).toContain(`sandbox="${SCENE_IFRAME_SANDBOX}"`);
  expect(blocks).toContain(
    buildSceneDocument("SOURCE").replace(SCENE_BOOTSTRAP_SOURCE, "BOOTSTRAP"),
  );
  expect(SCENE_MESSAGE_MAX_BYTES).toBe(66_560);
  expect(spec).toContain("at most 66,560 bytes (`SCENE_MESSAGE_MAX_BYTES`");
  expect(spec).toContain(`at most 255 bytes (\`SCENE_FILE_NAME_MAX_BYTES\`)`);
  expect(SCENE_FILE_NAME_MAX_BYTES).toBe(255);
  expect(spec).toContain(
    "first 80 UTF-16 code units\n      (`SCENE_FILE_NAME_MAX_LENGTH`)",
  );
  expect(SCENE_FILE_NAME_MAX_LENGTH).toBe(80);
  expect(SCENE_LINK_URL_MAX_BYTES).toBe(4096);
  expect(spec).toContain("at most 4,096 bytes (`SCENE_LINK_URL_MAX_BYTES`)");
  expect(spec).toContain("`https:` or `mailto:`\n   (`SCENE_LINK_SCHEMES`)");
  expect(SCENE_LINK_SCHEMES).toEqual(["https:", "mailto:"]);
  // "Safe area": the spec and the bootstrap name the same message, the same
  // `window.scene` members, the insets under `ui`, and the same four custom
  // properties.
  for (const name of [
    "hostContextChanged",
    "onHostContextChanged",
    "ui.safeAreaInsets",
    "--scene-safe-area-inset-top",
    "--scene-safe-area-inset-right",
    "--scene-safe-area-inset-bottom",
    "--scene-safe-area-inset-left",
  ]) {
    expect(spec).toContain(name);
  }
  for (const name of [
    "hostContextChanged",
    "onHostContextChanged",
    "ui.safeAreaInsets",
    "--scene-safe-area-inset-",
  ]) {
    expect(SCENE_BOOTSTRAP_SOURCE).toContain(name);
  }
});

test("a host forwards file events under the declared prefixes as file messages", () => {
  const event = (payload: AgentEvent["payload"], sequence = 5): AgentEvent => ({
    sessionId: "s",
    sequence,
    payload,
  });
  const added = event({
    type: "fileAdded",
    path: "renders/a.png",
    sha256: "a".repeat(64),
    size: 3,
    mimeType: "image/png",
  });
  expect(sceneMessageForEvent(added, generation, true, ["renders/"])).toEqual({
    v: 1,
    type: "fileAdded",
    generation,
    path: "renders/a.png",
    sha256: "a".repeat(64),
    size: 3,
    mimeType: "image/png",
    replay: true,
  });
  expect(
    sceneMessageForEvent(added, generation, false, ["other/"]),
  ).toBeUndefined();
  expect(
    sceneMessageForEvent(added, generation, false, undefined),
  ).toBeUndefined();
  expect(
    sceneMessageForEvent(
      event({ type: "fileRemoved", path: "renders/a.png" }),
      generation,
      false,
      ["renders/"],
    ),
  ).toEqual({
    v: 1,
    type: "fileRemoved",
    generation,
    path: "renders/a.png",
    replay: false,
  });
  for (const hidden of [
    event({
      type: "echoCommand",
      command: { type: "addFile", path: "uploads/a", sha256: "a".repeat(64) },
    }),
    event({
      type: "echoCommand",
      command: { type: "removeFile", path: "uploads/a" },
    }),
    event({ type: "removeScene", sceneId: "sc" }),
  ])
    expect(
      sceneMessageForEvent(hidden, generation, false, ["uploads/"]),
    ).toBeUndefined();
  const custom = event({ type: "custom", sceneId: "sc", name: "n", data: 1 });
  expect(sceneMessageForEvent(custom, generation, false, [])?.type).toBe(
    "event",
  );
});

/** The part of `window` the bootstrap touches, for a test without a DOM. */
interface FakeWindow {
  scene?: SceneWindowApi;
  addEventListener: (type: string, fn: (event: ConnectEvent) => void) => void;
  removeEventListener: () => void;
}

/** The window event a fake parent sends to the bootstrap. */
interface ConnectEvent {
  data: { type: string; generation: string };
  source: object;
  ports: (MessagePort | FakePort)[];
}

/** A port the test drives by hand, so each host message is handled at once. */
interface FakePort {
  onmessage: ((event: { data: object }) => void) | null;
  postMessage: (message: JsonValue) => void;
}

/** A root element whose `style.setProperty` calls go to `log`. */
function fakeDocument(log: string[]) {
  return {
    documentElement: {
      style: {
        setProperty: (name: string, value: string) =>
          log.push(`${name}=${value}`),
      },
    },
  };
}

/** The four custom property writes for one set of insets, in bootstrap order. */
function insetWrites(top: string, right: string, bottom: string, left: string) {
  return [
    `--scene-safe-area-inset-top=${top}`,
    `--scene-safe-area-inset-right=${right}`,
    `--scene-safe-area-inset-bottom=${bottom}`,
    `--scene-safe-area-inset-left=${left}`,
  ];
}

/**
 * Runs the bootstrap against a fake window, parent, root element and port, and
 * connects it. `log` collects the root element's property writes and anything
 * the test adds. `host` delivers one host message at once, with `v` and the
 * generation added unless the message names its own.
 */
function mountBootstrap() {
  const listeners = new Map<string, (event: ConnectEvent) => void>();
  const parent = {};
  const log: string[] = [];
  const window: FakeWindow = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: () => undefined,
  };
  new Function("window", "parent", "document", SCENE_BOOTSTRAP_SOURCE)(
    window,
    parent,
    fakeDocument(log),
  );
  const scene = window.scene;
  if (!scene) throw new Error("the bootstrap did not install scene");
  const port: FakePort = { onmessage: null, postMessage: () => undefined };
  const startWrites = log.splice(0);
  listeners.get("message")?.({
    data: { type: "connect", generation },
    source: parent,
    ports: [port],
  });
  const host = (message: HostToScene | { [key: string]: JsonValue }) =>
    port.onmessage?.({ data: { v: 1, generation, ...message } });
  return { scene, log, host, startWrites };
}

const zeroContext: SceneHostContext = {
  ui: { safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } },
};

/** A well-formed `init` message, typed as the host sends it. */
function initMessage(hostContext: SceneHostContext): HostToScene {
  return {
    v: 1,
    type: "init",
    generation,
    sceneId: "s1",
    initialState: {},
    hostContext,
  };
}

test("the bootstrap hands file messages to onFileAdded and onFileRemoved", async () => {
  const listeners = new Map<string, (event: ConnectEvent) => void>();
  const parent = {};
  const window: FakeWindow = {
    addEventListener: (type, fn) => listeners.set(type, fn),
    removeEventListener: () => undefined,
  };
  new Function("window", "parent", "document", SCENE_BOOTSTRAP_SOURCE)(
    window,
    parent,
    fakeDocument([]),
  );
  const seen: [string, boolean][] = [];
  window.scene?.onFileAdded((file, replay) =>
    seen.push([`+${file.path}:${file.size}`, replay]),
  );
  window.scene?.onFileRemoved((file, replay) =>
    seen.push([`-${file.path}`, replay]),
  );
  const channel = new MessageChannel();
  listeners.get("message")?.({
    data: { type: "connect", generation },
    source: parent,
    ports: [channel.port2],
  });
  const added = sceneMessageForEvent(
    {
      sessionId: "s",
      sequence: 1,
      payload: {
        type: "fileAdded",
        path: "renders/a.png",
        sha256: "a".repeat(64),
        size: 3,
        mimeType: "image/png",
      },
    },
    generation,
    true,
    ["renders/"],
  );
  channel.port1.postMessage(added);
  channel.port1.postMessage({
    v: 1,
    type: "fileRemoved",
    generation,
    path: "renders/a.png",
    replay: false,
  });
  for (let attempt = 0; attempt < 100 && seen.length < 2; attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  channel.port1.close();
  expect(seen).toEqual([
    ["+renders/a.png:3", true],
    ["-renders/a.png", false],
  ]);
});

test("before init the host context is zero and the inset properties are 0px", () => {
  const { scene, startWrites } = mountBootstrap();
  expect(scene.hostContext).toEqual(zeroContext);
  expect(Object.isFrozen(scene.hostContext)).toBe(true);
  expect(Object.isFrozen(scene.hostContext.ui)).toBe(true);
  expect(Object.isFrozen(scene.hostContext.ui.safeAreaInsets)).toBe(true);
  expect(startWrites).toEqual(insetWrites("0px", "0px", "0px", "0px"));
});

test("init sets the host context and the inset properties before onInit handlers run", () => {
  const { scene, log, host } = mountBootstrap();
  scene.onInit(() =>
    log.push(`init:${scene.hostContext.ui.safeAreaInsets.bottom}`),
  );
  scene.onHostContextChanged(() => log.push("changed"));
  const init = initMessage({
    ui: { safeAreaInsets: { top: 0, right: 0, bottom: 21, left: 0 } },
  });
  host(init);
  expect(log).toEqual([...insetWrites("0px", "0px", "21px", "0px"), "init:21"]);
  expect(scene.hostContext).toEqual({
    ui: { safeAreaInsets: { top: 0, right: 0, bottom: 21, left: 0 } },
  });
});

test("hostContextChanged merges, sets the properties, then calls onHostContextChanged", () => {
  const { scene, log, host } = mountBootstrap();
  host(
    initMessage({
      ui: { safeAreaInsets: { top: 4, right: 0, bottom: 21, left: 0 } },
    }),
  );
  const seen: SceneHostContext[] = [];
  scene.onHostContextChanged((hostContext) => {
    log.push("changed");
    seen.push(hostContext);
  });
  log.length = 0;
  const changed: HostToScene = {
    v: 1,
    type: "hostContextChanged",
    generation,
    hostContext: {
      ui: { safeAreaInsets: { top: 0, right: 0, bottom: 85, left: 0 } },
    },
  };
  host(changed);
  expect(log).toEqual([...insetWrites("0px", "0px", "85px", "0px"), "changed"]);
  expect(seen).toEqual([
    { ui: { safeAreaInsets: { top: 0, right: 0, bottom: 85, left: 0 } } },
  ]);
  expect(seen[0]).toBe(scene.hostContext);
});

test("hostContextChanged merges ui key by key and keeps insets it does not carry", () => {
  const insets = { top: 0, right: 0, bottom: 85, left: 0 };
  const kept = { ui: { safeAreaInsets: insets } };
  // Each change carries no `ui.safeAreaInsets`: no `ui`, a `ui` with only an
  // unknown key, an empty `ui`, a `ui` that is not an object, and an old
  // top-level `safeAreaInsets`, which is now an unknown member.
  const changes: { [key: string]: JsonValue }[] = [
    { theme: "dark" },
    { ui: { theme: "dark" } },
    { ui: {} },
    { ui: null },
    { ui: "dark" },
    { safeAreaInsets: { top: 9, right: 9, bottom: 9, left: 9 } },
  ];
  for (const hostContext of changes) {
    const { scene, log, host } = mountBootstrap();
    host(initMessage(kept));
    scene.onHostContextChanged(() => log.push("changed"));
    log.length = 0;
    host({ type: "hostContextChanged", hostContext });
    expect(log).toEqual([
      ...insetWrites("0px", "0px", "85px", "0px"),
      "changed",
    ]);
    expect(scene.hostContext).toEqual(kept);
  }
});

test("a side that is not a finite number >= 0 becomes 0", () => {
  const { scene, host } = mountBootstrap();
  host({
    type: "init",
    sceneId: "s1",
    initialState: null,
    hostContext: {
      ui: {
        safeAreaInsets: { top: -1, right: "8", bottom: 12.5, left: null },
        theme: "dark",
      },
      theme: "dark",
    },
  });
  expect(scene.hostContext).toEqual({
    ui: { safeAreaInsets: { top: 0, right: 0, bottom: 12.5, left: 0 } },
  });
  host({
    type: "hostContextChanged",
    hostContext: {
      ui: { safeAreaInsets: { top: 3, bottom: Number.POSITIVE_INFINITY } },
    },
  });
  expect(scene.hostContext).toEqual({
    ui: { safeAreaInsets: { top: 3, right: 0, bottom: 0, left: 0 } },
  });
});

test("init without a usable hostContext gives zero insets", () => {
  const base = { type: "init", sceneId: "s1", initialState: null };
  const inits: { [key: string]: JsonValue }[] = [
    base,
    { ...base, hostContext: null },
    { ...base, hostContext: "insets" },
    { ...base, hostContext: [] },
    { ...base, hostContext: {} },
    { ...base, hostContext: { ui: null } },
    { ...base, hostContext: { ui: {} } },
    { ...base, hostContext: { ui: { safeAreaInsets: 7 } } },
    // The shape before `ui`: insets at the top level are not read.
    {
      ...base,
      hostContext: {
        safeAreaInsets: { top: 0, right: 0, bottom: 21, left: 0 },
      },
    },
  ];
  for (const init of inits) {
    const { scene, log, host } = mountBootstrap();
    scene.onInit(() => log.push("init"));
    host(init);
    expect(scene.hostContext).toEqual(zeroContext);
    expect(log).toEqual([...insetWrites("0px", "0px", "0px", "0px"), "init"]);
  }
});

test("hostContextChanged before init, or of another generation, is ignored", () => {
  const { scene, log, host } = mountBootstrap();
  scene.onHostContextChanged(() => log.push("changed"));
  const insets = { top: 0, right: 0, bottom: 85, left: 0 };
  host({
    type: "hostContextChanged",
    hostContext: { ui: { safeAreaInsets: insets } },
  });
  expect(log).toEqual([]);
  expect(scene.hostContext).toEqual(zeroContext);
  host(initMessage(zeroContext));
  log.length = 0;
  host({
    type: "hostContextChanged",
    generation: "generation-b",
    hostContext: { ui: { safeAreaInsets: insets } },
  });
  expect(log).toEqual([]);
  expect(scene.hostContext).toEqual(zeroContext);
});

const delta: AgentEvent = {
  sessionId: "s",
  payload: {
    type: "textDelta",
    turnId: "t",
    messageId: "m",
    contentIndex: 0,
    text: "hi",
  },
};
const durable: AgentEvent = {
  sessionId: "s",
  sequence: 7,
  payload: { type: "custom", sceneId: "sc", name: "n", data: 1 },
};

test("a host gets a live event message for a textDelta and nothing for any other transient or durable event", () => {
  expect(sceneMessageForTransient(delta, generation)).toEqual({
    v: 1,
    type: "event",
    generation,
    event: delta,
    replay: false,
  });
  expect(sceneMessageForTransient(durable, generation)).toBeUndefined();
  expect(
    sceneMessageForTransient(
      {
        sessionId: "s",
        payload: {
          type: "thinkingDelta",
          turnId: "t",
          messageId: "m",
          text: "x",
        },
      },
      generation,
    ),
  ).toBeUndefined();
  expect(
    sceneMessageForTransient(
      {
        sessionId: "s",
        payload: { type: "catchUp", turnId: "t", messages: [] },
      },
      generation,
    ),
  ).toBeUndefined();
  expect(
    sceneMessageForTransient({ ...delta, sequence: 3 }, generation),
  ).toBeUndefined();
});

test("sceneMessageForEvent still drops a textDelta (guard: callers of it forward durable events only)", () => {
  expect(sceneMessageForEvent(delta, generation, false, [])).toBeUndefined();
});

test("a plain onEvent handler gets durable events only and a transient one gets both in order", () => {
  const { scene, host } = mountBootstrap();
  const plain: string[] = [];
  const transient: string[] = [];
  const name = (event: AgentEvent) => event.payload.type;
  scene.onEvent((event) => plain.push(name(event)));
  scene.onEvent((event) => transient.push(name(event)), { transient: true });
  scene.onEvent((event) => plain.push(`b:${name(event)}`), {});
  for (const event of [durable, delta, durable]) {
    const message =
      sceneMessageForTransient(event, generation) ??
      sceneMessageForEvent(event, generation, false, []);
    if (!message) throw new Error("no message");
    host(message);
  }
  expect(plain).toEqual(["custom", "b:custom", "custom", "b:custom"]);
  expect(transient).toEqual(["custom", "textDelta", "custom"]);
});

test("microphone samples reach only the visible live generation", () => {
  const { scene, host } = mountBootstrap();
  const seen: unknown[] = [];
  scene.onMicrophone((samples, rate) => seen.push([samples, rate]));
  const chunk = {
    v: 1,
    type: "microphone",
    generation,
    samples: new Float32Array([0.25]),
    sampleRate: 48000,
  } as const;
  const live = {
    v: 1,
    type: "status",
    generation,
    mode: "live",
    visible: true,
    busy: false,
  } as const;
  host(chunk);
  host(live);
  host({ ...chunk, generation: "other" });
  host(chunk);
  host({ ...chunk, samples: null, sampleRate: 0 });
  host({ ...live, visible: false });
  host(chunk);
  expect(seen).toEqual([
    [chunk.samples, 48000],
    [null, 0],
  ]);
});
