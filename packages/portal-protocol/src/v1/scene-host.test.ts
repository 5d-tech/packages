// The host side of the scene bridge: the handshake, the refusals, the limits,
// and which events an installation receives.

import { expect, test } from "bun:test";
import type { HostToScene } from "./scene-bridge.ts";
import {
  buildSceneSrcdoc,
  createSceneBridgeHost,
  currentSceneInstallation,
  SCENE_MESSAGE_RATE_LIMIT,
  type SceneBridgeHostOptions,
  sceneMessageForInstallation,
  sceneReplay,
  sceneSrcdocCsp,
} from "./scene-host.ts";
import {
  type AgentEvent,
  type EventPayload,
  type JsonValue,
  PortalError,
} from "./types.ts";

const generation = "g1";

/** A bridge host whose posts are collected. */
function host(overrides: Partial<SceneBridgeHostOptions> = {}) {
  const posted: HostToScene[] = [];
  const errors: string[] = [];
  let ready = 0;
  const bridge = createSceneBridgeHost({
    scene: { sceneId: "s1", initialState: { n: 1 } },
    generation,
    post: (message) => posted.push(message),
    replay: () => [],
    send: async () => ({ sequence: 7 }),
    onReady: () => ready++,
    onError: (message) => errors.push(message),
    readyTimeoutMs: 60_000,
    ...overrides,
  });
  const scene = (message: { [key: string]: JsonValue }) =>
    bridge.receive({ v: 1, generation, ...message });
  const handshake = () => {
    scene({ type: "ready" });
    scene({ type: "replayed" });
  };
  return {
    bridge,
    posted,
    errors,
    scene,
    handshake,
    readyCount: () => ready,
    types: () => posted.map((message) => message.type),
    last: () => posted.at(-1),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("ready gets status, init, the replay and replayEnd; replayed makes it live", () => {
  const event: HostToScene = {
    v: 1,
    type: "event",
    generation: "",
    event: {
      sessionId: "s",
      sequence: 3,
      payload: { type: "turnEnd", turnId: "t", stopReason: "endTurn" },
    },
    replay: true,
  };
  const h = host({ replay: () => [event] });
  h.scene({ type: "ready" });
  expect(h.types()).toEqual(["status", "init", "event", "replayEnd"]);
  expect(h.posted[0]).toEqual({
    v: 1,
    generation,
    type: "status",
    mode: "replay",
    busy: true,
    visible: true,
  });
  expect(h.posted[1]).toMatchObject({
    type: "init",
    sceneId: "s1",
    initialState: { n: 1 },
    hostContext: {
      ui: { safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } },
    },
  });
  // The bridge stamps its own generation on replayed messages.
  expect(h.posted[2]?.generation).toBe(generation);
  expect(h.bridge.live).toBe(false);
  h.scene({ type: "replayed" });
  expect(h.bridge.live).toBe(true);
  expect(h.readyCount()).toBe(1);
  // A second ready or replayed changes nothing.
  h.scene({ type: "ready" });
  h.scene({ type: "replayed" });
  expect(h.readyCount()).toBe(1);
  expect(h.posted).toHaveLength(4);
});

test("messages of another generation or shape are ignored", () => {
  const h = host();
  h.bridge.receive({ v: 1, generation: "other", type: "ready" });
  h.bridge.receive({ v: 2, generation, type: "ready" });
  h.bridge.receive("ready");
  expect(h.posted).toHaveLength(0);
  expect(h.errors).toHaveLength(0);
});

test("a live custom message is sent and answered with its sequence", async () => {
  const sent: [string, JsonValue][] = [];
  const h = host({
    send: async (name, data) => {
      sent.push([name, data]);
      return { sequence: 42 };
    },
  });
  h.scene({ type: "custom", requestId: "r0", name: "early", data: null });
  expect(sent).toHaveLength(0);
  h.handshake();
  h.scene({ type: "custom", requestId: "r1", name: "move", data: { to: 3 } });
  await settle();
  expect(sent).toEqual([["move", { to: 3 }]]);
  expect(h.last()).toEqual({
    v: 1,
    generation,
    type: "commandResult",
    requestId: "r1",
    status: "accepted",
    sequence: 42,
  });
});

test("duplicate, concurrent and refused sends are rejected with a code", async () => {
  let release: () => void = () => {};
  let allow = true;
  const h = host({
    canSend: () => allow,
    send: () =>
      new Promise((resolve) => {
        release = () => resolve({ sequence: 1 });
      }),
  });
  h.handshake();
  h.scene({ type: "custom", requestId: "r1", name: "a", data: 1 });
  h.scene({ type: "custom", requestId: "r2", name: "b", data: 2 });
  expect(h.last()).toMatchObject({
    requestId: "r2",
    status: "rejected",
    code: "not-ready-or-busy",
  });
  release();
  await settle();
  h.scene({ type: "custom", requestId: "r1", name: "a", data: 1 });
  expect(h.last()).toMatchObject({
    requestId: "r1",
    status: "rejected",
    code: "duplicate-request",
  });
  allow = false;
  h.scene({ type: "custom", requestId: "r3", name: "c", data: 3 });
  expect(h.last()).toMatchObject({
    requestId: "r3",
    status: "rejected",
    code: "not-ready-or-busy",
  });
});

test("a send's error code reaches the scene; delivery-indeterminate is indeterminate", async () => {
  const errors = [
    new PortalError(409, "scene-not-active", "gone"),
    new Error("delivery-indeterminate"),
  ];
  const h = host({
    send: async () => {
      throw errors.shift();
    },
  });
  h.handshake();
  h.scene({ type: "custom", requestId: "r1", name: "a", data: 1 });
  await settle();
  expect(h.last()).toMatchObject({
    status: "rejected",
    code: "scene-not-active",
  });
  h.scene({ type: "custom", requestId: "r2", name: "a", data: 1 });
  await settle();
  expect(h.last()).toMatchObject({
    status: "indeterminate",
    code: "delivery-indeterminate",
  });
});

test("saveFile, openLink and minimize are refused unless the host offers them", async () => {
  const h = host();
  h.handshake();
  h.scene({ type: "saveFile", requestId: "f1", name: "a.png" });
  await settle();
  expect(h.last()).toMatchObject({
    type: "fileResult",
    status: "refused",
    code: "unsupported-host",
  });
  h.scene({ type: "openLink", requestId: "l1", url: "https://example.com/" });
  await settle();
  expect(h.last()).toMatchObject({
    type: "linkResult",
    status: "refused",
    code: "unsupported-host",
  });
  h.scene({ type: "minimize", requestId: "m1" });
  expect(h.last()).toMatchObject({
    type: "viewResult",
    status: "refused",
    code: "not-visible",
  });

  let minimized = 0;
  const offered = host({ minimize: () => ++minimized > 0 });
  offered.scene({ type: "minimize", requestId: "m0" });
  expect(offered.last()).toMatchObject({ status: "refused", code: "not-live" });
  offered.handshake();
  offered.scene({ type: "minimize", requestId: "m1" });
  expect(offered.last()).toMatchObject({
    type: "viewResult",
    status: "hidden",
  });
  expect(minimized).toBe(1);
});

test("too many messages, an oversized one, or no handshake stops the scene", async () => {
  const flood = host();
  for (let i = 0; i <= SCENE_MESSAGE_RATE_LIMIT; i++)
    flood.scene({ type: "noise" });
  expect(flood.errors).toEqual(["Scene exceeded the message rate limit."]);
  flood.scene({ type: "ready" });
  expect(flood.posted).toHaveLength(0);

  const big = host();
  big.scene({
    type: "custom",
    requestId: "r",
    name: "a",
    data: "x".repeat(70_000),
  });
  expect(big.errors).toEqual(["Scene message exceeded the size limit."]);

  const slow = host({ readyTimeoutMs: 5 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(slow.errors).toEqual(["Scene did not become ready."]);
  const quick = host({ readyTimeoutMs: 5 });
  quick.handshake();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(quick.errors).toEqual([]);
});

test("live messages wait for ready, status for live; navigation stops the scene", () => {
  const h = host();
  const message: HostToScene = {
    v: 1,
    type: "fileRemoved",
    generation: "",
    path: "a/b.txt",
    replay: false,
  };
  h.bridge.event(message);
  h.bridge.status("live", false);
  expect(h.posted).toHaveLength(0);
  h.scene({ type: "ready" });
  h.bridge.event(message);
  expect(h.last()).toEqual({ ...message, generation });
  h.bridge.status("live", false);
  expect(h.last()?.type).toBe("fileRemoved");
  h.scene({ type: "replayed" });
  h.bridge.status("live", true, false);
  expect(h.last()).toEqual({
    v: 1,
    generation,
    type: "status",
    mode: "live",
    busy: true,
    visible: false,
  });
  h.bridge.navigated();
  expect(h.errors).toHaveLength(1);
  h.bridge.status("live", false);
  expect(h.last()?.type).toBe("status");
  expect(h.posted.filter((m) => m.type === "status")).toHaveLength(2);
});

const at = (
  sequence: number | undefined,
  payload: EventPayload,
): AgentEvent => ({ sessionId: "s", sequence, payload });

test("the current installation is the latest setScene not removed", () => {
  const one = at(1, { type: "setScene", sceneId: "a", html: "<p>" });
  const two = at(3, { type: "setScene", sceneId: "b", html: "<p>" });
  expect(currentSceneInstallation([])).toBeUndefined();
  expect(currentSceneInstallation([one])?.scene.sceneId).toBe("a");
  expect(currentSceneInstallation([one, two])).toMatchObject({
    sequence: 3,
    scene: { sceneId: "b" },
  });
  // Removing an older scene does not clear the newer one.
  expect(
    currentSceneInstallation([
      one,
      two,
      at(4, { type: "removeScene", sceneId: "a" }),
    ])?.scene.sceneId,
  ).toBe("b");
  expect(
    currentSceneInstallation([
      one,
      at(2, { type: "removeScene", sceneId: "a" }),
    ]),
  ).toBeUndefined();
  // A transient event never installs.
  expect(
    currentSceneInstallation([
      at(undefined, { type: "setScene", sceneId: "c", html: "" }),
    ]),
  ).toBeUndefined();
});

test("an installation replays later durable events, without other scenes' output", () => {
  const install = at(2, {
    type: "setScene",
    sceneId: "a",
    html: "",
    fileAccess: ["out/"],
  });
  const log = [
    at(1, { type: "turnEnd", turnId: "t0", stopReason: "endTurn" }),
    install,
    at(3, { type: "custom", sceneId: "a", name: "mine", data: 1 }),
    at(4, { type: "custom", sceneId: "b", name: "theirs", data: 2 }),
    at(undefined, {
      type: "turnEnd",
      turnId: "transient",
      stopReason: "endTurn",
    }),
    at(5, {
      type: "fileAdded",
      path: "out/x.txt",
      sha256: "0".repeat(64),
      size: 1,
      mimeType: "text/plain",
    }),
    at(6, {
      type: "fileAdded",
      path: "private/y.txt",
      sha256: "0".repeat(64),
      size: 1,
      mimeType: "text/plain",
    }),
    at(7, { type: "setSceneView", sceneId: "a", view: "chat" }),
  ];
  const installation = currentSceneInstallation(log);
  if (!installation) throw new Error("no installation");
  const replay = sceneReplay(installation, log);
  expect(
    replay.map((m) =>
      m.type === "event"
        ? `event:${m.event.sequence}`
        : `${m.type}:${"path" in m ? m.path : ""}`,
    ),
  ).toEqual(["event:3", "fileAdded:out/x.txt"]);
  expect(replay.every((m) => m.type !== "event" || m.replay)).toBe(true);
  expect(
    sceneMessageForInstallation(
      installation,
      at(8, { type: "turnEnd", turnId: "t", stopReason: "endTurn" }),
      false,
    ),
  ).toMatchObject({ type: "event", replay: false });
});

test("a srcdoc document puts its policy before the bootstrap and allows no 'self'", () => {
  const doc = buildSceneSrcdoc("<p>hi</p>");
  expect(doc.indexOf("Content-Security-Policy")).toBeLessThan(
    doc.indexOf("<script>"),
  );
  expect(doc.endsWith("<body><p>hi</p></body></html>")).toBe(true);
  expect(sceneSrcdocCsp()).not.toContain("'self'");
  expect(sceneSrcdocCsp()).toContain("connect-src 'none'");
  const declared = sceneSrcdocCsp({
    connectDomains: ["https://api.example.com"],
    resourceDomains: ["https://cdn.example.com"],
  });
  for (const policy of [sceneSrcdocCsp(), declared])
    expect(policy.split("; ")).toContain("worker-src blob:");
  expect(declared).toContain("connect-src https://api.example.com");
  expect(declared).toContain("img-src data: blob: https://cdn.example.com");
});
