// Minimal Server-Sent Events plumbing shared by the v1 client and server.
//
// The client side parses a `text/event-stream` body into typed frames; the
// server side serializes protocol events into the wire format. Kept
// dependency-free and runtime-agnostic (browser, Bun, Node 18+).

/** One parsed SSE frame. `id` is present only when the server sent an `id:`
 * line — for portal.v1 that means a durable event (id = sequence). */
export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
  retry?: number;
}

/** Incremental SSE field accumulator: feed lines, get frames on blank-line
 * boundaries. Comment lines and unknown fields are ignored per the SSE spec. */
class FrameAssembler {
  #dataLines: string[] = [];
  #dataChars = 0;
  #id: string | undefined;
  #event: string | undefined;
  #retry: number | undefined;

  /** Consumes one line; returns a completed frame on a dispatch boundary. */
  line(raw: string): SseFrame | undefined {
    if (raw === "") return this.#flush();
    if (raw.startsWith(":")) return undefined; // comment / keep-alive
    const colon = raw.indexOf(":");
    const field = colon === -1 ? raw : raw.slice(0, colon);
    let value = colon === -1 ? "" : raw.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    this.#apply(field, value);
    return undefined;
  }

  /** Emits any partially accumulated frame (end-of-stream flush). */
  end(): SseFrame | undefined {
    return this.#flush();
  }

  #apply(field: string, value: string): void {
    if (field === "data") this.#pushData(value);
    else if (field === "id") this.#id = value;
    else if (field === "event") this.#event = value;
    else if (field === "retry") this.#applyRetry(value);
    // Unknown fields are ignored per the SSE spec.
  }

  /** Adds one `data:` line; throws when the frame's joined data would be
   * over `SSE_FRAME_MAX_CHARS`. */
  #pushData(value: string): void {
    this.#dataChars += value.length + 1;
    if (this.#dataChars > SSE_FRAME_MAX_CHARS) {
      throw new SseFrameTooLargeError("SSE frame exceeds the frame size limit");
    }
    this.#dataLines.push(value);
  }

  #applyRetry(value: string): void {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) this.#retry = parsed;
  }

  #flush(): SseFrame | undefined {
    const empty =
      this.#dataLines.length === 0 &&
      this.#id === undefined &&
      this.#retry === undefined;
    if (empty) {
      this.#event = undefined;
      return undefined;
    }
    const frame: SseFrame = { data: this.#dataLines.join("\n") };
    if (this.#id !== undefined) frame.id = this.#id;
    if (this.#event !== undefined) frame.event = this.#event;
    if (this.#retry !== undefined) frame.retry = this.#retry;
    this.#dataLines = [];
    this.#dataChars = 0;
    this.#id = undefined;
    this.#event = undefined;
    this.#retry = undefined;
    return frame;
  }
}

/**
 * The most UTF-16 code units one SSE line or one frame's joined `data` may
 * hold before the parser gives up on the stream. A code unit never stands
 * for less than one UTF-8 byte, so every event of up to this many bytes
 * fits. The largest event the spec bounds is a stored scene event,
 * 15,204,352 bytes (Portal.md, "Scene limits"), and the server refuses a
 * session body over 128 MiB, so an event over this bound could never be
 * hydrated again. The bound stops a peer that never ends a line from making
 * the parser hold an unbounded string.
 */
const SSE_FRAME_MAX_CHARS = 128 * 1024 * 1024;

/** Thrown when a peer sends a line or frame over `SSE_FRAME_MAX_CHARS`. */
class SseFrameTooLargeError extends Error {}

/**
 * Splits decoded text into SSE lines (LF or CRLF) across chunk boundaries.
 * Each chunk is scanned once: the unfinished line is kept as a list of
 * pieces and joined only when its newline arrives, so a line sent in many
 * small chunks costs time linear in its length.
 */
class LineSplitter {
  #pieces: string[] = [];
  #pending = 0;

  /** Returns the lines that `text` completes; keeps the rest. Throws when
   * the unfinished line grows over `SSE_FRAME_MAX_CHARS`. */
  push(text: string): string[] {
    const lines: string[] = [];
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      if (nl === -1) break;
      this.#pieces.push(text.slice(start, nl));
      lines.push(this.#take());
      start = nl + 1;
    }
    if (start < text.length) {
      this.#pending += text.length - start;
      if (this.#pending > SSE_FRAME_MAX_CHARS) {
        throw new SseFrameTooLargeError(
          "SSE line exceeds the frame size limit",
        );
      }
      this.#pieces.push(text.slice(start));
    }
    return lines;
  }

  /** Returns the unterminated last line, if any (end of stream). */
  rest(): string | undefined {
    return this.#pieces.length === 0 ? undefined : this.#take();
  }

  #take(): string {
    const line = this.#pieces.join("");
    this.#pieces = [];
    this.#pending = 0;
    return line.endsWith("\r") ? line.slice(0, -1) : line;
  }
}

/**
 * Incrementally parses an SSE byte stream into frames. Handles LF and CRLF
 * line endings, multi-line `data:` fields (joined with newlines), comment
 * lines, and frames split across arbitrary chunk boundaries. A line or a
 * frame over `SSE_FRAME_MAX_CHARS` cancels the body and throws.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseFrame, void> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  const assembler = new FrameAssembler();
  const splitter = new LineSplitter();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = splitter.push(decoder.decode(value, { stream: true }));
      for (const line of lines) {
        const frame = assembler.line(line);
        if (frame) yield frame;
      }
    }
    // A final frame without a trailing blank line is still delivered.
    const last = splitter.rest();
    if (last !== undefined) assembler.line(last);
    const end = assembler.end();
    if (end) yield end;
  } catch (error) {
    // Over a size limit: tell the peer to stop sending before giving up.
    if (error instanceof SseFrameTooLargeError) {
      await reader.cancel(error).catch(() => undefined);
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Serializes one SSE frame to wire text. Multi-line data is split into
 * multiple `data:` lines so it round-trips through any compliant parser. */
export function serializeSseFrame(frame: SseFrame): string {
  let out = "";
  if (frame.retry !== undefined) out += `retry: ${frame.retry}\n`;
  if (frame.event !== undefined) out += `event: ${frame.event}\n`;
  if (frame.id !== undefined) out += `id: ${frame.id}\n`;
  for (const line of frame.data.split("\n")) out += `data: ${line}\n`;
  return `${out}\n`;
}

/** True when a request's `Accept-Encoding` permits gzip: it names gzip
 * with a quality above zero (`q=0`, `q=0.0`, and `q=0.000` all refuse it).
 * Every browser sends gzip for `EventSource` and `fetch`. */
export function acceptsGzip(request: Request): boolean {
  const accepted = request.headers.get("accept-encoding") ?? "";
  return accepted
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .some((entry) => {
      const [name, ...params] = entry.split(";").map((part) => part.trim());
      return name === "gzip" && gzipQuality(params) > 0;
    });
}

/** The `q` value of one `Accept-Encoding` entry; 1 when absent, and 0 when
 * it is not a number, so a malformed value never turns compression on. */
function gzipQuality(params: string[]): number {
  const q = params.find((param) => param.startsWith("q="));
  if (q === undefined) return 1;
  const value = Number(q.slice(2));
  return Number.isFinite(value) ? value : 0;
}
