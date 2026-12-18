// The image routes of the model broker (axe/specs/ModelBroker.md, "Image
// routes"): `POST $PIC_TOKENS_URL/images/generations` makes images from a text
// prompt, and `POST $PIC_TOKENS_URL/images/edits` makes them from a prompt and
// input images. The agent names one of its `image` model aliases; which
// fields and values the broker accepts for it is in the alias's request
// schemas in `rt://info` (`RuntimeModel.requestSchemas`).
//
// An image request costs money and can take minutes. So every request has an
// `Idempotency-Key`: the broker makes the images once for a key, and a
// request that is sent again with the same key and body gets the same images
// without a second charge. `requestImages` uses that to send a request again
// after a network fault, while the broker still works on it (409), when it
// is rate limited (429) and after a server error.
//
// Image models are served only through the broker: there is no direct mode on
// a developer's machine, so `imageAccessFrom` is undefined there and
// `requestImages` says so. Every field of the answer is read, never asserted.

import { Buffer } from "node:buffer";
import {
  type JsonObject,
  type JsonValue,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { isRecord, readString } from "./json.ts";
import { brokerFault, type ModelFetcher } from "./model.ts";
import { picAccessFrom } from "./pic-env.ts";

/** Where the broker is (`PIC_TOKENS_URL`, without a last `/`), and the bearer. */
export interface ImageAccess {
  url: string;
  bearer: string;
}

/** The broker's image routes, as paths under `PIC_TOKENS_URL`. They are also the
 * keys of an alias's request schemas in `rt://info`. */
export const IMAGE_ROUTES = {
  generations: "images/generations",
  edits: "images/edits",
} as const;

/** One of the broker's image routes. */
export type ImageRoute = (typeof IMAGE_ROUTES)[keyof typeof IMAGE_ROUTES];

/** One image request. */
export interface ImageRequest {
  route: ImageRoute;
  /** The JSON body: `model` (one of the agent's `image` aliases), `prompt`,
   * and other fields of the alias's request schema for the route. */
  body: JsonObject;
  /** The request's `Idempotency-Key`: 1 to 255 visible ASCII characters.
   * Give the same key only to the same route and body. */
  idempotencyKey: string;
}

/** One image the broker made. */
export interface MadeImage {
  bytes: Uint8Array;
  /** `image/png`, `image/jpeg`, `image/webp` or `image/gif`, read from the
   * bytes; `application/octet-stream` when they are none of these. */
  mediaType: string;
}

/** What one image request produced. */
export interface MadeImages {
  /** At least one image, and at most the `n` that was asked for. */
  images: MadeImage[];
  /** The size the broker made, as `<W>x<H>`. It can differ from the size
   * that was asked for. Undefined when the broker sent none, or sent text
   * that is not a size. */
  size: string | undefined;
  /** The whole response body without the image bytes, for fields this
   * reader does not know. */
  raw: JsonObject;
}

/** How one image request is sent. */
export interface ImageRequestOptions {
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
 * The broker refused or failed an image request. `status` and `type` are the
 * broker's (ModelBroker.md, "Errors"), and `param` is the request field at
 * fault, when the error is about one. The message can be told to the user or
 * the model; it never has the bearer.
 */
export class ImageRequestError extends Error {
  override readonly name = "ImageRequestError";

  constructor(
    message: string,
    readonly status: number,
    readonly type: string | undefined,
    readonly param: string | undefined,
  ) {
    super(message);
  }
}

/** How many times a request is sent again after a fault (a network fault,
 * 429 or 5xx). A wait for a request in progress (409) is not counted. */
const FAULT_RETRIES = 2;
/** The wait before a request is sent again after a fault. */
const FAULT_PAUSE_MS = 2_000;
/** The wait while the broker works on the request, when it names none. */
const IN_PROGRESS_PAUSE_MS = 5_000;
/** The longest wait the broker's `Retry-After` can ask for. */
const MAX_PAUSE_MS = 30_000;

/**
 * Resolves image access from the environment: the broker when PIC_TOKENS_URL and
 * PIC_AUTH_TOKEN are set (a sandbox), else undefined. The token is passed
 * through as it is and never inspected or logged.
 */
export function imageAccessFrom(
  env: Record<string, string | undefined>,
): ImageAccess | undefined {
  const { tokensUrl, bearer } = picAccessFrom(env);
  if (!tokensUrl || !bearer) return undefined;
  return { url: tokensUrl.replace(/\/$/u, ""), bearer };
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
): ImageRequestError {
  const { message, type, param } = brokerFault("image", status, body);
  return new ImageRequestError(message, status, type, param);
}

/** The media type of an image, from its first bytes. */
export function imageMediaType(bytes: Uint8Array): string {
  const starts = (...signature: number[]) =>
    signature.every((byte, index) => bytes[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  const riff = starts(0x52, 0x49, 0x46, 0x46);
  const webp = [0x57, 0x45, 0x42, 0x50].every(
    (byte, index) => bytes[index + 8] === byte,
  );
  if (riff && webp) return "image/webp";
  return "application/octet-stream";
}

/**
 * The broker's `size`, when it has the form `<W>x<H>`. A caller can put the
 * size in text that a model reads, so any other text is dropped; `raw` still
 * has what the broker sent.
 */
function madeSize(value: JsonValue | undefined): string | undefined {
  const size = readString(value);
  return size !== undefined && /^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/u.test(size)
    ? size
    : undefined;
}

/** Reads a response body into images, keeping each item that has bytes. */
function readImages(body: JsonObject): MadeImages {
  const data = Array.isArray(body.data) ? body.data : [];
  const images = data.flatMap((item): MadeImage[] => {
    const encoded = isRecord(item) ? readString(item.b64_json) : undefined;
    if (!encoded) return [];
    const bytes = new Uint8Array(Buffer.from(encoded, "base64"));
    return bytes.byteLength === 0
      ? []
      : [{ bytes, mediaType: imageMediaType(bytes) }];
  });
  if (images.length === 0)
    throw new Error("the image model answered with no image");
  const { data: _images, ...rest } = body;
  return { images, size: madeSize(body.size), raw: rest };
}

/**
 * Sends one image request and reads the images. It is sent again, with the
 * same key and body, after a network fault, while the broker still works on
 * it, when the broker is rate limited and after a server error; the broker
 * makes the images once for the key. A refusal (a field the alias's request
 * schema does not allow, a safety check, an alias that cannot edit) throws
 * an `ImageRequestError` at once. Any other fault throws an Error whose
 * message the user or the model can be told.
 */
export async function requestImages(
  access: ImageAccess | undefined,
  request: ImageRequest,
  options: ImageRequestOptions,
): Promise<MadeImages> {
  if (!access)
    throw new Error(
      "image models are served only through the platform broker, and PIC_TOKENS_URL and PIC_AUTH_TOKEN are not set",
    );
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([options.signal, deadline]);
  const pause = options.pause ?? timerPause;
  const late = () =>
    new Error(
      `the image model did not answer within ${options.timeoutMs / 1000} seconds`,
    );
  // One request is one route, one key and one body, each time it is sent.
  // They are read here, once: a caller that changes its request object while
  // this call waits cannot make the request differ from its first attempt,
  // which the broker would refuse as another request with the same key.
  const url = `${access.url}/${request.route}`;
  const key = request.idempotencyKey;
  const sent = JSON.stringify(request.body);
  let faults = 0;
  for (;;) {
    let response: Response;
    let text: string;
    try {
      response = await (options.fetcher ?? fetch)(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${access.bearer}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: sent,
        signal,
      });
      // The body is part of the exchange. An answer with images is large,
      // and a connection that fails while it is read is a network fault
      // like one that fails before the headers.
      text = await response.text();
    } catch (error) {
      if (options.signal.aborted) throw error;
      if (deadline.aborted) throw late();
      // A network fault: the broker may have the request, or may have made
      // the images already. The key makes it safe to send again.
      faults += 1;
      if (faults > FAULT_RETRIES) throw error;
      await pause(FAULT_PAUSE_MS, signal).catch(() => undefined);
      if (options.signal.aborted) throw options.signal.reason;
      if (deadline.aborted) throw late();
      continue;
    }
    // What the body says is not a network fault: a body that is not JSON,
    // or has no image, is not sent again.
    const body = parseJsonText(text);
    if (response.ok) {
      if (!isRecord(body))
        throw new Error(
          "the image model answered with a body that is not JSON",
        );
      return readImages(body);
    }
    const inProgress = response.status === 409;
    const again =
      inProgress || response.status === 429 || response.status >= 500;
    if (!again) throw faultOf(response.status, body);
    if (!inProgress) {
      faults += 1;
      if (faults > FAULT_RETRIES) throw faultOf(response.status, body);
    }
    const wait = retryAfterMs(
      response,
      inProgress ? IN_PROGRESS_PAUSE_MS : FAULT_PAUSE_MS,
    );
    await pause(wait, signal).catch(() => undefined);
    if (options.signal.aborted) throw options.signal.reason;
    if (deadline.aborted) throw late();
  }
}
