// The speech route of the model broker (axe/specs/ModelBroker.md, "The
// speech route"): `POST $PIC_TOKENS_URL/audio/speech` speaks a text. The agent
// names one of its `speech` model aliases; which fields and values the broker
// accepts for it is in the alias's request schema in `rt://info`
// (`RuntimeModel.requestSchemas["audio/speech"]`), and `speechLimits` reads
// that schema into plain limits.
//
// The answer is always a WAV file with 16-bit PCM. Its sample rate and its
// number of channels are the model's, so this module reads them from the
// file's header and never assumes them.
//
// One request has a limit on its text. `splitSpeechInput` cuts a longer text
// into parts at sentence ends, and `joinWav` makes one file of their clips.
//
// The route has no Idempotency-Key: a request made again is fast and costs
// little. So `requestSpeech` sends a request again after a network fault,
// when the broker is rate limited (429) and after a server error, and never
// after a refusal.
//
// Speech models are served only through the broker: there is no direct mode
// on a developer's machine, so `speechAccessFrom` is undefined there and
// `requestSpeech` says so. Every field of the answer is read, never asserted.

import { Buffer } from "node:buffer";
import {
  type JsonObject,
  type JsonValue,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { isRecord, readNumber, readString } from "./json.ts";
import { brokerFault, type ModelFetcher } from "./model.ts";
import { picAccessFrom } from "./pic-env.ts";
import type { RuntimeModel, RuntimeVoice } from "./runtime-info.ts";

/** Where the broker is (`PIC_TOKENS_URL`, without a last `/`), and the bearer. */
export interface SpeechAccess {
  url: string;
  bearer: string;
}

/** The broker's speech route, as a path under `PIC_TOKENS_URL`. It is also the
 * key of an alias's request schema in `rt://info`. */
export const SPEECH_ROUTE = "audio/speech";

/** What a `speech` alias takes, read from its request schema. */
export interface SpeechLimits {
  /** The longest `input` of one request, in Unicode code points. */
  maxInputChars: number;
  /** The voices a request can name, with what the host knows of each.
   * Undefined when the client cannot choose: a request then has the model's
   * voice. */
  voices: RuntimeVoice[] | undefined;
  /** The voice of a request without `voice`, when the host names it. */
  defaultVoice: string | undefined;
  /** The range of `speed`. Undefined when the model has no speed control. */
  speed: { min: number; max: number } | undefined;
  /** True when a request can have `instructions`. */
  instructions: boolean;
  /** True when a request can ask for the time of each word. */
  timestamps: boolean;
}

/** The format of a WAV file, from its header. */
export interface WavFormat {
  /** Samples a second. */
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  /** True for integer PCM (format tag 1), which the broker always sends. */
  pcm: boolean;
  /** How long the audio is. */
  seconds: number;
}

/** One spoken word and when it is said, in seconds from the start. */
export interface SpokenWord {
  text: string;
  start: number;
  end: number;
}

/** What one speech request produced. */
export interface MadeSpeech {
  /** The WAV file. */
  wav: Uint8Array;
  format: WavFormat;
  /** The time of each word, when the request asked for it. */
  words: SpokenWord[] | undefined;
}

/** How one speech request is sent. */
export interface SpeechRequestOptions {
  signal: AbortSignal;
  /** Our own deadline for the whole request, with every time it is sent
   * again. */
  timeoutMs: number;
  fetcher?: ModelFetcher;
  /** Waits before the request is sent again; tests pass one that does not
   * wait. Default: a timer that the signal ends. */
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * The broker refused or failed a speech request. `status` and `type` are the
 * broker's (ModelBroker.md, "Errors"), and `param` is the request field at
 * fault, when the error is about one. The message can be told to the user or
 * the model; it never has the bearer.
 */
export class SpeechRequestError extends Error {
  override readonly name = "SpeechRequestError";

  constructor(
    message: string,
    readonly status: number,
    readonly type: string | undefined,
    readonly param: string | undefined,
  ) {
    super(message);
  }
}

/** How many times a request is sent again after a fault. */
const FAULT_RETRIES = 2;
/** The wait before a request is sent again after a fault. */
const FAULT_PAUSE_MS = 1_000;
/** The longest wait the broker's `Retry-After` can ask for. */
const MAX_PAUSE_MS = 30_000;

/**
 * Resolves speech access from the environment: the broker when PIC_TOKENS_URL and
 * PIC_AUTH_TOKEN are set (a sandbox), else undefined. The token is passed
 * through as it is and never inspected or logged.
 */
export function speechAccessFrom(
  env: Record<string, string | undefined>,
): SpeechAccess | undefined {
  const { tokensUrl, bearer } = picAccessFrom(env);
  if (!tokensUrl || !bearer) return undefined;
  return { url: tokensUrl.replace(/\/$/u, ""), bearer };
}

/**
 * Reads the limits of a `speech` alias from its request schema. Undefined
 * when the alias is not an available speech alias, or has no schema for the
 * route, or its schema states no input limit: the caller then knows nothing
 * it can rely on.
 */
export function speechLimits(model: RuntimeModel): SpeechLimits | undefined {
  if (model.type !== "speech" || !model.available) return undefined;
  const schema = model.requestSchemas[SPEECH_ROUTE];
  const properties =
    schema && isRecord(schema.properties) ? schema.properties : undefined;
  if (!properties) return undefined;
  const field = (name: string): JsonObject | undefined => {
    const value = properties[name];
    return isRecord(value) ? value : undefined;
  };
  const maxInputChars = readNumber(field("input")?.maxLength);
  if (maxInputChars === undefined || maxInputChars < 1) return undefined;

  const voice = field("voice");
  const ids = Array.isArray(voice?.enum)
    ? voice.enum.flatMap((id) => readString(id) ?? [])
    : undefined;
  // The schema says which voices are valid; the alias's `voices` say more
  // about each. A voice the host gave no facts for still has its id.
  const facts = new Map((model.voices ?? []).map((v) => [v.id, v]));
  const voices = ids?.map(
    (id): RuntimeVoice =>
      facts.get(id) ?? { id, name: undefined, languages: undefined },
  );

  const speed = field("speed");
  const min = readNumber(speed?.minimum);
  const max = readNumber(speed?.maximum);
  return {
    maxInputChars,
    voices,
    defaultVoice: voices ? readString(voice?.default) : undefined,
    speed:
      min !== undefined && max !== undefined && min < max
        ? { min, max }
        : undefined,
    instructions: field("instructions") !== undefined,
    timestamps: field("timestamp_granularities") !== undefined,
  };
}

/**
 * True when a language tag meets a wanted language: it equals it, or begins
 * with it followed by `-`, compared without case (RFC 4647 basic filtering,
 * as file-format.md §5.1 says for `languages`). So `en` is met by `en-GB`,
 * and `pt-BR` is met by `pt-BR` and not by `pt`.
 */
export function languageMeets(wanted: string, tag: string): boolean {
  const range = wanted.toLowerCase();
  const have = tag.toLowerCase();
  return have === range || have.startsWith(`${range}-`);
}

/**
 * The first voice that speaks `language`, or undefined. With undefined, send
 * no `voice`: the request then has the alias's default voice, or the model's.
 */
export function voiceFor(
  limits: SpeechLimits,
  language: string,
): string | undefined {
  return limits.voices?.find((voice) =>
    (voice.languages ?? []).some((tag) => languageMeets(language, tag)),
  )?.id;
}

/** How many Unicode code points a text has, as the input limit counts. */
function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/** Cuts a text into pieces of at most `max` code points, at any place. */
function hardCut(text: string, max: number): string[] {
  const pieces: string[] = [];
  let piece = "";
  let length = 0;
  for (const char of text) {
    if (length === max) {
      pieces.push(piece);
      piece = "";
      length = 0;
    }
    piece += char;
    length += 1;
  }
  if (piece) pieces.push(piece);
  return pieces;
}

/** Packs units, in order, into parts of at most `max` code points. A unit
 * longer than `max` goes to `split`. */
function pack(
  units: string[],
  max: number,
  split: (unit: string) => string[],
): string[] {
  const parts: string[] = [];
  let part = "";
  let length = 0;
  const flush = () => {
    if (part) parts.push(part);
    part = "";
    length = 0;
  };
  for (const unit of units) {
    const size = codePoints(unit);
    if (size > max) {
      flush();
      // The last piece of a long unit can still take what comes after it.
      const pieces = split(unit);
      const last = pieces.pop() ?? "";
      parts.push(...pieces);
      part = last;
      length = codePoints(last);
      continue;
    }
    if (length + size > max) flush();
    part += unit;
    length += size;
  }
  flush();
  return parts;
}

/**
 * Cuts a text into parts of at most `maxChars` code points each, for one
 * speech request each. It cuts after a sentence where it can, then after a
 * word, then anywhere. The parts joined are the text, with nothing added or
 * removed, and no part is empty.
 */
export function splitSpeechInput(text: string, maxChars: number): string[] {
  const max = Math.max(1, Math.floor(maxChars));
  if (codePoints(text) <= max) return text ? [text] : [];
  // A sentence: text up to its end mark, with the space after it.
  const sentences = text.match(
    /[^.!?。！？\n]*[.!?。！？\n]+\s*|[^.!?。！？\n]+/gu,
  );
  const words = (sentence: string) =>
    pack(sentence.match(/\S+\s*|\s+/gu) ?? [sentence], max, (word) =>
      hardCut(word, max),
    );
  return pack(sentences ?? [text], max, words);
}

/** Reads four bytes as ASCII text. */
function tag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

/** The `fmt ` facts and the `data` chunk of a WAV file. */
interface WavParts {
  format: WavFormat;
  /** The audio samples, as the file has them. */
  data: Uint8Array;
}

/** Reads a WAV file's chunks. Undefined when the bytes are not a WAV file
 * with a format and audio. */
function wavParts(bytes: Uint8Array): WavParts | undefined {
  if (bytes.length < 12 || tag(bytes, 0) !== "RIFF" || tag(bytes, 8) !== "WAVE")
    return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let format:
    | { pcm: boolean; channels: number; sampleRate: number; bits: number }
    | undefined;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = tag(bytes, offset);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt " && offset + 24 <= bytes.length) {
      format = {
        pcm: view.getUint16(offset + 8, true) === 1,
        channels: view.getUint16(offset + 10, true),
        sampleRate: view.getUint32(offset + 12, true),
        bits: view.getUint16(offset + 22, true),
      };
    }
    if (id === "data" && format) {
      const frame = format.channels * (format.bits / 8);
      if (frame <= 0 || format.sampleRate <= 0) return undefined;
      const start = offset + 8;
      // A writer that did not know the length can state one that is too long.
      const length = Math.min(size, bytes.length - start);
      return {
        format: {
          sampleRate: format.sampleRate,
          channels: format.channels,
          bitsPerSample: format.bits,
          pcm: format.pcm,
          seconds: length / (format.sampleRate * frame),
        },
        data: bytes.subarray(start, start + length),
      };
    }
    // A chunk of odd size has one pad byte after it.
    offset += 8 + size + (size % 2);
  }
  return undefined;
}

