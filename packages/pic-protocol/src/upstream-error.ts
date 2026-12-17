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
 * Reads at most `maxBytes` of a body as text and cancels the rest. A body
 * that fails while it is read gives the text read before the failure.
 */
async function readPrefix(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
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
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Reads the start of a refusal's body and cancels the rest; any other body is
 * cancelled unread. A failed cancel never replaces the broker's reply.
 */
async function readRefusalText(upstream: Response): Promise<string> {
  if (upstream.bodyUsed || upstream.body === null) return "";
  if (!isRefused(upstream.status)) {
    await upstream.body.cancel().catch(() => undefined);
    return "";
  }
  return readPrefix(upstream.body, REFUSAL_TEXT_MAX_BYTES);
}

/**
 * Puts the broker's own reply in place of a failed upstream response. Of the
 * upstream's headers, only a `Retry-After` in whole seconds on a `429` is
 * kept; of its body, nothing.
 */
export async function brokerReplyForUpstreamError(
  upstream: Response,
): Promise<Response> {
  const reply = upstreamErrorReplyFor(
    upstream.status,
    await readRefusalText(upstream),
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
