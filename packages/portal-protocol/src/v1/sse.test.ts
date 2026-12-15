// Tests for the SSE parser's cost and size bounds. A peer controls how a
// stream is cut into chunks and how long its lines are, so the parser must
// do linear work per byte and refuse a line or frame that never ends.

import { expect, test } from "bun:test";
import { parseSseStream } from "./sse.ts";

const encoder = new TextEncoder();

/** A body that sends `head`, `count` copies of `chunk`, then `tail`,
 * pulled one chunk at a time. Records whether the parser cancelled it. */
function chunkedBody(
  head: string,
  chunk: Uint8Array,
  count: number,
  tail: string,
) {
  let sent = -1;
  let wasCancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent < count) {
        controller.enqueue(sent === -1 ? encoder.encode(head) : chunk);
        sent += 1;
        return;
      }
      controller.enqueue(encoder.encode(tail));
      controller.close();
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return { body, cancelled: () => wasCancelled };
}

/** Collects every frame the parser yields. */
async function frames(body: ReadableStream<Uint8Array>): Promise<string[]> {
  const out: string[] = [];
  for await (const frame of parseSseStream(body)) out.push(frame.data);
  return out;
}

test("a long line sent in tiny chunks parses in linear time", async () => {
  // 4 MiB of one `data:` line in 64-byte chunks: 65,536 chunks. Rescanning
  // the unfinished line per chunk is about 65,536 * 2 MiB of scanning and
  // copying; one scan per chunk is 4 MiB.
  const piece = encoder.encode("x".repeat(64));
  const count = (4 * 1024 * 1024) / 64;
  const { body } = chunkedBody("data: ", piece, count, "\n\n");
  const startedAt = performance.now();
  const out = await frames(body);
  const elapsed = performance.now() - startedAt;
  expect(out).toHaveLength(1);
  expect(out[0]).toHaveLength(count * 64);
  expect(elapsed).toBeLessThan(1000);
}, 20000);

test("CRLF split across chunks and an unterminated last frame still parse", async () => {
  const parts = ["data: a\r", "\n\r\n", "id: 7\ndata: b", "\r\n", "data: c"];
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const part = parts[index];
      index += 1;
      if (part === undefined) controller.close();
      else controller.enqueue(encoder.encode(part));
    },
  });
  expect(await frames(body)).toEqual(["a", "b\nc"]);
});

test("a line that never ends past the size limit throws and cancels the body", async () => {
  // 129 chunks of 1 MiB with no newline: over the 128 MiB bound.
  const { body, cancelled } = chunkedBody(
    "data: ",
    encoder.encode("x".repeat(1024 * 1024)),
    129,
    "\n\n",
  );
  await expect(frames(body)).rejects.toThrow("frame size limit");
  expect(cancelled()).toBe(true);
}, 20000);

test("a frame of many data lines past the size limit throws", async () => {
  // 129 lines of 1 MiB each, with no blank line to end the frame.
  const line = encoder.encode(`data: ${"x".repeat(1024 * 1024)}\n`);
  const { body, cancelled } = chunkedBody("", line, 129, "\n");
  await expect(frames(body)).rejects.toThrow("frame size limit");
  expect(cancelled()).toBe(true);
}, 20000);
