/// <reference lib="dom" />
// The scene's side of a scene kit: a client for `window.scene`, the scene
// host's bootstrap (Portal.md, "Scene host requirements"). It runs in the
// scene, so it imports types only, besides the shared kit files.
//
// A scene that is one HTML document gets it from `sceneApp`, which adds it
// to the document as `window.kit`. A bundled scene imports `createKit` from
// `@5d-tech/agent-core/scene` and passes its contract (`sceneKitContract`).

import type { JsonObject, JsonValue } from "@portal-protocol/core/v1";
import { isRecord, readNumber, readString } from "../json.ts";
import { type FileAddedSource, retrySessionFiles } from "./file-retry.ts";
import { type Schema, schemaError } from "./schema.ts";
import {
  CHUNK_AT_BYTES,
  JOB_STATUSES,
  type JobStatus,
  KIT,
  Parts,
  splitUtf8,
  utf8Bytes,
} from "./wire.ts";

/** What the kit needs of `window.scene`. */
export type SceneHost = FileAddedSource & {
  onEvent(
    fn: (event: SceneEvent, replay: boolean) => void,
    options?: { transient?: boolean },
  ): void;
  onStatus(fn: (status: SceneStatus) => void): void;
  send(name: string, data: JsonValue): Promise<{ sequence: number }>;
};

/** A Portal event as a scene gets it; the kit reads its payload. */
export type SceneEvent = { sequence?: number; payload: JsonObject };

export type SceneStatus = {
  mode: "replay" | "readOnly" | "live";
  busy: boolean;
  visible?: boolean;
};

/** The schemas a scene checks its own sends and the agent's replies
 * against: the scene's half of the agent's contract. */
export type KitContract = {
  calls?: Record<string, { args?: Schema; result?: Schema }>;
  asks?: Record<string, { data?: Schema }>;
};

/** Background work the agent runs for the scene. */
export type Job = {
  id: string;
  label: string;
  status: JobStatus;
  error?: string;
};

export type SendOptions = {
  /** Only the newest send of a kind waits: a held send of the same kind is
   * dropped, and its promise rejects with `superseded`. `true` makes the
   * name the kind; a string names the kind itself (`save:<id>`, say). */
  latest?: boolean | string;
};

/** Answers one kind of the agent's requests. */
type RequestHandler = (
  data: JsonValue,
) => JsonValue | undefined | Promise<JsonValue | undefined>;

type PushListener = (data: JsonValue, replay: boolean) => void;

export type Kit = {
  /** Calls code in the agent; resolves with its return value. A call is
   * answered even while the model works. */
  call(
    name: string,
    args?: JsonValue,
    options?: SendOptions,
  ): Promise<JsonValue>;
  /** Gives the model input: a turn, after the current one if one runs.
   * Resolves once the agent accepted it. */
  ask(name: string, data?: JsonValue, options?: SendOptions): Promise<void>;
  /** Cancels background work by its id. */
  cancel(job: string): Promise<void>;
  /** `fn(data, replay)` for each push of this name. */
  on(name: string, fn: PushListener): () => void;
  /** `fn(event, replay)` for every durable event the scene gets. With
   * `{ transient: true }` it also gets live events that have no `sequence`
   * (a `textDelta`): the host may drop them, and a replay never has them.
   * A durable event reaches plain handlers before transient ones. */
  onEvent(
    fn: (event: SceneEvent, replay: boolean) => void,
    options?: { transient?: boolean },
  ): () => void;
  /** `fn(value, replay)` with the slot's value now and on each change. */
  slot(name: string, fn: PushListener): () => void;
  /** A slot's value now; undefined before the agent set it. */
  get(name: string): JsonValue | undefined;
  /** `fn(name, value, replay)` for a change to any slot. */
  onSlot(
    fn: (name: string, value: JsonValue, replay: boolean) => void,
  ): () => void;
  /** Every slot's value now, by name. */
  slots(): ReadonlyMap<string, JsonValue>;
  /** `fn(job, replay)` for each change to background work. */
  onJob(fn: (job: Job, replay: boolean) => void): () => void;
  /** Background work by id, as it is now. */
  jobs(): ReadonlyMap<string, Job>;
  /** `fn(data)` for each cue of this name, live only: a cue is never played
   * again on replay. */
  onCue(name: string, fn: (data: JsonValue) => void): () => void;
  /** `fn(busy)` when the agent's model starts or stops working. It turns
   * true only after `delayMs` (default 400) of work, so a short turn does
   * not flash a "thinking" sign. */
  onBusy(fn: (busy: boolean) => void, delayMs?: number): () => void;
  /** Answers the agent's requests of this name (`kit.request` in the
   * agent): the value returned, or the error thrown, goes back. Live
   * requests only: one seen in replay is history. */
  handle(name: string, fn: RequestHandler): () => void;
  /** The host's status now. */
  status(): SceneStatus;
};

