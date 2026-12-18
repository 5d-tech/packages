// portal.v1 client: portable, dependency-free, works in browsers, Bun, and
// Node 18+ (anything with fetch + ReadableStream).
//
// The client owns the pieces the spec makes a client responsibility:
// persisting the durable log (it IS the hydration payload for events-mode
// agents), reconnecting the SSE subscription with the last consumed cursor,
// deduping at-least-once redelivery, and retrying indeterminate commands with
// the SAME commandId.

import { parseAgentCard } from "./card.ts";
import { commandFromEventPayload } from "./checkpoint.ts";
import type { ByteRange } from "./file-store.ts";
import { encodeFilePath } from "./files.ts";
import { EngineClock } from "./ids.ts";
import { validSceneJson } from "./scene-limits.ts";
import { parseSseStream } from "./sse.ts";
import {
  type AgentCard,
  type AgentEvent,
  type CommandAck,
  type CommandPayload,
  type CommandRequest,
  type ContentBlock,
  type CreateSessionRequest,
  type FileList,
  type HydrateSessionRequest,
  isDurable,
  type JsonValue,
  LEGACY_PROTOCOL_PATH,
  PortalError,
  PROTOCOL_PATH,
  type RequestEvent,
  type SceneRejectedReason,
  type Sender,
  type SessionState,
  type TurnEndEvent,
  textBlock,
  type UploadedFile,
} from "./types.ts";
import {
  parseAgentEvent,
  parseCommandAck,
  parseFileList,
  parseJsonText,
  parseProtocolErrorBody,
  parseSessionState,
  parseUploadedFile,
} from "./wire.ts";

// How long a subscription must survive before its end counts as "the server was
// working, this is an ordinary disconnect" rather than a flap. Below this, a
// clean end consumes reconnect budget, which is what stops a server that closes
// every stream immediately from becoming a hot loop.
const STABLE_STREAM_MS = 5_000;

export interface AgentClientOptions {
  /** Base URL of the agent (WITHOUT the /portal.v1 postfix — the client
   * appends it; pass a URL already ending in the postfix to use it as-is). */
  baseUrl: string;
  fetch?: typeof fetch;
  bearerToken?: string;
  /** Sender attached to every command this client issues. Only a host that
   * talks to the agent directly may set one (a trigger runner, a test): the
   * hosted proxy refuses a command that carries a sender and stamps its own
   * from the caller's identity. */
  sender?: Sender;
  /** Max consecutive failed reconnect attempts before the subscription
   * fails. A delivered event resets the counter. Default 5. */
  maxReconnects?: number;
}

interface ResolvedOptions {
  root: string;
  /** The deprecated root `/agentrpc.v1` under the same base URL, while the
   * client has not yet learned which root the agent serves. */
  fallbackRoot?: string;
  fetch: typeof fetch;
  bearerToken?: string;
  sender?: Sender;
  maxReconnects: number;
  /** What this client has learned of its engine's clock. It is this
   * client's own, so another engine's refusals never move its IDs. */
  clock: EngineClock;
}

/** Persist these values before dispatch when a host must recover an uncertain decision. */
export interface SceneCommandOptions {
  commandId?: string;
  expiresAt?: string;
}

/** A local decline. `reason` defaults to `user-declined`; a host that
 * cannot serve a bundle's files by URL sends `bundle-unsupported`. */
export interface RejectSceneOptions extends SceneCommandOptions {
  reason?: SceneRejectedReason;
}

/** The bytes of an upload: anything `fetch` sends as a raw body. */
export type UploadBody =
  | Blob
  | Uint8Array<ArrayBuffer>
  | ReadableStream<Uint8Array>;

/** How to send one upload. `name` is the user's file name; `mimeType`
 * becomes the request's `Content-Type` (a `Blob`'s own type otherwise). */
export interface UploadOptions extends SceneCommandOptions {
  name: string;
  mimeType?: string;
}

/** The result of `uploadFile`: the stored upload and the `addFile` ack.
 * After the ack, a command may refer to the file as `files:<path>`. */
export interface UploadResult {
  file: UploadedFile;
  ack: CommandAck;
}

/** Custom acceptance starts one normal turn under a host-assigned identity. */
export interface CustomCommandOptions extends SceneCommandOptions {
  turnId?: string;
}

function resolve(opts: AgentClientOptions): ResolvedOptions {
  const trimmed = opts.baseUrl.replace(/\/$/, "");
  const named =
    trimmed.endsWith(PROTOCOL_PATH) || trimmed.endsWith(LEGACY_PROTOCOL_PATH);
  const resolved: ResolvedOptions = {
    root: named ? trimmed : trimmed + PROTOCOL_PATH,
    fetch: opts.fetch ?? globalThis.fetch.bind(globalThis),
    maxReconnects: opts.maxReconnects ?? 5,
    clock: new EngineClock(),
  };
  if (!named) resolved.fallbackRoot = trimmed + LEGACY_PROTOCOL_PATH;
  if (opts.bearerToken !== undefined) resolved.bearerToken = opts.bearerToken;
  if (opts.sender !== undefined) resolved.sender = opts.sender;
  return resolved;
}