/** The format of a WAV file, or undefined when the bytes are not one. */
export function wavFormat(bytes: Uint8Array): WavFormat | undefined {
  return wavParts(bytes)?.format;
}

/**
 * Makes one WAV file of several, in order. Every file must be 16-bit PCM
 * with the same sample rate and the same number of channels, as the clips of
 * one alias are. Throws an Error that names the first file that differs.
 */
export function joinWav(files: readonly Uint8Array[]): Uint8Array {
  const parts = files.map((file, index) => {
    const read = wavParts(file);
    if (!read) throw new Error(`clip ${index + 1} is not a WAV file`);
    return read;
  });
  const first = parts[0];
  if (!first) throw new Error("no clips to join");
  const { sampleRate, channels, bitsPerSample, pcm } = first.format;
  if (!pcm || bitsPerSample !== 16) throw new Error("clip 1 is not 16-bit PCM");
  parts.forEach((part, index) => {
    const f = part.format;
    const same =
      f.pcm &&
      f.bitsPerSample === 16 &&
      f.sampleRate === sampleRate &&
      f.channels === channels;
    if (!same)
      throw new Error(
        `clip ${index + 1} has another format than clip 1; convert the clips to one sample rate and one number of channels first`,
      );
  });
  const length = parts.reduce((sum, part) => sum + part.data.length, 0);
  const out = new Uint8Array(44 + length);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++)
      view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + length, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, length, true);
  let offset = 44;
  for (const part of parts) {
    out.set(part.data, offset);
    offset += part.data.length;
  }
  return out;
}

