// Enforce asset bounds on the bytes received from Portal before handing them to Chromium.
import { expect, test } from "bun:test";
import { readAssetBody } from "./assets.ts";

test("asset limit accepts the exact byte count and cancels an oversized chunked response", async () => {
  expect((await readAssetBody(new Response("file"), 4))?.toString()).toBe(
    "file",
  );
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(3));
    },
    cancel() {
      cancelled = true;
    },
  });
  expect(await readAssetBody(new Response(body), 5)).toBeUndefined();
  expect(cancelled).toBe(true);
});

test("compressed Content-Length is independent of the decoded byte limit", async () => {
  const response = new Response("ok", {
    headers: { "content-encoding": "gzip", "content-length": "22" },
  });
  expect((await readAssetBody(response, 2))?.toString()).toBe("ok");
});