/**
 * Parses a `Retry-After` header value into a delay in milliseconds.
 *
 * Accepts delay-seconds (`"10"`) and the HTTP-date form (RFC 9110, section
 * 10.2.3); a date in the past gives 0. Returns undefined when the value is
 * absent or does not parse, so a caller can tell "no hint" from "now".
 */
export function parseRetryAfterMs(
  value: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const seconds = Number(text);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : undefined;
  }
  // An HTTP-date always names a weekday; requiring a letter keeps bare numbers
  // with signs or fractions ("-1", "1.5") from parsing as dates.
  if (!/^[A-Za-z]/.test(text)) return undefined;
  const dateMs = Date.parse(text);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.max(0, dateMs - nowMs);
}

/**
 * Throws the typed refusal of `response`. A refusal that carries the
 * engine's clock facts also teaches `clock`, the client's own clock of that
 * engine, so every ID the client makes after it is stamped at the engine's
 * time and above its floor.
 */
async function throwProtocolError(
  response: Response,
  clock: EngineClock,
): Promise<never> {
  let code = "http-error";
  let message = `${response.status} ${response.statusText}`;
  let serverTime: string | undefined;
  let idFloor: string | undefined;
  const value = parseJsonText(await response.text());
  if (value !== undefined) {
    const body = parseProtocolErrorBody(value);
    if (body !== undefined) {
      code = body.error.code;
      message = body.error.message;
      serverTime = body.error.serverTime;
      idFloor = body.error.idFloor;
    }
  }
  clock.observe({ serverTime, idFloor });
  throw new PortalError(
    response.status,
    code,
    message,
    serverTime,
    idFloor,
    parseRetryAfterMs(response.headers.get("retry-after")),
  );
}

/** Whether an error is a refusal of an ID at or below the session's floor. */
function belowFloor(error: Error): boolean {
  return error instanceof PortalError && error.idFloor !== undefined;
}

/** Parses one successful HTTP response with its route-specific decoder. */
async function parseResponse<T>(
  response: Response,
  parser: (value: JsonValue) => T | undefined,
  label: string,
): Promise<T> {
  const value = parseJsonText(await response.text());
  if (value === undefined) {
    throw new Error(`${label} response is not JSON`);
  }
  const parsed = parser(value);
  if (parsed === undefined) {
    throw new Error(`${label} response is malformed`);
  }
  return parsed;
}

/** Entry point: card fetching and session creation/resumption. */
/** Options for the two adoption calls (`resumeSession`, seeded
 * `createSession`). `lastSequence` is the highest durable sequence the
 * caller holds; the agent adopts `max(lastSequence, last event)` as its
 * counter. Send it whenever the log you pass omits events you hold — a
 * `thinkingEnd` the agent never replays — so a roll-forward can never reuse
 * a sequence you already stored. Sending it with a complete log is harmless. */
export interface AdoptOptions {
  /** For resumeSession with an empty seed: suppress an automatic opening turn. */
  suppressOpening?: boolean;
  lastSequence?: number;
  /** For resumeSession: `events` starts after the newest checkpoint's
   * covered boundary (a cut seed, Portal.md "Cut seeds"). */
  coveredPrefix?: "omitted";
}

export class AgentClient {
  readonly #opts: ResolvedOptions;
  /** The one probe that settles the root, shared by concurrent calls. */
  #rootProbe: Promise<void> | undefined;

  constructor(options: AgentClientOptions) {
    this.#opts = resolve(options);
  }

