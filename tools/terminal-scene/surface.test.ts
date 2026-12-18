// Both the terminal and desktop fallback must show a usable command on the first line.
import { expect, spyOn, test } from "bun:test";
import { chromium } from "playwright-core";
import { openSurface, openWindowSurface } from "./surface.ts";

test("missing scene browsers explain how to install Chromium or fix an override", async () => {
  const chromiumPath = process.env.SCENE_CHROMIUM;
  const electronPath = process.env.SCENE_ELECTRON;
  const launch = spyOn(chromium, "launch").mockRejectedValue(
    new Error(
      "browserType.launch: Executable doesn't exist at /missing/chrome",
    ),
  );
  const terminal = () => openSurface({ width: 800, height: 600 }, "png");
  try {
    delete process.env.SCENE_CHROMIUM;
    process.env.SCENE_ELECTRON = "/missing/aex-test-electron";
    await expect(terminal()).rejects.toThrow(/^Run `aex scenes install`/);
    await expect(openWindowSurface("Test")).rejects.toThrow(
      /aex scenes install/,
    );
    process.env.SCENE_CHROMIUM = "/missing/chrome";
    await expect(terminal()).rejects.toThrow(/SCENE_CHROMIUM/);
    launch.mockRejectedValue(new Error("Browser crashed"));
    await expect(terminal()).rejects.toThrow("Browser crashed");
  } finally {
    launch.mockRestore();
    if (chromiumPath === undefined) delete process.env.SCENE_CHROMIUM;
    else process.env.SCENE_CHROMIUM = chromiumPath;
    if (electronPath === undefined) delete process.env.SCENE_ELECTRON;
    else process.env.SCENE_ELECTRON = electronPath;
  }
});