/** Waits `ms`, or rejects as soon as `signal` aborts. */
function timerPause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The wait a response asks for in `Retry-After` (seconds), bounded; or
 * `fallback` when it names none. */
function retryAfterMs(response: Response, fallback: number): number {
  const seconds = Number(response.headers.get("retry-after") ?? "");
  if (!Number.isFinite(seconds) || seconds <= 0) return fallback;
  return Math.min(seconds * 1000, MAX_PAUSE_MS);
}

/** The error for a non-OK answer: the broker's own message, type and field
 * when the body is an OpenAI-shaped error, else the generic HTTP message. */
function faultOf(
  status: number,
  body: JsonValue | undefined,
): SpeechRequestError {
  const { message, type, param } = brokerFault("speech", status, body);
  return new SpeechRequestError(message, status, type, param);
}

/** Reads the words of a timestamps answer, keeping each that is whole. */
function readWords(value: JsonValue | undefined): SpokenWord[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): SpokenWord[] => {
    if (!isRecord(item)) return [];
    const text = readString(item.text);
    const start = readNumber(item.start);
    const end = readNumber(item.end);
    return text !== undefined && start !== undefined && end !== undefined
      ? [{ text, start, end }]
      : [];
  });
}

/** Checks that the bytes are a WAV file, and reads its format. */
function madeSpeech(wav: Uint8Array, words: SpokenWord[] | undefined) {
  const format = wavFormat(wav);
  if (!format)
    throw new Error("the speech model answered with audio that is not WAV");
  return { wav, format, words } satisfies MadeSpeech;
}

