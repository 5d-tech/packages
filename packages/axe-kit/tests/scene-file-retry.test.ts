// The kit tries again the session files that fail to load in a scene
// (src/scene/file-retry.ts), in a simulated browser (happy-dom), with its
// own timer.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  FILE_RETRY_MS,
  FILE_STATE_ATTRIBUTE,
  retrySessionFiles,
} from "../src/scene/file-retry.ts";

beforeAll(() => {
  GlobalRegistrator.register({ url: "https://scenes.example/s/token/" });
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});

/** A scene document with one image, a timer the test runs by hand, and a
 * host that can announce a file. */
function scene(src: string) {
  document.body.innerHTML = `<img id="photo" alt="A photo" src="${src}">`;
  const timers: { fn: () => void; ms: number }[] = [];
  let announce: (file: { path: string }) => void = () => {};
  const stop = retrySessionFiles(
    document,
    { onFileAdded: (fn) => (announce = fn) },
    (fn, ms) => timers.push({ fn, ms }),
  );
  const img = document.getElementById("photo");
  if (!(img instanceof HTMLImageElement)) throw new Error("no image");
  /** How many times the image asked for its file again. */
  let loads = 0;
  new MutationObserver((changes) => {
    loads += changes.filter((change) => change.attributeName === "src").length;
  }).observe(img, { attributes: true });
  const fail = () => img.dispatchEvent(new Event("error"));
  return {
    img,
    timers,
    fail,
    announce: (path: string) => announce({ path }),
    loads: () => loads,
    stop,
  };
}

test("a session file that fails is tried again, then marked failed", async () => {
  const s = scene("files/images/a.jpg");
  for (const ms of FILE_RETRY_MS) {
    s.fail();
    expect(s.img.getAttribute(FILE_STATE_ATTRIBUTE)).toBe("retrying");
    expect(s.timers.at(-1)?.ms).toBe(ms);
    s.timers.at(-1)?.fn();
  }
  // Each try sets src again.
  await Promise.resolve();
  expect(s.loads()).toBeGreaterThanOrEqual(FILE_RETRY_MS.length);
  s.fail();
  expect(s.img.getAttribute(FILE_STATE_ATTRIBUTE)).toBe("failed");
  expect(s.timers).toHaveLength(FILE_RETRY_MS.length);
  s.stop();
});

test("a file that loads on a later try clears the mark", () => {
  const s = scene("files/images/b.jpg");
  s.fail();
  s.img.dispatchEvent(new Event("load"));
  expect(s.img.hasAttribute(FILE_STATE_ATTRIBUTE)).toBe(false);
  s.stop();
});

test("a file the host announces after the last try is tried at once", () => {
  const s = scene("files/images/c%20d.jpg");
  for (let i = 0; i <= FILE_RETRY_MS.length; i += 1) s.fail();
  expect(s.img.getAttribute(FILE_STATE_ATTRIBUTE)).toBe("failed");
  s.announce("images/other.jpg");
  expect(s.img.getAttribute(FILE_STATE_ATTRIBUTE)).toBe("failed");
  // The path is the decoded one, as fileAdded names it.
  s.announce("images/c d.jpg");
  expect(s.img.getAttribute(FILE_STATE_ATTRIBUTE)).toBe("retrying");
  expect(s.img.getAttribute("src")).toBe("files/images/c%20d.jpg");
  s.stop();
});

test("an image that is not a session file is left alone", () => {
  const s = scene("https://elsewhere.example/a.jpg");
  s.fail();
  expect(s.img.hasAttribute(FILE_STATE_ATTRIBUTE)).toBe(false);
  expect(s.timers).toHaveLength(0);
  s.stop();
});

test("an image the scene pointed elsewhere is not loaded again", () => {
  const s = scene("files/images/e.jpg");
  s.fail();
  s.img.setAttribute("src", "files/images/f.jpg");
  const before = s.loads();
  s.timers.at(-1)?.fn();
  expect(s.loads()).toBe(before);
  s.stop();
});
