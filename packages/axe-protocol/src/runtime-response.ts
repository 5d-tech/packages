// One bounded MCP response. A completed event can end a call while HTTP is still open.
import { z } from "zod";

type JsonObject = Record<string, z.output<ReturnType<typeof z.json>>>;

/** Parse the envelope once. Each caller validates its own RPC result schema. */
function parseJsonObjectText(text: string): JsonObject | undefined {
  try {
    const value: JsonObject = JSON.parse(text);
    return Object.prototype.toString.call(value) === "[object Object]"
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/** Decode only complete events. EOF cannot commit an unterminated event. */
class Events {
  #line = "";
  #data: string[] = [];
  #afterCR = false;

  /** Consume one decoded chunk, stopping at the first response. */
  push(chunk: string): JsonObject | undefined {
    let start = 0;
    for (const match of chunk.matchAll(/[\r\n]/gu)) {
      const line = this.#line + chunk.slice(start, match.index);
      this.#line = "";
      const skip = this.#afterCR && start === match.index && match[0] === "\n";
      this.#afterCR = match[0] === "\r";
      start = match.index + 1;
      if (skip) continue;
      const response = this.#accept(line);
      if (response) return response;
    }
    if (start < chunk.length) {
      this.#afterCR = false;
      this.#line += chunk.slice(start);
    }
    return undefined;
  }

  /** Comments and metadata carry no JSON-RPC payload. */
  #accept(line: string): JsonObject | undefined {
    if (line === "data") this.#data.push("");
    if (line.startsWith("data:"))
      this.#data.push(line.slice(5).replace(/^ /u, ""));
    if (line !== "" || !this.#data.length) return undefined;
    const text = this.#data.join("\n");
    this.#data = [];
    if (!text) return undefined;
    const body = parseJsonObjectText(text);
    if (!body) throw new Error("invalid runtime event, outcome unknown");
    if (
      body.id === undefined &&
      z.string().safeParse(body.method).data?.startsWith("notifications/")
    )
      return undefined;
    return body;
  }
}

/** Limit decompressed bytes even on streams that never finish a line. */
export async function runtimeResponse(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<JsonObject | undefined> {
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  const events = type === "text/event-stream" ? new Events() : undefined;
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const part = await reader.read().catch((cause) => {
        signal.throwIfAborted();
        throw new Error("runtime response interrupted, outcome unknown", {
          cause,
        });
      });
      signal.throwIfAborted();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > maxBytes)
        throw new Error("runtime response too large, outcome unknown");
      const text = decoder.decode(part.value, { stream: true });
      if (!events) json += text;
      else {
        const reply = events.push(text);
        if (reply) return reply;
      }
    }
    if (events)
      throw new Error("runtime stream ended before the reply, outcome unknown");
    return parseJsonObjectText(json + decoder.decode());
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