/** One send in the outbox. */
type Send = {
  name: string;
  data: JsonValue;
  /** The kind only the newest of which waits, if any. */
  kind: string | undefined;
  /** True for a call: the agent drops a repeated id, so it is safe to send
   * again when delivery is uncertain. */
  call: boolean;
  accepted(): void;
  reject(error: Error): void;
};

/** A call waiting for its reply. */
type Waiter = {
  resolve(value: JsonValue): void;
  reject(error: Error): void;
  result: Schema | undefined;
};

/** A send the host refused for now: it waits and goes again. */
const WAIT_CODES = new Set([
  "not-ready-or-busy",
  "scene-not-connected",
  "not-visible",
  "turn-in-progress",
]);

const codeOf = (error: Error | string) =>
  error instanceof Error ? error.message : String(error);

/** Adds a listener to a set and returns its removal. */
function listen<T>(list: Set<T>, fn: T): () => void {
  list.add(fn);
  return () => list.delete(fn);
}

/** The set under `name` in a map of sets, made when missing. */
function setOf<T>(map: Map<string, Set<T>>, name: string): Set<T> {
  const found = map.get(name);
  if (found) return found;
  const made = new Set<T>();
  map.set(name, made);
  return made;
}

/** A job status as the wire carries it. */
const jobStatus = (value: JsonValue | undefined): JobStatus =>
  JOB_STATUSES.find((status) => status === value) ?? "running";

/** A kit over the scene host. */
/** How a kit is made, besides its contract. */
export type KitOptions = {
  /** Tries again the session files that fail to load in the document
   * (file-retry.ts). Default true, in a browser. */
  retryFiles?: boolean;
};

