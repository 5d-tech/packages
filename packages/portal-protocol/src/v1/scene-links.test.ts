// Checks how a scene opens links: the host's URL check (`sceneLinkTarget`),
// the host page request check (`sceneHostPath`: a path accepted, every
// other shape refused), and the bootstrap's link handling, run against a small stand-in for the
// browser window so the order of capture, scene handlers, and bubble is
// explicit.

import { expect, test } from "bun:test";
import { SCENE_BOOTSTRAP_SOURCE } from "./scene-bridge.ts";
import {
  SCENE_LINK_URL_MAX_BYTES,
  sceneHostPath,
  sceneLinkTarget,
} from "./scene-links.ts";

const APP = "https://app.example";
const SCENES = "https://scenes.example";

test("https and mailto links pass the host check and come back parsed", () => {
  const link = sceneLinkTarget("https://shop.example/cart?item=1", [APP]);
  expect(link.ok && link.url.href).toBe("https://shop.example/cart?item=1");
  const mail = sceneLinkTarget("mailto:help@shop.example", [APP]);
  expect(mail.ok && mail.url.protocol).toBe("mailto:");
});

test("a host page request comes back as its normalized path on the app origin", () => {
  expect(sceneHostPath("/@handle/agent", APP)).toBe("/@handle/agent");
  expect(sceneHostPath("/random", APP)).toBe("/random");
  expect(sceneHostPath("/a/../random", APP)).toBe("/random");
  expect(sceneHostPath("/@h/a b", APP)).toBe("/@h/a%20b");
});

test("a host page request that is not a plain path on the app origin is refused", () => {
  for (const raw of [
    "",
    "random",
    "//evil.example/random",
    "/\\evil.example/random",
    `${APP}/random`,
    "https://evil.example/random",
    "/random?ref=scene",
    "/random#top",
    "/random?",
    "/random#",
    // Regression: dot segments normalized to `//evil.example/random`, a
    // protocol-relative path that a router opens on another host.
    "/..//evil.example/random",
    "/a/..//evil.example/random",
    "/.//evil.example/random",
    "/%2e%2e//evil.example/random",
    "/x/../\\evil.example/random",
    // Regression: an authority form on the app's own host passed as `/random`,
    // and the URL parser drops tabs and newlines before it reads the host.
    "//app.example/random",
    "/\\app.example/random",
    "/\t/app.example/random",
    "/ran\tdom",
    "/random\n",
    `/${"a".repeat(SCENE_LINK_URL_MAX_BYTES)}`,
  ])
    expect(sceneHostPath(raw, APP)).toBeUndefined();
});

test("other schemes, credentials, host origins, and long URLs are refused", () => {
  for (const raw of [
    "http://shop.example/",
    "javascript:alert(1)",
    "data:text/html,hi",
    "blob:https://scenes.example/id",
    "file:///etc/passwd",
    "tel:+15550100",
    "/relative/path",
    "not a url",
    "https://app.example@evil.example/",
    "https://user:pass@shop.example/",
    `${APP}/settings`,
    `${SCENES}/s/token/index.html`,
    `https://shop.example/?q=${"a".repeat(SCENE_LINK_URL_MAX_BYTES)}`,
  ])
    expect(sceneLinkTarget(raw, [APP, SCENES])).toEqual({
      ok: false,
      code: "invalid-url",
    });
});

test("a look-alike host name reaches the host in its ASCII form", () => {
  // Cyrillic "а" and "р" in place of Latin letters.
  const link = sceneLinkTarget("https://аррle.example/", []);
  expect(link.ok && link.url.hostname.startsWith("xn--")).toBe(true);
});

/** A message the stand-in host posts to the scene's port. */
interface HostMessage {
  type: string;
  mode?: string;
  busy?: boolean;
  visible?: boolean;
  requestId?: string;
  status?: string;
}

/** A message the scene posted to the stand-in port. */
interface Posted {
  type: string;
  url?: string;
  requestId?: string;
}

/** The stand-in for the port the host transfers on `connect`. */
interface FakePort {
  postMessage(message: Posted): void;
  onmessage:
    | ((event: { data: HostMessage & { v: 1; generation: string } }) => void)
    | null;
}

/** The anchor the bootstrap finds with `closest`. */
interface FakeAnchor {
  getAttribute(name: string): string;
}

/** Any event the stand-in window delivers: the `connect` message, or a click.
 * The bootstrap is untyped, so one shape with optional parts covers both. */
interface FakeEvent {
  type?: string;
  button?: number;
  target?: { closest(selector: string): FakeAnchor | null };
  defaultPrevented?: boolean;
  source?: object;
  data?: { type: string; generation: string };
  ports?: FakePort[];
}

