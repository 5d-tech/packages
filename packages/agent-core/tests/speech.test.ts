// Unit tests for the speech client: access comes only from the broker; the
// limits are read from the alias's request schema; a request is sent as it
// is and its WAV (or its JSON with word times) is read defensively; a
// request is sent again after a network fault, 429 and 5xx, and never after a
// refusal; a long text is cut at sentence ends and its clips are joined. No
// network and no waiting: the fetcher and the pause are functions.

import { expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@portal-protocol/core/v1";
import type { RuntimeModel } from "../src/runtime-info.ts";
import {
  joinWav,
  languageMeets,
  requestSpeech,
  SPEECH_ROUTE,
  type SpeechAccess,
  SpeechRequestError,
  speechAccessFrom,
  speechLimits,
  splitSpeechInput,
  voiceFor,
  wavFormat,
} from "../src/speech.ts";

const ACCESS: SpeechAccess = {
  url: "http://backend/api/tokens/v1",
  bearer: "tok-1",
};

const BODY: JsonObject = { model: "narrator", input: "Your build passed." };

/** A 16-bit PCM WAV file with `samples` frames of silence. */
function wav(
  samples: number,
  sampleRate = 24_000,
  channels = 1,
): Uint8Array<ArrayBuffer> {
  const length = samples * channels * 2;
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
  // Mark each sample with its place, so a join can be checked for order.
  for (let i = 0; i < samples * channels; i++)
    view.setInt16(44 + i * 2, i % 1000, true);
  return out;
}

/** One scripted answer of the fake broker. */
type Step =
  | { status: number; wav: Uint8Array<ArrayBuffer> }
  | { status: number; json: JsonValue; retryAfter?: string }
  | { fault: string };

/** What the fake broker saw of one request. */
type Seen = { url: string; authorization: string | null; body: string };

/** A fake broker that answers with `steps` in order, and records requests. */
function broker(steps: Step[]) {
  const seen: Seen[] = [];
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(url),
      authorization: headers.get("authorization"),
      body: String(init?.body),
    });
    const step = steps[seen.length - 1];
    if (!step) throw new Error("the fake broker has no more answers");
    if ("fault" in step) throw new TypeError(step.fault);
    if ("wav" in step)
      return new Response(step.wav, {
        status: step.status,
        headers: { "content-type": "audio/wav" },
      });
    const reply = new Headers({ "content-type": "application/json" });
    if (step.retryAfter) reply.set("retry-after", step.retryAfter);
    return new Response(JSON.stringify(step.json), {
      status: step.status,
      headers: reply,
    });
  };
  return { seen, fetcher };
}

/** Options with no real waiting; `pauses` records each wait asked for. */
function options(fetcher: ReturnType<typeof broker>["fetcher"]) {
  const pauses: number[] = [];
  return {
    pauses,
    options: {
      signal: new AbortController().signal,
      timeoutMs: 60_000,
      fetcher,
      pause: async (ms: number) => {
        pauses.push(ms);
      },
    },
  };
}

/** A broker error body. */
function refusal(type: string, message: string, param?: string): JsonValue {
  const error: JsonObject = { type, message };
  if (param) error.param = param;
  return { error };
}

/** A speech alias as `rt://info` reads it, with `properties` as its schema. */
function alias(
  properties: JsonObject,
  more: Partial<RuntimeModel> = {},
): RuntimeModel {
  return {
    type: "speech",
    available: true,
    id: "acme/speech-1",
    description: undefined,
    capabilities: [],
    contextWindow: undefined,
    maxTokens: undefined,
    temperature: undefined,
    reasoning: undefined,
    requestSchemas: {
      [SPEECH_ROUTE]: {
        type: "object",
        additionalProperties: false,
        properties,
      },
    },
    languages: undefined,
    voices: undefined,
    ...more,
  };
}

test("access comes only from TOKENS_URL and AGRT_AUTH_TOKEN", () => {
  expect(
    speechAccessFrom({ TOKENS_URL: "http://b/v1/", AGRT_AUTH_TOKEN: " t " }),
  ).toEqual({ url: "http://b/v1", bearer: "t" });
  expect(speechAccessFrom({ TOKENS_URL: "http://b/v1" })).toBeUndefined();
  expect(speechAccessFrom({ AGRT_AUTH_TOKEN: "t" })).toBeUndefined();
});