/** Reads an OK answer: a WAV body, or JSON with the WAV and the words. */
function readSpeech(response: Response, bytes: Uint8Array): MadeSpeech {
  const type = response.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/json"))
    return madeSpeech(bytes, undefined);
  const body = parseJsonText(new TextDecoder().decode(bytes));
  const audio = isRecord(body) ? readString(body.audio) : undefined;
  if (!isRecord(body) || !audio)
    throw new Error("the speech model answered with no audio");
  return madeSpeech(
    new Uint8Array(Buffer.from(audio, "base64")),
    readWords(body.words),
  );
}

/**
 * Sends one speech request and reads the audio. `body` has `model` (one of
 * the agent's `speech` aliases), `input`, and other fields of the alias's
 * request schema. With `timestamp_granularities`, the answer also has the
 * time of each word.
 *
 * The request is sent again after a network fault, when the broker is rate
 * limited and after a server error. A refusal (a field the alias's request
 * schema does not allow, an input over the limit) throws a
 * `SpeechRequestError` at once. Any other fault throws an Error whose message
 * the user or the model can be told.
 */
export async function requestSpeech(
  access: SpeechAccess | undefined,
  body: JsonObject,
  options: SpeechRequestOptions,
): Promise<MadeSpeech> {
  if (!access)
    throw new Error(
      "speech models are served only through the platform broker, and PIC_TOKENS_URL and PIC_AUTH_TOKEN are not set",
    );
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([options.signal, deadline]);
  const pause = options.pause ?? timerPause;
  const late = () =>
    new Error(
      `the speech model did not answer within ${options.timeoutMs / 1000} seconds`,
    );
  // Read once: a caller that changes its body while this call waits cannot
  // make a later attempt differ from the first.
  const sent = JSON.stringify(body);
  let faults = 0;
  for (;;) {
    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await (options.fetcher ?? fetch)(
        `${access.url}/${SPEECH_ROUTE}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${access.bearer}`,
            "content-type": "application/json",
          },
          body: sent,
          signal,
        },
      );
      // The body is part of the exchange: a connection that fails while the
      // audio is read is a network fault like one that fails before it.
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (deadline.aborted) throw late();
      faults += 1;
      if (faults > FAULT_RETRIES) throw error;
      await pause(FAULT_PAUSE_MS, signal).catch(() => undefined);
      if (options.signal.aborted) throw options.signal.reason;
      if (deadline.aborted) throw late();
      continue;
    }
    // What the body says is not a network fault: audio that is not WAV is
    // not asked for again.
    if (response.ok) return readSpeech(response, bytes);
    const fault = faultOf(
      response.status,
      parseJsonText(new TextDecoder().decode(bytes)),
    );
    const again = response.status === 429 || response.status >= 500;
    faults += 1;
    if (!again || faults > FAULT_RETRIES) throw fault;
    await pause(retryAfterMs(response, FAULT_PAUSE_MS), signal).catch(
      () => undefined,
    );
    if (options.signal.aborted) throw options.signal.reason;
    if (deadline.aborted) throw late();
  }
}
