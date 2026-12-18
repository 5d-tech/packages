// The broker's own reply when a chat or SystemOne upstream answers with an
// error (ModelBroker.md, "Errors"). An upstream error body and its headers can
// name the person's upstream account, its routing and its infrastructure, so
// none of it reaches the agent: only a class of failure as a status, a fixed
// message, and, for a rate limit, a delay in whole seconds.
//
// One class needs the upstream body: a request longer than the model's
// context window. Agent harnesses compact their context when they see it, so
// a bounded part of a refusal's body is read, only to find the known overflow
// phrases, and the reply is `context_length_exceeded` with fixed text.
//
// An upstream can also fail after it answered `200` and started a stream: it
// then sends its error as an SSE event, with the same message and metadata.
// `withoutUpstreamErrorEvents` puts the broker's own error event in its place.

import { z } from "zod";

/** An upstream status that the broker passes on as a refusal. */
type RefusedStatus = 400 | 413 | 422;

/** What the broker answers for one upstream error. */
export interface UpstreamErrorReply {
  status: RefusedStatus | 429 | 502 | 504;
  type: "upstream_error" | "upstream_timeout" | "context_length_exceeded";
  message: string;
}

/** Statuses where the upstream refused the request itself: the agent can change it. */
const REFUSED: readonly number[] = [400, 413, 422] satisfies RefusedStatus[];

/** True when the upstream refused the request itself. */
function isRefused(status: number): status is RefusedStatus {
  return REFUSED.includes(status);
}

/** Statuses where the upstream did not answer in time (504 and Cloudflare's 524). */
const TIMED_OUT = new Set([408, 504, 524]);

/** A `Retry-After` the broker passes on: whole seconds up to 99,999 (about 27 hours), never an HTTP date. */
const RETRY_AFTER_SECONDS = /^\d{1,5}$/u;

/** The most bytes of a refusal's body read to find an overflow. */
const REFUSAL_TEXT_MAX_BYTES = 16 * 1024;

/**
 * The longest time a refusal's body is read, in milliseconds. An upstream
 * that sends its headers and then stalls must not hold the reply (or, for
 * SystemOne, a media slot) until the provider's own fetch timeout.
 */
const REFUSAL_READ_MS = 2_000;

/** The phrases with which model upstreams say a request is too long. */
const CONTEXT_OVERFLOW = [
  /maximum context length/iu,
  /prompt (?:is )?too long/iu,
  /request_too_large/iu,
  /exceeds the context window/iu,
  /input token count.*exceeds the maximum/iu,
  /maximum prompt length is \d+/iu,
  /reduce the length of the messages/iu,
  /exceeds (?:the )?maximum allowed input length/iu,
  /longer than the model'?s context length/iu,
  /input is too long for requested model/iu,
];

/** Text that is never an overflow, though it can hold an overflow phrase. */
const NOT_CONTEXT_OVERFLOW = /rate limit|too many requests|throttl/iu;

/**
 * The reply for a context overflow. The message holds
 * `context_length_exceeded` and "exceeds the context window" because agent
 * harnesses find an overflow in the message text.
 */
const CONTEXT_OVERFLOW_REPLY: UpstreamErrorReply = {
  status: 400,
  type: "context_length_exceeded",
  message:
    "context_length_exceeded: the request exceeds the context window of the model",
};

/** The explicit overflow code, which other text in the body cannot override. */
const CONTEXT_OVERFLOW_CODE = /context[_ ]length[_ ]exceeded/iu;

/**
 * True when an upstream refusal's text says the request was too long. The
 * explicit code always counts; an overflow phrase counts only when the text
 * does not also speak of a rate limit.
 */
function isContextOverflow(upstreamText: string): boolean {
  return (
    CONTEXT_OVERFLOW_CODE.test(upstreamText) ||
    (!NOT_CONTEXT_OVERFLOW.test(upstreamText) &&
      CONTEXT_OVERFLOW.some((phrase) => phrase.test(upstreamText)))
  );
}

/**
 * Maps an upstream error to the broker's reply. `upstreamText` is the start of
 * the upstream's body, read only for a refusal and only to find a context
 * overflow; no part of it goes into the reply. Every status not named here is
 * `502`: an upstream `401`, `402`, `403` or `404` is about the upstream
 * account or routing, not about the agent's request.
 */
export function upstreamErrorReplyFor(
  status: number,
  upstreamText: string,
): UpstreamErrorReply {
  if (isRefused(status))
    return isContextOverflow(upstreamText)
      ? CONTEXT_OVERFLOW_REPLY
      : {
          status,
          type: "upstream_error",
          message: "the model's provider refused the request",
        };
  if (status === 429)
    return {
      status: 429,
      type: "upstream_error",
      message: "the model's provider is rate limited; try again later",
    };
  if (TIMED_OUT.has(status))
    return {
      status: 504,
      type: "upstream_timeout",
      message: "the model did not finish in time",
    };
  return {
    status: 502,
    type: "upstream_error",
    message: "the model's provider failed",
  };
}