test("without access, a request says that speech needs the broker", async () => {
  const { options: o } = options(broker([]).fetcher);
  await expect(requestSpeech(undefined, BODY, o)).rejects.toThrow(
    /served only through the platform broker/,
  );
});

test("the limits are read from the alias's request schema", () => {
  const limits = speechLimits(
    alias(
      {
        model: { const: "narrator" },
        input: { type: "string", minLength: 1, maxLength: 2000 },
        voice: { enum: ["george", "aria", "klaus"], default: "george" },
        speed: { type: "number", minimum: 0.7, maximum: 1.2, default: 1 },
        timestamp_granularities: { type: "array" },
      },
      {
        voices: [
          { id: "george", name: "George", languages: ["en-GB"] },
          { id: "klaus", name: undefined, languages: ["de-DE"] },
        ],
      },
    ),
  );
  expect(limits).toEqual({
    maxInputChars: 2000,
    // The schema says which voices are valid; a voice with no facts still
    // has its id.
    voices: [
      { id: "george", name: "George", languages: ["en-GB"] },
      { id: "aria", name: undefined, languages: undefined },
      { id: "klaus", name: undefined, languages: ["de-DE"] },
    ],
    defaultVoice: "george",
    speed: { min: 0.7, max: 1.2 },
    instructions: false,
    timestamps: true,
  });
});

test("a schema with no voice field means the client cannot choose", () => {
  const limits = speechLimits(
    alias({
      input: { type: "string", maxLength: 200 },
      speed: { const: 1, default: 1 },
      instructions: { type: "string" },
    }),
  );
  expect(limits).toEqual({
    maxInputChars: 200,
    voices: undefined,
    defaultVoice: undefined,
    speed: undefined,
    instructions: true,
    timestamps: false,
  });
});

test("an alias with nothing to rely on has no limits", () => {
  const input = { type: "string", maxLength: 100 };
  // Not a speech alias, not available, no schema, and no input limit.
  expect(speechLimits(alias({ input }, { type: "image" }))).toBeUndefined();
  expect(speechLimits(alias({ input }, { available: false }))).toBeUndefined();
  expect(
    speechLimits(alias({ input }, { requestSchemas: {} })),
  ).toBeUndefined();
  expect(speechLimits(alias({ input: { type: "string" } }))).toBeUndefined();
  expect(speechLimits(alias({ input }))?.maxInputChars).toBe(100);
});

test("a language is met by itself and by its regions, never the reverse", () => {
  const cases: [string, string, boolean][] = [
    ["en", "en", true],
    ["en", "en-GB", true],
    ["EN", "en-gb", true],
    ["pt-BR", "pt-BR", true],
    ["pt-BR", "pt", false],
    ["pt-BR", "pt-PT", false],
    ["en", "eng", false],
    ["zh-Hant", "zh-Hant-TW", true],
  ];
  for (const [wanted, tag, met] of cases)
    expect([wanted, tag, languageMeets(wanted, tag)]).toEqual([
      wanted,
      tag,
      met,
    ]);
});

test("voiceFor names the first voice that speaks the language", () => {
  const limits = speechLimits(
    alias(
      {
        input: { type: "string", maxLength: 10 },
        voice: { enum: ["thalia", "aurelia", "elara"] },
      },
      {
        voices: [
          { id: "thalia", name: undefined, languages: ["en"] },
          { id: "aurelia", name: undefined, languages: ["de"] },
          { id: "elara", name: undefined, languages: ["de"] },
        ],
      },
    ),
  );
  if (!limits) throw new Error("expected limits");
  expect(voiceFor(limits, "de")).toBe("aurelia");
  // No voice for the language: send no `voice`.
  expect(voiceFor(limits, "ja")).toBeUndefined();
});

test("a request is sent as it is, and its WAV is read with its format", async () => {
  const { seen, fetcher } = broker([
    { status: 200, wav: wav(48_000, 24_000, 2) },
  ]);
  const { options: o } = options(fetcher);
  const made = await requestSpeech(ACCESS, BODY, o);
  expect(seen).toEqual([
    {
      url: "http://backend/api/tokens/v1/audio/speech",
      authorization: "Bearer tok-1",
      body: JSON.stringify(BODY),
    },
  ]);
  // The rate and the channels are the model's, read from the header.
  expect(made.format).toEqual({
    sampleRate: 24_000,
    channels: 2,
    bitsPerSample: 16,
    pcm: true,
    seconds: 2,
  });
  expect(made.words).toBeUndefined();
  expect(made.wav.byteLength).toBe(44 + 48_000 * 4);
});