  #headers(json: boolean): Headers {
    const headers = new Headers();
    if (json) headers.set("content-type", "application/json");
    if (this.#opts.bearerToken !== undefined) {
      headers.set("authorization", `Bearer ${this.#opts.bearerToken}`);
    }
    return headers;
  }

  async card(): Promise<AgentCard> {
    const response = await this.#fetchCard();
    if (!response.ok) await throwProtocolError(response, this.#opts.clock);
    return await parseResponse(response, parseAgentCard, "agent card");
  }

  /** GETs the card. While the root is unsettled, a 404 at `/portal.v1/`
   * sends the same GET to the deprecated `/agentrpc.v1/`, and the first root
   * that answers with anything but a 404 becomes this client's root
   * (Portal.md, "Protocol root"). */
  async #fetchCard(): Promise<Response> {
    const response = await this.#opts.fetch(`${this.#opts.root}/`, {
      headers: this.#headers(false),
    });
    const fallback = this.#opts.fallbackRoot;
    if (fallback === undefined) return response;
    if (response.status !== 404) {
      delete this.#opts.fallbackRoot;
      return response;
    }
    const legacy = await this.#opts.fetch(`${fallback}/`, {
      headers: this.#headers(false),
    });
    if (legacy.status === 404) {
      await legacy.body?.cancel();
      return response;
    }
    await response.body?.cancel();
    this.#opts.root = fallback;
    delete this.#opts.fallbackRoot;
    return legacy;
  }

  /** Settles the root before the first session request (see `#fetchCard`). */
  async #settleRoot(): Promise<void> {
    if (this.#opts.fallbackRoot === undefined) return;
    this.#rootProbe ??= this.#fetchCard().then(
      async (response) => {
        await response.body?.cancel();
      },
      () => {},
    );
    try {
      await this.#rootProbe;
    } finally {
      this.#rootProbe = undefined;
    }
  }

  /** Creates a fresh session — or, when `events` is given, a **fork**: a
   * new session identity adopting the provided durable log (any valid
   * prefix works, mid-turn included; the server rolls the adopted state
   * forward per the spec's Adoption policy). The seed also primes this
   * client's local log and resume cursor. */
  async createSession(
    clientInfo?: CreateSessionRequest["clientInfo"],
    events?: AgentEvent[],
    opts: AdoptOptions = {},
  ): Promise<AgentSession> {
    const seeded = events !== undefined && events.length > 0;
    await this.#settleRoot();
    const response = await this.#opts.fetch(`${this.#opts.root}/sessions`, {
      method: "POST",
      headers: this.#headers(true),
      body: JSON.stringify(
        this.#createSessionBody(clientInfo, events, seeded, opts),
      ),
    });
    if (!response.ok) await throwProtocolError(response, this.#opts.clock);
    const state = await parseResponse(response, parseSessionState, "session");
    return new AgentSession(this.#opts, state, seeded ? (events ?? []) : []);
  }

  /** Load-or-reconstitute: PUT the session, optionally with a persisted
   * durable log (required to resume an events-hydrated agent that lost the
   * session). The provided log seeds the client-side log and cursor.
   * An EXPLICIT empty array is sent as `{ events: [] }` — the spec's
   * "ensure this session exists" form (create-empty or reattach); omit the
   * argument entirely for plain reattach. Pass `opts.lastSequence` when the
   * log you send omits events you hold (see {@link AdoptOptions}). */
  async resumeSession(
    sessionId: string,
    events?: AgentEvent[],
    opts: AdoptOptions = {},
  ): Promise<AgentSession> {
    const body: HydrateSessionRequest = {};
    if (opts.suppressOpening !== undefined)
      body.suppressOpening = opts.suppressOpening;
    if (events !== undefined) body.events = events;
    if (opts.lastSequence !== undefined) body.lastSequence = opts.lastSequence;
    if (opts.coveredPrefix !== undefined)
      body.coveredPrefix = opts.coveredPrefix;
    await this.#settleRoot();
    const response = await this.#opts.fetch(
      `${this.#opts.root}/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "PUT",
        headers: this.#headers(true),
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) await throwProtocolError(response, this.#opts.clock);
    const state = await parseResponse(response, parseSessionState, "session");
    return new AgentSession(this.#opts, state, events ?? []);
  }

  /** Builds a create-session body without implicit optional properties. */
  #createSessionBody(
    clientInfo: CreateSessionRequest["clientInfo"],
    events: AgentEvent[] | undefined,
    seeded: boolean,
    opts: AdoptOptions,
  ): CreateSessionRequest {
    const body: CreateSessionRequest = {};
    if (clientInfo !== undefined) body.clientInfo = clientInfo;
    if (seeded && events !== undefined) body.events = events;
    if (seeded && opts.lastSequence !== undefined) {
      body.lastSequence = opts.lastSequence;
    }
    return body;
  }
}

/** An async queue an AsyncGenerator can drain while a push source fills it. */
class EventQueue {
  #items: AgentEvent[] = [];
  #wakers: (() => void)[] = [];
  #done = false;
  #error: unknown;

  push(event: AgentEvent): void {
    this.#items.push(event);
    this.#wake();
  }

  finish(cause?: unknown): void {
    this.#done = true;
    this.#error = cause;
    this.#wake();
  }

  #wake(): void {
    for (const waker of this.#wakers.splice(0)) waker();
  }

  async next(): Promise<AgentEvent | undefined> {
    for (;;) {
      const item = this.#items.shift();
      if (item) return item;
      if (this.#done) {
        if (this.#error) throw this.#error;
        return undefined;
      }
      await new Promise<void>((resolveWait) => this.#wakers.push(resolveWait));
    }
  }
}

/** The outcome of a completed prompt turn. */
export interface TurnOutcome {
  turnEnd: TurnEndEvent;
  /** Final visible text: concatenation of the turn's messageEnd text blocks. */
  text: string;
}

/** Mutable state used while one prompt cascade is collected. */
interface PromptAccumulator {
  turnEnd?: TurnEndEvent;
  text: string;
}

export class AgentSession {
  readonly #opts: ResolvedOptions;
  /** Client-persisted durable log — the hydration payload for events-mode
   * agents. Seeded with the events passed to resumeSession. */
  readonly log: AgentEvent[];
  #state: SessionState;
  #lastSequence: number;
  #listeners = new Set<(event: AgentEvent) => void>();
  #turnQueues = new Map<string, EventQueue>();
  #abort: AbortController | undefined;
  #attached: Promise<void> | undefined;
  #attachedResolve: (() => void) | undefined;
  #disposed = false;

  constructor(
    opts: ResolvedOptions,
    state: SessionState,
    seedLog: AgentEvent[],
  ) {
    this.#opts = opts;
    this.#state = state;
    this.log = seedLog.filter(isDurable);
    this.#lastSequence = this.log.reduce(
      (max, e) => Math.max(max, e.sequence ?? 0),
      0,
    );
  }

  get id(): string {
    return this.#state.sessionId;
  }

  get state(): SessionState {
    return this.#state;
  }

  /** A new `turnId`, stamped at this session's engine clock as the client
   * learned it from refusals. Use it for a turn ID that the caller passes
   * in, so it stays above the floor that the engine reported. */
  newTurnId(): string {
    return this.#opts.clock.newTurnId();
  }

  /** A new `commandId`, stamped at this session's engine clock (see
   * `newTurnId`). */
  newCommandId(): string {
    return this.#opts.clock.newCommandId();
  }

  /** Highest durable sequence this client has consumed (the resume cursor). */
  get lastSequence(): number {
    return this.#lastSequence;
  }

  /** Registers a listener for every event (durable and transient) the
   * subscription delivers. Returns an unsubscribe function. Public SDK API,
   * exercised via instances in conformance.ts and the prototype — the
   * dead-code analyzer cannot attribute those references to this member. */
  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #headers(json: boolean): Headers {
    const headers = new Headers();
    if (json) headers.set("content-type", "application/json");
    if (this.#opts.bearerToken !== undefined) {
      headers.set("authorization", `Bearer ${this.#opts.bearerToken}`);
    }
    return headers;
  }

  /** Adds the SSE media type to the session's request headers. */
  #subscriptionHeaders(): Headers {
    const headers = this.#headers(false);
    headers.set("accept", "text/event-stream");
    return headers;
  }

  /**
   * Opens the SSE subscription (idempotent) and resolves once the server has
   * ACCEPTED it — i.e. the first SSE frame of the stream (the retry hint or
   * the attach-marker sessionState) has arrived. Awaiting this before sending
   * a command closes the attach race: a fresh subscribe replays no history,
   * so a cascade emitted before the subscriber is registered would otherwise
   * be lost to this client and `prompt()` would hang. `prompt()` awaits it
   * internally. Resolves (rather than hangs) on permanent subscription
   * failure; the subsequent command then surfaces the real error.
   */
  connect(): Promise<void> {
    this.#attached ??= new Promise<void>((resolveAttach) => {
      this.#attachedResolve = resolveAttach;
    });
    if (!this.#abort && !this.#disposed) {
      this.#abort = new AbortController();
      void this.#runReader(this.#abort.signal);
    }
    return this.#attached;
  }

  /**
   * Reconnect loop: one #subscribeOnce per connection, exponential backoff on
   * transient failures, permanent stop on typed refusals.
   *
   * A stream that ends WITHOUT a terminal event is treated as reconnectable,
   * not as a closed session. It used to end the subscription: a server-side
   * stream failure closes the SSE controller, which reaches the client as an
   * ordinary end of stream, so a backend that died mid-turn left the client
   * waiting forever on a session it never asked to leave. The definitive
   * "closed" answer is the NEXT subscribe refusing with 404 session-not-found,
   * which `#isPermanentSubscribeError` already stops on — so asking again costs
   * one request and removes a whole class of silent hangs.
   *
   * Clean ends are budgeted the same way failures are, and only a stream that
   * lasted a meaningful stretch resets that budget. Resetting on any delivered
   * frame would turn a server that ends streams immediately after one frame into
   * a hot reconnect loop with a permanently refreshed budget.
   */
  async #runReader(signal: AbortSignal): Promise<void> {
    const budget = { failures: 0 };
    while (!signal.aborted) {
      const startedAt = Date.now();
      try {
        await this.#subscribeOnce(signal);
        if (signal.aborted) return;
        if (!(await this.#bookAttempt(budget, startedAt))) return;
      } catch (error) {
        if (
          !(await this.#afterFailedAttempt(budget, startedAt, error, signal))
        ) {
          return;
        }
      }
    }
  }

  /**
   * Books one ended attempt against the reconnect budget and waits out its
   * backoff. Returns false when the budget is spent and the subscription is over.
   *
   * One rule for both endings, which is the point: a stream that survived the
   * stability window proves the server was healthy, so it clears the streak before
   * this ending is counted. Without that clearing the budget only ever decreased —
   * a tab open across five deploys, hours apart and healthy throughout, would
   * exhaust it and end the subscription for good. A genuinely flapping server still
   * exhausts it, because its streams never survive the window.
   */
  /**
   * Handles one failed attempt: stop on an aborted reader or a definitive refusal,
   * otherwise book it against the budget. Returns false when the loop must end.
   */
  async #afterFailedAttempt(
    budget: { failures: number },
    startedAt: number,
    cause: unknown,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) return false;
    if (this.#isPermanentSubscribeError(cause)) {
      this.#finishAll(cause);
      return false;
    }
    return await this.#bookAttempt(budget, startedAt, cause);
  }

  async #bookAttempt(
    budget: { failures: number },
    startedAt: number,
    cause?: unknown,
  ): Promise<boolean> {
    if (Date.now() - startedAt >= STABLE_STREAM_MS) budget.failures = 0;
    budget.failures += 1;
    if (budget.failures > this.#opts.maxReconnects) {
      this.#finishAll(
        cause ?? new Error("subscription ended repeatedly without delivering"),
      );
      return false;
    }
    await this.#backoff(budget.failures);
    return true;
  }

  /** Exponential backoff between reconnect attempts, shared by both the
   * failure path and the ended-without-terminal path. */
  async #backoff(attempt: number): Promise<void> {
    await new Promise((resolveWait) =>
      setTimeout(resolveWait, Math.min(250 * 2 ** attempt, 4000)),
    );
  }

  /** The `after` cursor for the next subscribe, or undefined for a bare
   * fresh subscribe (snapshot, then live).
   *
   * Beyond resuming from the local high-water mark, this is what makes an
   * agent-opened first turn (message-first) reach a late client: the server
   * can hold durable history before any subscriber attaches, and a bare
   * subscribe would skip it, so an empty local log behind a non-zero
   * server-side mark asks for the explicit replay-from-the-start cursor. */
  #resumeCursor(): string | undefined {
    if (this.#lastSequence > 0) return String(this.#lastSequence);
    if (this.#state.lastSequence > 0) return "0";
    return undefined;
  }

  /** Opens one SSE connection at the current cursor and delivers frames
   * until the stream ends. Returns the number of events delivered. */
  async #subscribeOnce(signal: AbortSignal): Promise<number> {
    const url = new URL(
      `${this.#opts.root}/sessions/${encodeURIComponent(this.id)}/events`,
    );
    const after = this.#resumeCursor();
    if (after !== undefined) url.searchParams.set("after", after);
    const response = await this.#opts.fetch(url.toString(), {
      headers: this.#subscriptionHeaders(),
      signal,
    });
    if (!response.ok) await throwProtocolError(response, this.#opts.clock);
    if (response.body === null) {
      throw new Error("subscribe response has no body");
    }
    let delivered = 0;
    for await (const frame of parseSseStream(response.body)) {
      // Any parsed frame — including the bare retry-hint frame — proves
      // the server registered this subscriber.
      this.#attachedResolve?.();
      if (frame.data.length === 0) continue;
      const value = parseJsonText(frame.data);
      const event =
        value === undefined
          ? undefined
          : parseAgentEvent(value, { stored: true });
      if (event === undefined) {
        throw new Error("subscription event is malformed");
      }
      this.#deliver(event);
      delivered += 1;
    }
    return delivered;
  }

  /** Permanent refusals (auth, 404, stale cursor) must not spin the
   * reconnect loop; transient transport and 5xx/429 failures may retry. */
  #isPermanentSubscribeError(cause: unknown): boolean {
    return (
      cause instanceof PortalError && cause.status !== 429 && cause.status < 500
    );
  }

  #deliver(event: AgentEvent): void {
    if (isDurable(event)) {
      if (event.sequence <= this.#lastSequence) return; // at-least-once dedupe
      this.#lastSequence = event.sequence;
      this.log.push(event);
    }
    if (event.payload.type === "sessionState") {
      this.#state = event.payload.state;
    }
    for (const listener of this.#listeners) listener(event);
    const payload = commandFromEventPayload(event.payload) ?? event.payload;
    if ("turnId" in payload && payload.turnId !== undefined) {
      const queue = this.#turnQueues.get(payload.turnId);
      queue?.push(event);
      if (payload.type === "turnEnd") {
        queue?.finish();
        this.#turnQueues.delete(payload.turnId);
      }
    }
  }

  /**
   * Ends the reader and releases the attach state so a LATER `connect()` can
   * start a fresh one.
   *
   * Releasing matters for the returning-user case: an app that regains focus
   * after the subscription gave up (or after the session was closed and
   * reopened) calls `connect()` again, and without clearing `#abort` that call
   * would resolve against a reader that has already exited. A disposed session
   * stays disposed — `connect()` checks that separately.
   */
  #finishAll(cause?: unknown): void {
    // Unblock anyone awaiting attach — the follow-up request will surface
    // the real failure instead of waiting forever.
    this.#attachedResolve?.();
    for (const [, queue] of this.#turnQueues) queue.finish(cause);
    this.#turnQueues.clear();
    this.#abort = undefined;
    this.#attached = undefined;
    this.#attachedResolve = undefined;
  }

  /** Sends one command, retrying indeterminate transport failures with the
   * SAME commandId per the idempotency contract. */
  async sendCommand(
    payload: CommandPayload,
    commandId?: string,
    expiresAt?: string,
  ): Promise<CommandAck> {
    try {
      return await this.#postCommand(
        payload,
        commandId ?? this.#opts.clock.newCommandId(),
        expiresAt,
      );
    } catch (error) {
      // A command ID this method made is fresh, so a refusal at the floor
      // only means this clock is behind: make a new one, above the floor,
      // and send once more. A caller's ID is never replaced: its refusal may
      // be a covered retry, which must not run twice.
      if (
        commandId !== undefined ||
        !(error instanceof PortalError) ||
        error.code !== "command-expired" ||
        !belowFloor(error)
      )
        throw error;
      return this.#postCommand(
        payload,
        this.#opts.clock.newCommandId(),
        expiresAt,
      );
    }
  }

  /** Posts one command, retrying transport failures; refusals are final. */
  async #postCommand(
    payload: CommandPayload,
    commandId: string,
    expiresAt?: string,
  ): Promise<CommandAck> {
    const command: CommandRequest = { commandId, payload };
    if (expiresAt !== undefined) command.expiresAt = expiresAt;
    if (this.#opts.sender !== undefined) command.sender = this.#opts.sender;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await this.#opts.fetch(
          `${this.#opts.root}/sessions/${encodeURIComponent(this.id)}/commands`,
          {
            method: "POST",
            headers: this.#headers(true),
            body: JSON.stringify(command),
          },
        );
        if (!response.ok) await throwProtocolError(response, this.#opts.clock);
        return await parseResponse(response, parseCommandAck, "command ack");
      } catch (error) {
        // Typed refusals are definitive; only transport failures retry.
        if (error instanceof PortalError) throw error;
        lastError = error;
        await new Promise((resolveWait) =>
          setTimeout(resolveWait, 100 * (attempt + 1)),
        );
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** Returns one accepted command ack, or null when that id was not accepted. */
  async commandStatus(commandId: string): Promise<CommandAck | null> {
    const response = await this.#opts.fetch(
      `${this.#opts.root}/sessions/${encodeURIComponent(this.id)}/commands/${encodeURIComponent(commandId)}`,
      { headers: this.#headers(false) },
    );
    if (response.status === 404) {
      const value = parseJsonText(await response.text());
      const body =
        value === undefined ? undefined : parseProtocolErrorBody(value);
      if (body?.error.code === "command-not-found") return null;
      throw new PortalError(
        response.status,
        body?.error.code ?? "invalid-request",
        body?.error.message ?? `Portal request failed (${response.status})`,
      );
    }
    if (!response.ok) await throwProtocolError(response, this.#opts.clock);
    return await parseResponse(response, parseCommandAck, "command ack");
  }

  /**
   * Sends a prompt and yields every event of the turn's cascade (echo,
   * turnStart, transient deltas, tool calls, requests, …) until turnEnd.
   * The generator's return value summarizes the outcome.
   */
  async *prompt(
    content: string | ContentBlock[],
    opts: { turnId?: string } = {},
  ): AsyncGenerator<AgentEvent, TurnOutcome> {
    await this.connect();
    let turnId = opts.turnId ?? this.#opts.clock.newTurnId();
    const blocks = Array.isArray(content) ? content : [textBlock(content)];
    const queue = new EventQueue();
    this.#turnQueues.set(turnId, queue);
    try {
      await this.sendCommand({ type: "prompt", turnId, content: blocks });
    } catch (error) {
      this.#turnQueues.delete(turnId);
      // A turn ID this method made is fresh too: below the floor, make a
      // new one and send once more (see sendCommand).
      if (
        opts.turnId !== undefined ||
        !(error instanceof Error) ||
        !belowFloor(error)
      )
        throw error;
      turnId = this.#opts.clock.newTurnId();
      this.#turnQueues.set(turnId, queue);
      try {
        await this.sendCommand({ type: "prompt", turnId, content: blocks });
      } catch (retryError) {
        this.#turnQueues.delete(turnId);
        throw retryError;
      }
    }

    const outcome: PromptAccumulator = { text: "" };
    for (;;) {
      const event = await queue.next();
      if (event === undefined) break;
      accumulateTurnOutcome(outcome, event);
      yield event;
      if (event.payload.type === "turnEnd") break;
    }
    if (!outcome.turnEnd) throw new Error("subscription ended before turnEnd");
    return { turnEnd: outcome.turnEnd, text: outcome.text };
  }

  /** Convenience: run a prompt to completion, returning the outcome. */
  async promptAndWait(content: string | ContentBlock[]): Promise<TurnOutcome> {
    const generator = this.prompt(content);
    for (;;) {
      const next = await generator.next();
      if (next.done) return next.value;
    }
  }

  /** Sends scene-bound input; the acknowledgement means acceptance, not application success. */
  async custom(
    sceneId: string,
    name: string,
    data: JsonValue,
    options: CustomCommandOptions = {},
  ): Promise<CommandAck> {
    // Refuse unbounded or non-JSON data before it reaches JSON.stringify.
    if (!validSceneJson(data))
      throw new PortalError(
        400,
        "invalid-command",
        "custom data must be bounded finite JSON",
      );
    await this.connect();
    return this.sendCommand(
      {
        type: "custom",
        sceneId,
        name,
        data,
        turnId: options.turnId ?? this.#opts.clock.newTurnId(),
      },
      options.commandId,
      options.expiresAt,
    );
  }

  /** Reports a host-owned local decline without starting or cancelling a turn. */
  rejectScene(
    sceneId: string,
    options: RejectSceneOptions = {},
  ): Promise<CommandAck> {
    return this.sendCommand(
      {
        type: "sceneRejected",
        sceneId,
        reason: options.reason ?? "user-declined",
      },
      options.commandId,
      options.expiresAt,
    );
  }

  /** The URL of a session file route: the list (no path), or one file's
   * bytes, the current version or the one with `sha256`. A browser can load
   * it only when the agent needs no bearer token. */
  fileUrl(path?: string, sha256?: string): string {
    const base = `${this.#opts.root}/sessions/${encodeURIComponent(this.id)}/files`;
    if (path === undefined) return base;
    const url = `${base}/${encodeFilePath(path)}`;
    return sha256 === undefined ? url : `${url}?sha256=${sha256}`;
  }

  /**
   * Uploads the bytes of one file (`POST /sessions/{id}/files`) and returns
   * where the agent stored them. The file joins the session only after
   * `addFile`; `uploadFile` does both. A body is sent once: a transport
   * failure throws, and the caller decides whether to send it again.
   */
  async storeFile(
    body: UploadBody,
    options: UploadOptions,
  ): Promise<UploadedFile> {
    const headers = this.#headers(false);
    const type =
      options.mimeType ?? (body instanceof Blob ? body.type : undefined);
    headers.set(
      "content-type",
      type === undefined || type === "" ? "application/octet-stream" : type,
    );
    const init: RequestInit & { duplex?: "half" } = {
      method: "POST",
      headers,
      body,
    };
    if (body instanceof ReadableStream) init.duplex = "half";
    const response = await this.#opts.fetch(
      `${this.fileUrl()}?name=${encodeURIComponent(options.name)}`,
      init,
    );
    if (!response.ok) await throwProtocolError(response, this.#opts.clock);
    return await parseResponse(response, parseUploadedFile, "upload");
  }

  /** Adds an uploaded file to the session (`addFile`). The agent then emits
   * the echo and a `fileAdded` with sender `user`. */
  addFile(
    file: Pick<UploadedFile, "path" | "sha256">,
    options: SceneCommandOptions = {},
  ): Promise<CommandAck> {
    return this.sendCommand(
      { type: "addFile", path: file.path, sha256: file.sha256 },
      options.commandId,
      options.expiresAt,
    );
  }

  /** Uploads one file and adds it to the session: `storeFile`, then
   * `addFile`. Persist `commandId` first when a reload must not add it twice. */
  async uploadFile(
    body: UploadBody,
    options: UploadOptions,
  ): Promise<UploadResult> {
    const file = await this.storeFile(body, options);
    const ack = await this.addFile(file, options);
    return { file, ack };
  }

  /** Removes a file the user added (`removeFile`, a path under `uploads/`). */
  removeFile(
    path: string,
    options: SceneCommandOptions = {},
  ): Promise<CommandAck> {
    return this.sendCommand(
      { type: "removeFile", path },
      options.commandId,
      options.expiresAt,
    );
  }

  /** Reads one page of the session's current files, in byte order of path.
   * Pass the page's `nextCursor` back as `cursor` for the next one. */
  async listFiles(
    options: { cursor?: string; limit?: number } = {},
  ): Promise<FileList> {
    const url = new URL(this.fileUrl());
    if (options.cursor !== undefined)
      url.searchParams.set("cursor", options.cursor);
    if (options.limit !== undefined)
      url.searchParams.set("limit", String(options.limit));
    const response = await this.#opts.fetch(url.toString(), {
      headers: this.#headers(false),
    });
    if (!response.ok) await throwProtocolError(response, this.#opts.clock);
    return await parseResponse(response, parseFileList, "file list");
  }

  /**
   * Reads one file version's bytes: the current version, or the one with
   * `sha256`, or one half-open byte range of it. Returns the response (200
   * or 206) for the caller to stream; throws `PortalError` on a refusal
   * (`file-not-found`, `file-removed`, or a 416 `invalid-request`). Throws a
   * `RangeError` before any request for a range that is empty or inverted
   * (`end <= start`) or not of non-negative integers: no header can ask for
   * it, and the server would answer with the whole file.
   */
  async readFile(
    path: string,
    options: { sha256?: string; range?: ByteRange } = {},
  ): Promise<Response> {
    const headers = this.#headers(false);
    const range = options.range;
    if (
      range !== undefined &&
      !(
        Number.isSafeInteger(range.start) &&
        Number.isSafeInteger(range.end) &&
        range.start >= 0 &&
        range.end > range.start
      )
    )
      throw new RangeError("a byte range needs 0 <= start < end");
    if (options.range !== undefined)
      headers.set(
        "range",
        `bytes=${options.range.start}-${options.range.end - 1}`,
      );
    const response = await this.#opts.fetch(
      this.fileUrl(path, options.sha256),
      { headers },
    );
    if (!response.ok) await throwProtocolError(response, this.#opts.clock);
    return response;
  }

  steer(turnId: string, content: string | ContentBlock[]): Promise<CommandAck> {
    const blocks = Array.isArray(content) ? content : [textBlock(content)];
    return this.sendCommand({ type: "steer", turnId, content: blocks });
  }

  cancel(turnId: string): Promise<CommandAck> {
    return this.sendCommand({ type: "cancel", turnId });
  }

  /** Answers a pending elicitation `request` event. */
  respond(
    request: AgentEvent & { payload: RequestEvent },
    answer: { content?: string | ContentBlock[]; decision?: string },
  ): Promise<CommandAck> {
    const correlationId = request.correlationId;
    if (correlationId === undefined) {
      throw new Error("request event carries no correlationId");
    }
    const content =
      answer.content === undefined
        ? undefined
        : Array.isArray(answer.content)
          ? answer.content
          : [textBlock(answer.content)];
    const payload: CommandPayload = {
      type: "respond",
      correlationId,
    };
    if (content !== undefined) payload.content = content;
    if (answer.decision !== undefined) payload.decision = answer.decision;
    return this.sendCommand(payload);
  }

  /** Asks the agent to check an open block again now (`recheck`,
   * Portal.md "Blocks"). It carries no authority, so any party that may
   * send commands may send it; a block that is not open is refused
   * `409 unknown-block`. */
  recheck(blockId: string): Promise<CommandAck> {
    return this.sendCommand({ type: "recheck", blockId });
  }

  /** DELETE the session (idempotent server-side), then dispose. The local
   * teardown runs even when the DELETE fails, so a network error can't leak
   * the subscription. Public SDK API, exercised via instances in
   * conformance.ts and the prototype — the dead-code analyzer cannot
   * attribute those references to this member. */
  async close(): Promise<void> {
    try {
      await this.#opts.fetch(
        `${this.#opts.root}/sessions/${encodeURIComponent(this.id)}`,
        { method: "DELETE", headers: this.#headers(false) },
      );
    } finally {
      this.dispose();
    }
  }

  /** Tears down the subscription without touching the server. */
  dispose(): void {
    this.#disposed = true;
    this.#abort?.abort();
    this.#abort = undefined;
    this.#finishAll();
  }
}

/** Folds one turn event into the running prompt() outcome: canonical text
 * from messageEnd blocks, and the terminal turnEnd payload. */
function accumulateTurnOutcome(
  outcome: PromptAccumulator,
  event: AgentEvent,
): void {
  const payload = commandFromEventPayload(event.payload) ?? event.payload;
  if (payload.type === "messageEnd") {
    outcome.text += payload.content
      .filter(
        (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text",
      )
      .map((b) => b.text)
      .join("");
  }
  if (payload.type === "turnEnd") outcome.turnEnd = payload;
}