/**
 * Reads at most `maxBytes` of a body as text, for at most `timeoutMs`, and
 * cancels the rest. A body that fails, or is still open when the time is up,
 * gives the text read before that.
 */
async function readPrefix(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  timeoutMs: number,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  // A cancel ends the read in progress as done, so the loop returns the text so far.
  const deadline = setTimeout(() => {
    reader.cancel().catch(() => undefined);
  }, timeoutMs);
  try {
    while (bytes < maxBytes) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      const part = chunk.value.subarray(0, maxBytes - bytes);
      bytes += part.byteLength;
      text += decoder.decode(part, { stream: true });
    }
    return text;
  } catch {
    return text;
  } finally {
    clearTimeout(deadline);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Reads the start of a refusal's body, for at most `readMs`, and cancels the
 * rest; any other body is cancelled unread. A failed cancel never replaces the broker's reply.
 */
async function readRefusalText(
  upstream: Response,
  readMs: number,
): Promise<string> {
  if (upstream.bodyUsed || upstream.body === null) return "";
  if (!isRefused(upstream.status)) {
    await upstream.body.cancel().catch(() => undefined);
    return "";
  }
  return readPrefix(upstream.body, REFUSAL_TEXT_MAX_BYTES, readMs);
}

/**
 * Puts the broker's own reply in place of a failed upstream response. Of the
 * upstream's headers, only a `Retry-After` in whole seconds on a `429` is
 * kept; of its body, nothing. `refusalReadMs` bounds the read of a refusal's
 * body ({@link REFUSAL_READ_MS}; tests pass a shorter time).
 */
export async function brokerReplyForUpstreamError(
  upstream: Response,
  refusalReadMs = REFUSAL_READ_MS,
): Promise<Response> {
  const reply = upstreamErrorReplyFor(
    upstream.status,
    await readRefusalText(upstream, refusalReadMs),
  );
  const retryAfter = upstream.headers.get("retry-after")?.trim() ?? "";
  const headers = new Headers({ "content-type": "application/json" });
  if (reply.status === 429 && RETRY_AFTER_SECONDS.test(retryAfter))
    headers.set("retry-after", retryAfter);
  const error = { message: reply.message, type: reply.type };
  return new Response(JSON.stringify({ error }), {
    status: reply.status,
    headers,
  });
}

/**
 * The event the broker sends in place of an upstream error event in a
 * stream. A top-level `error` makes OpenAI-compatible clients (Pi's, through
 * the OpenAI SDK) stop the stream with an error.
 */
const STREAM_ERROR_EVENT = `data: ${JSON.stringify({
  error: { message: "the model's provider failed", type: "upstream_error" },
})}\n\n`;

/** A blank line, which ends one SSE event: two line endings in a row. */
const SSE_EVENT_END = /(?:\r\n|\n|\r(?!\n))(?:\r\n|\n|\r)/u;

/** One SSE line ending: CRLF, LF or CR. */
const SSE_LINE_END = /\r\n|\n|\r/u;

/** Event data that is an object with a top-level `error` that is not null. */
const ErrorEventData = z.object({
  error: z.unknown().refine((error) => error !== null && error !== undefined),
});

/**
 * True when one SSE event's data is a JSON object with a top-level `error`:
 * an upstream that fails after its `200` sends its error this way, with its
 * own message and metadata.
 */
function isErrorEvent(event: string): boolean {
  if (!event.includes("error")) return false;
  const data = event
    .split(SSE_LINE_END)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /u, ""))
    .join("\n");
  try {
    return ErrorEventData.safeParse(JSON.parse(data)).success;
  } catch {
    return false;
  }
}

/**
 * A transform for a successful (`200`) upstream SSE stream: each complete
 * event passes on unchanged, except an error event, which becomes the
 * broker's own {@link STREAM_ERROR_EVENT}. An event is held only until its
 * blank line arrives. A cancel of the output cancels the input, so the
 * upstream request still ends when the client leaves.
 */
export function withoutUpstreamErrorEvents(): TransformStream<
  Uint8Array,
  Uint8Array
> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  /** Sends one event, or the broker's event in place of an error event. */
  const relay = (
    event: string,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    controller.enqueue(
      encoder.encode(isErrorEvent(event) ? STREAM_ERROR_EVENT : event),
    );
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      for (;;) {
        const end = SSE_EVENT_END.exec(pending);
        if (end === null) return;
        // A CR at the very end may be the first half of a CRLF still to come.
        const cut = end.index + end[0].length;
        if (end[0].endsWith("\r") && cut === pending.length) return;
        relay(pending.slice(0, cut), controller);
        pending = pending.slice(cut);
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending.length > 0) relay(pending, controller);
    },
  });
}

/**
 * A successful SSE answer with each upstream error event replaced by the
 * broker's own. Any other answer is returned as it is.
 */
export function withoutStreamErrorEvents(response: Response): Response {
  const contentType = response.headers.get("content-type") ?? "";
  if (
    !response.ok ||
    response.body === null ||
    !/^text\/event-stream\b/iu.test(contentType.trim())
  )
    return response;
  return new Response(response.body.pipeThrough(withoutUpstreamErrorEvents()), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