test("an answer with word times is read from JSON", async () => {
  const file = wav(2400);
  const { fetcher } = broker([
    {
      status: 200,
      json: {
        media_type: "audio/wav",
        audio: Buffer.from(file).toString("base64"),
        words: [
          { text: "Your", start: 0, end: 0.21 },
          { text: "build", start: 0.24, end: 0.55 },
          { text: "no end", start: 0.6 },
          "not a word",
        ],
      },
    },
  ]);
  const { options: o } = options(fetcher);
  const made = await requestSpeech(
    ACCESS,
    { ...BODY, timestamp_granularities: ["word"] },
    o,
  );
  expect(made.wav).toEqual(file);
  expect(made.format.seconds).toBeCloseTo(0.1);
  // A word that is not whole is left out.
  expect(made.words).toEqual([
    { text: "Your", start: 0, end: 0.21 },
    { text: "build", start: 0.24, end: 0.55 },
  ]);
});

test("audio that is not WAV is an error, and is not asked for again", async () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0, 0, 0, 0, 0]);
  const first = broker([{ status: 200, wav: mp3 }]);
  await expect(
    requestSpeech(ACCESS, BODY, options(first.fetcher).options),
  ).rejects.toThrow(/not WAV/);
  expect(first.seen).toHaveLength(1);

  const second = broker([{ status: 200, json: { words: [] } }]);
  await expect(
    requestSpeech(ACCESS, BODY, options(second.fetcher).options),
  ).rejects.toThrow(/no audio/);
  expect(second.seen).toHaveLength(1);
});

test("a refusal throws at once, with the broker's type and field", async () => {
  const { seen, fetcher } = broker([
    {
      status: 400,
      json: refusal(
        "invalid_request_error",
        "voice: not one of the allowed values",
        "voice",
      ),
    },
  ]);
  const { options: o, pauses } = options(fetcher);
  const error = await requestSpeech(ACCESS, BODY, o).catch((e: Error) => e);
  expect(error).toBeInstanceOf(SpeechRequestError);
  if (!(error instanceof SpeechRequestError)) return;
  expect([error.status, error.type, error.param]).toEqual([
    400,
    "invalid_request_error",
    "voice",
  ]);
  expect(error.message).toContain("field voice");
  expect(error.message).not.toContain("tok-1");
  expect(seen).toHaveLength(1);
  expect(pauses).toEqual([]);
});

test("a request is sent again after a network fault, 429 and 5xx", async () => {
  const file = wav(10);
  for (const first of [
    { fault: "connection reset" },
    { status: 429, json: refusal("rate_limit", "slow down"), retryAfter: "3" },
    { status: 502, json: refusal("upstream_error", "the provider failed") },
    { status: 504, json: refusal("upstream_timeout", "too slow") },
  ] satisfies Step[]) {
    const { seen, fetcher } = broker([first, { status: 200, wav: file }]);
    const { options: o, pauses } = options(fetcher);
    const made = await requestSpeech(ACCESS, BODY, o);
    expect(made.wav).toEqual(file);
    expect(seen).toHaveLength(2);
    // The same body both times.
    expect(seen[1]?.body).toBe(seen[0]?.body);
    // Retry-After is obeyed when the broker names one.
    expect(pauses).toEqual(["retryAfter" in first ? 3000 : 1000]);
  }
});

test("after two retries the last fault is thrown", async () => {
  const fail: Step = {
    status: 502,
    json: refusal("upstream_error", "the provider failed"),
  };
  const { seen, fetcher } = broker([
    fail,
    fail,
    fail,
    { status: 200, wav: wav(1) },
  ]);
  const error = await requestSpeech(
    ACCESS,
    BODY,
    options(fetcher).options,
  ).catch((e: Error) => e);
  expect(error).toBeInstanceOf(SpeechRequestError);
  expect(seen).toHaveLength(3);

  const net = broker([{ fault: "a" }, { fault: "b" }, { fault: "c" }]);
  await expect(
    requestSpeech(ACCESS, BODY, options(net.fetcher).options),
  ).rejects.toThrow("c");
  expect(net.seen).toHaveLength(3);
});