export function createKit(
  scene: SceneHost,
  contract: KitContract = {},
  options: KitOptions = {},
): Kit {
  // Only in a browser: a test or a server has no document.
  if (options.retryFiles !== false && "document" in globalThis)
    retrySessionFiles(globalThis.document, scene);
  const waiting = new Map<string, Waiter>();
  const pushes = new Map<string, Set<PushListener>>();
  const everything = new Set<(event: SceneEvent, replay: boolean) => void>();
  // Handlers that also get transient events (no `sequence`).
  const live = new Set<(event: SceneEvent, replay: boolean) => void>();
  const slots = new Map<string, { seq: number; value: JsonValue }>();
  const slotListeners = new Map<string, Set<PushListener>>();
  const anySlot = new Set<
    (name: string, value: JsonValue, replay: boolean) => void
  >();
  const jobs = new Map<string, Job>();
  const jobListeners = new Set<(job: Job, replay: boolean) => void>();
  const cues = new Map<string, Set<(data: JsonValue) => void>>();
  const seenCues = new Set<string>();
  const busyListeners = new Set<(busy: boolean) => void>();
  const handlers = new Map<string, RequestHandler>();
  let announced = false;
  const parts = new Parts();
  let status: SceneStatus = { mode: "replay", busy: true, visible: true };
  let receivedStatus = false;
  let count = 0;

  // The host takes one command at a time. After a refusal, pace the
  // backlog so retries stay below the bridge's 20 messages per second.
  const held: Send[] = [];
  let sending = false;
  let recovering = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  /** Sends the head when the scene can send and the previous attempt is done. */
  const flush = () => {
    // A late subscriber may have missed the live status. Let the host
    // decide until it posts another status. A live host may take calls while busy.
    if (
      sending ||
      retry !== undefined ||
      (receivedStatus && (status.mode !== "live" || status.visible === false))
    )
      return;
    const send = held.shift();
    if (send !== undefined) attempt(send);
  };

  /** Releases the host slot, with a pause while draining a refused backlog. */
  const finish = (delay = 100) => {
    sending = false;
    if (held.length === 0) recovering = false;
    if (!recovering) {
      flush();
      return;
    }
    retry = setTimeout(() => {
      retry = undefined;
      flush();
    }, delay);
  };

  /** Sends one command and keeps a retryable refusal at the head. */
  const attempt = (send: Send) => {
    sending = true;
    let delivery: ReturnType<SceneHost["send"]>;
    try {
      delivery = scene.send(send.name, send.data);
    } catch (error) {
      delivery = Promise.reject(error);
    }
    delivery.then(
      () => {
        send.accepted();
        finish();
      },
      (error: Error) => {
        const code = codeOf(error);
        if (
          WAIT_CODES.has(code) ||
          (code === "delivery-indeterminate" && send.call)
        ) {
          if (
            send.kind !== undefined &&
            held.some((other) => other.kind === send.kind)
          )
            send.reject(new Error("superseded"));
          else held.unshift(send);
          recovering = true;
          // A host can refuse without posting another status update.
          finish(500);
        } else {
          send.reject(new Error(code));
          finish();
        }
      },
    );
  };

  /** Adds a send to the outbox and replaces an older held send of its kind. */
  const enqueue = (send: Send) => {
    if (send.kind !== undefined) {
      const index = held.findIndex((other) => other.kind === send.kind);
      const [dropped] = index < 0 ? [] : held.splice(index, 1);
      dropped?.reject(new Error("superseded"));
    }
    held.push(send);
    flush();
  };

  const newId = () => {
    count += 1;
    return `${Date.now().toString(36)}-${count}-${Math.random().toString(36).slice(2, 8)}`;
  };

  /** Sends a call, in parts when it is too large for one command. */
  const sendCall = (
    name: string,
    id: string,
    args: JsonValue,
    options: SendOptions,
    reject: (error: Error) => void,
  ) => {
    const data = { id, args };
    const json = JSON.stringify({ name, data });
    const accepted = () => {};
    if (utf8Bytes(json) <= CHUNK_AT_BYTES) {
      enqueue({
        name,
        data,
        kind: kindOf(name, options),
        call: true,
        accepted,
        reject,
      });
      return;
    }
    const pieces = splitUtf8(json);
    for (const [index, part] of pieces.entries())
      enqueue({
        name: KIT.part,
        data: {
          id: `${id}.${index}`,
          args: { key: id, index, count: pieces.length, part },
        },
        kind: undefined,
        call: true,
        accepted,
        reject,
      });
  };

  /** One custom event, whole: the app's push or the kit's own. */
  const dispatch = (name: string, data: JsonValue, replay: boolean) => {
    switch (name) {
      case KIT.reply:
        return reply(data);
      case KIT.note:
        return;
      case KIT.request:
        if (!replay) void answer(data);
        return;
      case KIT.slot: {
        if (!isRecord(data)) return;
        const slot = readString(data.slot);
        const seq = readNumber(data.seq) ?? 0;
        const now = slot === undefined ? undefined : slots.get(slot);
        // A late or repeated update is dropped: the newest seq wins.
        if (slot === undefined || (now && now.seq >= seq)) return;
        const value = data.value ?? null;
        slots.set(slot, { seq, value });
        for (const fn of slotListeners.get(slot) ?? []) fn(value, replay);
        for (const fn of anySlot) fn(slot, value, replay);
        return;
      }
      case KIT.job: {
        const id = isRecord(data) ? readString(data.id) : undefined;
        if (!isRecord(data) || id === undefined) return;
        const job: Job = {
          id,
          label: readString(data.label) ?? "",
          status: jobStatus(data.status),
        };
        const error = readString(data.error);
        if (error !== undefined) job.error = error;
        jobs.set(id, job);
        for (const fn of jobListeners) fn(job, replay);
        return;
      }
      case KIT.patch:
        if (isRecord(data) && Array.isArray(data.ops))
          for (const op of data.ops) applyPatch(op);
        return;
      case KIT.cue: {
        const id = isRecord(data) ? readString(data.id) : undefined;
        if (replay || !isRecord(data) || id === undefined || seenCues.has(id))
          return;
        seenCues.add(id);
        for (const fn of cues.get(readString(data.name) ?? "") ?? [])
          fn(data.data ?? null);
        return;
      }
      case KIT.chunk: {
        if (!isRecord(data)) return;
        const whole = parts.add(
          readString(data.key) ?? "",
          readNumber(data.index) ?? -1,
          readNumber(data.count) ?? 0,
          readString(data.part) ?? "",
        );
        const event = whole === undefined ? undefined : parse(whole);
        const inner = isRecord(event) ? readString(event.name) : undefined;
        if (isRecord(event) && inner !== undefined)
          dispatch(inner, event.data ?? null, replay);
        return;
      }
      default:
        for (const fn of pushes.get(name) ?? []) fn(data, replay);
    }
  };

  /** Settles the call a reply answers. */
  const reply = (data: JsonValue) => {
    const id = isRecord(data) ? readString(data.id) : undefined;
    const wait = id === undefined ? undefined : waiting.get(id);
    if (!isRecord(data) || id === undefined || !wait) return;
    waiting.delete(id);
    if (data.ok !== true)
      return wait.reject(new Error(readString(data.error) ?? "failed"));
    const value = data.value ?? null;
    const wrong = schemaError(wait.result, value);
    if (wrong)
      return wait.reject(
        new Error(`the agent's reply is not as agreed: ${wrong}`),
      );
    wait.resolve(value);
  };

  // The delayed "thinking" sign.
  let busyDelay = 400;
  let shown = false;
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  const setBusy = (busy: boolean) => {
    clearTimeout(showTimer);
    showTimer = undefined;
    if (!busy) {
      if (shown) for (const fn of busyListeners) fn(false);
      shown = false;
      return;
    }
    showTimer = setTimeout(() => {
      shown = true;
      for (const fn of busyListeners) fn(true);
    }, busyDelay);
  };

  /** Runs the handler for one live request and sends its answer. */
  const answer = async (data: JsonValue) => {
    const id = isRecord(data) ? readString(data.id) : undefined;
    if (!isRecord(data) || id === undefined) return;
    const handler = handlers.get(readString(data.name) ?? "");
    let response: JsonObject;
    try {
      if (!handler) throw new Error(`the scene cannot ${String(data.name)}`);
      response = {
        id,
        ok: true,
        value: (await handler(data.data ?? null)) ?? null,
      };
    } catch (error) {
      response = {
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    await kit.call(KIT.respond, response).catch(() => undefined);
  };

  scene.onStatus((next) => {
    const wasBusy = status.busy;
    status = next;
    receivedStatus = true;
    // Once per load, the agent hears that the scene is mounted and live:
    // what it waits for before a request.
    if (next.mode === "live" && !announced) {
      announced = true;
      // A refusal here is the agent's bug; sending again would only repeat
      // it, so the scene says so once.
      kit
        .call(KIT.ready)
        .catch((error) =>
          console.error(`kit: the agent refused kit.ready: ${codeOf(error)}`),
        );
    }
    flush();
    if (wasBusy !== next.busy) setBusy(next.busy);
  });
  scene.onEvent(
    (event, replay) => {
      const transient = event.sequence === undefined;
      const p = event.payload;
      const name = readString(p.name);
      if (!transient && p.type === "custom" && name !== undefined)
        dispatch(name, p.data ?? null, replay);
      if (!transient) for (const fn of everything) fn(event, replay);
      for (const fn of live) fn(event, replay);
    },
    { transient: true },
  );

  const kit: Kit = {
    call(name, args = null, options = {}) {
      const schemas = contract.calls?.[name];
      const wrong = schemaError(schemas?.args, args);
      if (wrong) return Promise.reject(new Error(`${name}: ${wrong}`));
      const id = newId();
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject, result: schemas?.result });
        sendCall(name, id, args, options, (error) => {
          waiting.delete(id);
          reject(error);
        });
      });
    },
    ask(name, data = null, options = {}) {
      const wrong = schemaError(contract.asks?.[name]?.data, data);
      if (wrong) return Promise.reject(new Error(`${name}: ${wrong}`));
      if (utf8Bytes(JSON.stringify(data)) > CHUNK_AT_BYTES)
        return Promise.reject(new Error("too-large"));
      return new Promise((resolve, reject) =>
        enqueue({
          name,
          data,
          kind: kindOf(name, options),
          call: false,
          accepted: () => resolve(),
          reject,
        }),
      );
    },
    async cancel(job) {
      await kit.call(KIT.cancel, { job });
    },
    on: (name, fn) => listen(setOf(pushes, name), fn),
    onEvent: (fn, options) =>
      listen(options?.transient === true ? live : everything, fn),
    slot(name, fn) {
      const now = slots.get(name);
      if (now) fn(now.value, status.mode === "replay");
      return listen(setOf(slotListeners, name), fn);
    },
    get: (name) => slots.get(name)?.value,
    onSlot: (fn) => listen(anySlot, fn),
    slots: () => new Map([...slots].map(([name, slot]) => [name, slot.value])),
    onJob: (fn) => listen(jobListeners, fn),
    jobs: () => jobs,
    onCue: (name, fn) => listen(setOf(cues, name), fn),
    onBusy(fn, delayMs = 400) {
      busyDelay = delayMs;
      return listen(busyListeners, fn);
    },
    handle(name, fn) {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    status: () => status,
  };
  return kit;
}

