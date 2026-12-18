// Offscreen Chromium targets the iframe element on a page-level mouse press.
// Send the event to the approved scene's own CDP target using its local coordinates.
import type { CDPSession, Frame, Page } from "playwright-core";
import { HOST, SCENES } from "./origins.ts";

/** Returns true when the scene handled this report. Host controls use the normal page mouse. */
export function scenePointer(page: Page) {
  let current: Frame | undefined;
  let session: CDPSession | undefined;
  let dragging = false;
  return async (button: number, pressed: boolean, x: number, y: number) => {
    if (page.url() !== `${HOST}/`) return false;
    const frame = page
      .mainFrame()
      .childFrames()
      .find((f) => f.url().startsWith(`${SCENES}/`));
    if (frame !== current) {
      await session?.detach().catch(() => {});
      current = frame;
      session = undefined;
      dragging = false;
    }
    if (!frame) return false;
    const wheel = button === 64 || button === 65;
    const move = !!(button & 32);
    if (!wheel && ((button & 3) !== 0 || ((move || !pressed) && !dragging)))
      return false;
    const point = await page.evaluate(
      ({ x, y, dragging }) => {
        const element = document.querySelector("#viewport iframe");
        if (!element || document.querySelector(":modal")) return;
        if (!dragging && document.elementFromPoint(x, y) !== element) return;
        const rect = element.getBoundingClientRect();
        return { x: x - rect.left, y: y - rect.top };
      },
      { x, y, dragging },
    );
    if (!point) return false;
    try {
      session ??= await page.context().newCDPSession(frame);
      if (wheel) {
        if (pressed)
          await session.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            ...point,
            deltaX: 0,
            deltaY: button === 64 ? -90 : 90,
          });
      } else {
        dragging = pressed;
        await session.send("Input.dispatchMouseEvent", {
          type: move
            ? "mouseMoved"
            : pressed
              ? "mousePressed"
              : "mouseReleased",
          ...point,
          button: "left",
          buttons: pressed ? 1 : 0,
          clickCount: move ? 0 : 1,
        });
      }
    } catch (error) {
      if (!frame.isDetached()) throw error;
    }
    return true;
  };
}