test("a caller's abort ends the request, and is not a fault to retry", async () => {
  const controller = new AbortController();
  const seen: number[] = [];
  const fetcher = async () => {
    seen.push(1);
    controller.abort(new Error("the turn ended"));
    throw new TypeError("aborted");
  };
  const pauses: number[] = [];
  await expect(
    requestSpeech(ACCESS, BODY, {
      signal: controller.signal,
      timeoutMs: 60_000,
      fetcher,
      pause: async (ms) => {
        pauses.push(ms);
      },
    }),
  ).rejects.toThrow();
  expect(seen).toHaveLength(1);
  // It ends at once: it does not wait as it does before another attempt.
  expect(pauses).toEqual([]);
});

/** A small generator, so a failure can be run again from its seed. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

test("splitSpeechInput keeps the text whole and each part inside the limit", () => {
  const seed = Number(process.env.SPEECH_SPLIT_SEED ?? Date.now() % 1_000_000);
  const next = random(seed);
  const pieces = [
    "Hello",
    "world",
    "😀",
    "こんにちは",
    ".",
    "!",
    "?",
    "。",
    " ",
    "\n",
    "a",
    "supercalifragilistic",
  ];
  for (let round = 0; round < 300; round++) {
    let text = "";
    const count = Math.floor(next() * 40);
    for (let i = 0; i < count; i++)
      text += pieces[Math.floor(next() * pieces.length)] ?? "";
    const max = 1 + Math.floor(next() * 30);
    const parts = splitSpeechInput(text, max);
    const where = `SPEECH_SPLIT_SEED=${seed} round ${round} max ${max}`;
    // Nothing added, nothing removed.
    expect([where, parts.join("")]).toEqual([where, text]);
    for (const part of parts) {
      expect([where, [...part].length <= max]).toEqual([where, true]);
      expect([where, part.length > 0]).toEqual([where, true]);
    }
  }
});

test("splitSpeechInput cuts after a sentence where it can", () => {
  expect(splitSpeechInput("One. Two. Three.", 10)).toEqual([
    "One. Two. ",
    "Three.",
  ]);
  // A sentence over the limit is cut after a word, and a word over it anywhere.
  expect(splitSpeechInput("alpha beta gamma", 11)).toEqual([
    "alpha beta ",
    "gamma",
  ]);
  expect(splitSpeechInput("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
  // The limit counts code points, so an emoji is one.
  expect(splitSpeechInput("😀😀😀", 2)).toEqual(["😀😀", "😀"]);
  // Three code points fit a limit of three, though they are five UTF-16 units.
  expect(splitSpeechInput("😀 😀", 3)).toEqual(["😀 😀"]);
  expect(splitSpeechInput("Short.", 100)).toEqual(["Short."]);
  expect(splitSpeechInput("", 100)).toEqual([]);
});

test("joinWav makes one file of clips with the same format", () => {
  const joined = joinWav([wav(100), wav(50), wav(25)]);
  expect(wavFormat(joined)).toEqual({
    sampleRate: 24_000,
    channels: 1,
    bitsPerSample: 16,
    pcm: true,
    seconds: 175 / 24_000,
  });
  // The samples are in order: each clip starts again at 0.
  const view = new DataView(joined.buffer);
  expect(view.getInt16(44 + 99 * 2, true)).toBe(99);
  expect(view.getInt16(44 + 100 * 2, true)).toBe(0);
  expect(view.getInt16(44 + 150 * 2, true)).toBe(0);
  expect(view.getInt16(44 + 174 * 2, true)).toBe(24);
});

test("joinWav refuses clips that differ, and names the one", () => {
  expect(() => joinWav([wav(10), wav(10, 44_100)])).toThrow(/clip 2/);
  expect(() => joinWav([wav(10), wav(10, 24_000, 2)])).toThrow(/clip 2/);
  expect(() => joinWav([wav(10), new Uint8Array(20)])).toThrow(
    /clip 2 is not a WAV file/,
  );
  expect(() => joinWav([])).toThrow(/no clips/);
});

test("wavFormat reads a file with a chunk before the format", () => {
  const plain = wav(10);
  // A LIST chunk of odd size, with its pad byte, between the header and fmt.
  const list = new Uint8Array([0x4c, 0x49, 0x53, 0x54, 3, 0, 0, 0, 1, 2, 3, 0]);
  const file = new Uint8Array(plain.length + list.length);
  file.set(plain.subarray(0, 12), 0);
  file.set(list, 12);
  file.set(plain.subarray(12), 12 + list.length);
  expect(wavFormat(file)?.sampleRate).toBe(24_000);
  expect(wavFormat(new Uint8Array([1, 2, 3]))).toBeUndefined();
});