/** A click as the tests build it: every part the bootstrap reads is present. */
interface ClickEvent extends FakeEvent {
  type: string;
  button: number;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

/** A listener the bootstrap registers on the stand-in window. */
type Listener = (event: FakeEvent) => void;

/** The `scene` API the bootstrap defines. */
interface SceneApi {
  openLink(url: string): Promise<void>;
}

/** The parts of `window` the bootstrap reads and writes. */
interface SceneWindow {
  addEventListener(
    type: string,
    listener: Listener,
    useCapture?: boolean,
  ): void;
  removeEventListener(): void;
  scene?: SceneApi;
  open?: (url: string) => null;
}

/** What one scene document sees: the API, the port messages it posted, and
 * helpers to drive clicks and host answers. */
interface Mounted {
  posted: Posted[];
  scene: SceneApi;
  open(url: string): null;
  click(
    href: string,
    options?: {
      type?: string;
      button?: number;
      handler?: (event: ClickEvent) => void;
    },
  ): Promise<ClickEvent>;
  answer(message: HostMessage): void;
}

/**
 * Runs the bootstrap against a stand-in window on the scene origin, connects
 * it, and makes it live unless `live` is false. A click runs the window's
 * capture listeners, then the scene's own handler (which may prevent or stop
 * the event), then the window's bubble listeners unless propagation stopped,
 * and then lets pending microtasks run.
 */
function mount(live = true): Mounted {
  const capture = new Map<string, Listener[]>();
  const bubble = new Map<string, Listener[]>();
  const posted: Posted[] = [];
  const port: FakePort = {
    postMessage: (message) => posted.push(message),
    onmessage: null,
  };
  const parent = {};
  const window: SceneWindow = {
    addEventListener(type, listener, useCapture) {
      const into = useCapture ? capture : bubble;
      into.set(type, [...(into.get(type) ?? []), listener]);
    },
    removeEventListener() {},
  };
  const location = {
    origin: SCENES,
    pathname: "/s/token/index.html",
    search: "",
  };
  const document = { baseURI: `${SCENES}/s/token/index.html` };
  new Function(
    "window",
    "parent",
    "document",
    "location",
    SCENE_BOOTSTRAP_SOURCE,
  )(window, parent, document, location);
  for (const listener of bubble.get("message") ?? [])
    listener({
      source: parent,
      data: { type: "connect", generation: "g" },
      ports: [port],
    });
  const answer = (message: HostMessage) =>
    port.onmessage?.({ data: { v: 1, generation: "g", ...message } });
  if (live)
    answer({ type: "status", mode: "live", busy: false, visible: true });
  posted.length = 0;
  const { scene, open } = window;
  if (!scene || !open) throw new Error("the bootstrap did not install scene");
  return {
    posted,
    scene,
    open,
    answer,
    async click(href, options = {}) {
      let stopped = false;
      const event: ClickEvent = {
        type: options.type ?? "click",
        button: options.button ?? 0,
        target: {
          closest: (selector) =>
            selector.includes("a[href]") ? { getAttribute: () => href } : null,
        },
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
        stopImmediatePropagation() {
          stopped = true;
        },
      };
      for (const listener of capture.get(event.type) ?? []) listener(event);
      options.handler?.(event);
      await Promise.resolve();
      if (!stopped)
        for (const listener of bubble.get(event.type) ?? []) listener(event);
      await Promise.resolve();
      return event;
    },
  };
}

test("a click on a link to another origin becomes openLink and does not navigate", async () => {
  const page = mount();
  const event = await page.click("https://shop.example/cart");
  expect(event.defaultPrevented).toBe(true);
  expect(page.posted).toEqual([
    expect.objectContaining({
      type: "openLink",
      url: "https://shop.example/cart",
    }),
  ]);
});

test("a scene that handles the click itself keeps it", async () => {
  const page = mount();
  await page.click("https://shop.example/", {
    handler: (event) => event.preventDefault(),
  });
  expect(page.posted).toEqual([]);
});

test("a scene that stops propagation without preventing still gets openLink", async () => {
  const page = mount();
  const event = await page.click("https://shop.example/", {
    handler: (event) => event.stopPropagation(),
  });
  expect(event.defaultPrevented).toBe(true);
  expect(page.posted.map((message) => message.type)).toEqual(["openLink"]);
});

test("a link to the scene origin is stopped and not opened", async () => {
  const page = mount();
  const event = await page.click("other.html");
  expect(event.defaultPrevented).toBe(true);
  expect(page.posted).toEqual([]);
});

test("fragment and javascript links are left to the document", async () => {
  const page = mount();
  for (const href of ["#section-2", "javascript:void(0)"]) {
    const event = await page.click(href);
    expect(event.defaultPrevented).toBe(false);
  }
  expect(page.posted).toEqual([]);
});

test("a middle click opens the link; other auxiliary buttons do not", async () => {
  const page = mount();
  await page.click("https://shop.example/a", { type: "auxclick", button: 1 });
  await page.click("https://shop.example/b", { type: "auxclick", button: 2 });
  expect(page.posted.map((message) => message.url)).toEqual([
    "https://shop.example/a",
  ]);
});

test("window.open asks the host and returns null", () => {
  const page = mount();
  expect(page.open("https://shop.example/")).toBeNull();
  expect(page.posted.map((message) => message.type)).toEqual(["openLink"]);
});

test("openLink resolves when opened and rejects with the host's answer", async () => {
  const page = mount();
  const opened = page.scene.openLink("https://shop.example/");
  page.answer({
    type: "linkResult",
    requestId: page.posted[0]?.requestId,
    status: "opened",
  });
  await expect(opened).resolves.toBeUndefined();
  const declined = page.scene.openLink("https://shop.example/");
  page.answer({
    type: "linkResult",
    requestId: page.posted[1]?.requestId,
    status: "declined",
  });
  await expect(declined).rejects.toThrow("declined");
});

test("a scene that is not live cannot open a link, and its clicks go nowhere", async () => {
  const page = mount(false);
  // A request the bootstrap wrongly posts would wait forever for an answer,
  // so the outcome races a short timer instead of awaiting the promise alone.
  const outcome = await Promise.race([
    page.scene.openLink("https://shop.example/").then(
      () => "opened",
      (error: Error) => error.message,
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(outcome).toBe("not-live");
  const event = await page.click("https://shop.example/");
  expect(event.defaultPrevented).toBe(true);
  expect(page.posted).toEqual([]);
});