/** The kind a send coalesces by, if any. */
function kindOf(name: string, options: SendOptions): string | undefined {
  if (options.latest === true) return name;
  if (options.latest === false || options.latest === undefined)
    return undefined;
  return options.latest;
}

/** Parses JSON text, or undefined. */
function parse(text: string): JsonValue | undefined {
  try {
    const value: JsonValue = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

/** Applies one patch to the page. A missing target is skipped. */
function applyPatch(op: JsonValue): void {
  const target = isRecord(op) ? readString(op.target) : undefined;
  const element = target === undefined ? null : document.getElementById(target);
  if (!isRecord(op) || !element) return;
  const html = readString(op.html) ?? "";
  switch (op.op) {
    case "fill":
      element.innerHTML = html;
      return;
    case "replace":
      element.outerHTML = html;
      return;
    case "append":
      element.insertAdjacentHTML("beforeend", html);
      return;
    case "prepend":
      element.insertAdjacentHTML("afterbegin", html);
      return;
    case "remove":
      element.remove();
      return;
    case "text":
      element.textContent = readString(op.text) ?? "";
      return;
    case "attr": {
      const name = readString(op.name);
      const value = readString(op.value);
      if (name === undefined) return;
      if (value === undefined) element.removeAttribute(name);
      else element.setAttribute(name, value);
      return;
    }
  }
}
