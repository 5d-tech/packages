// Gateway-specific media discovery and translation behind the runtime's image and WAV contracts.
import { imageSize } from "image-size";
import { z } from "zod";
import type { CallContext, JsonRecord, ModelDescriptor } from "./contracts";
import { boundedText } from "./http";
import { sniffMedia } from "./web-fetch";

const ObjectValue = z.record(z.string(), z.json());
const Parameter = z.object({
  type: z.string(),
  values: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
});
const MediaCatalog = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        type: z.string().optional(),
        modalities: z
          .object({ input: z.array(z.string()), output: z.array(z.string()) })
          .optional(),
        architecture: z
          .object({
            input_modalities: z.array(z.string()),
            output_modalities: z.array(z.string()),
          })
          .optional(),
        supported_parameters: z
          .union([
            z.record(z.string(), Parameter),
            z.array(z.string()).transform(() => ({})),
          ])
          .optional(),
        output_modalities: z
          .array(
            z.object({
              type: z.string(),
              supported_parameters: z.record(z.string(), Parameter).optional(),
            }),
          )
          .optional(),
      }),
    )
    .max(10_000),
});
export type GatewaySend = (
  path: string,
  signal: AbortSignal,
  body?: JsonRecord | FormData,
  headers?: Record<string, string>,
) => Promise<Response>;
export const IMAGE_DATA_PATTERN =
  "^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$";

/** Validates canonical base64 before allocating decoded media. */
export function decodeBase64(value: string, limit: number): Buffer {
  if (
    value.length > Math.ceil(limit / 3) * 4 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)
  )
    throw new Error("Invalid media encoding");
  const bytes = Buffer.from(value, "base64");
  if (
    !bytes.length ||
    bytes.length > limit ||
    bytes.toString("base64") !== value
  )
    throw new Error("Invalid media encoding");
  return bytes;
}
/** Decodes only inline supported image bytes; external URLs can never reach a provider. */
export function inlineImage(value: string) {
  if (!new RegExp(IMAGE_DATA_PATTERN, "u").test(value))
    throw new Error("Only inline images are supported");
  const comma = value.indexOf(",");
  const mimeType = value.slice(5, value.indexOf(";"));
  const bytes = decodeBase64(value.slice(comma + 1), 1024 * 1024);
  if (sniffMedia(bytes) !== mimeType)
    throw new Error("Image content type mismatch");
  imageSize(bytes);
  return { bytes, mimeType };
}
/** Builds bounded image controls only from published provider capability facts. */
function imageDescriptor(
  id: string,
  edit: boolean,
  parameters: Record<string, z.infer<typeof Parameter>> = {},
): ModelDescriptor {
  const properties: JsonRecord = {
    model: { type: "string" },
    prompt: { type: "string", minLength: 1, maxLength: 4000 },
    n: {
      type: "integer",
      minimum: 1,
      maximum: Math.max(1, Math.min(4, Math.floor(parameters.n?.max ?? 1))),
      default: 1,
    },
    response_format: {
      type: "string",
      enum: ["b64_json"],
      default: "b64_json",
    },
  };
  for (const [name, allowed] of Object.entries({
    output_format: ["png", "jpeg", "webp"],
    quality: ["auto", "low", "medium", "high"],
    background: ["auto", "opaque", "transparent"],
  })) {
    const values = parameters[name]?.values?.filter((value) =>
      allowed.includes(value),
    );
    if (values?.length)
      properties[name] = {
        type: "string",
        enum: values,
        description:
          name === "background"
            ? "Transparent output requires PNG or WebP."
            : `Provider-supported ${name}.`,
      };
  }
  if (properties.output_format) {
    const format = ObjectValue.parse(properties.output_format);
    const values = z.array(z.string()).parse(format.enum);
    format.default = values.includes("png") ? "png" : (values[0] ?? "png");
    properties.output_format = format;
  }
  if (properties.background && !properties.output_format) {
    const background = ObjectValue.parse(properties.background);
    background.enum = z
      .array(z.string())
      .parse(background.enum)
      .filter((value) => value !== "transparent");
    properties.background = background;
  }
  for (const name of ["resolution", "aspect_ratio"]) {
    const values = parameters[name]?.values?.slice(0, 128);
    if (values?.length)
      properties[name] = {
        type: "string",
        enum: values,
        description:
          name === "resolution"
            ? "Provider resolution tier; actual pixel dimensions are reported in the response."
            : "Provider output aspect ratio; actual pixel dimensions are reported in the response.",
      };
  }
  const schema: JsonRecord = {
    type: "object",
    required: ["model", "prompt"],
    properties,
    additionalProperties: false,
  };
  const requestSchemas: NonNullable<ModelDescriptor["requestSchemas"]> = {
    "images/generations": schema,
  };
  if (edit)
    requestSchemas["images/edits"] = {
      ...schema,
      required: ["model", "prompt", "images"],
      properties: {
        ...properties,
        images: {
          type: "array",
          minItems: 1,
          maxItems: Math.max(
            1,
            Math.min(16, Math.floor(parameters.input_references?.max ?? 1)),
          ),
          description:
            "Inline PNG, JPEG or WebP images, each at most 1 MiB decoded; 2 MiB total request limit. No remote URLs.",
          items: {
            type: "object",
            properties: {
              image_url: { type: "string", pattern: IMAGE_DATA_PATTERN },
            },
            required: ["image_url"],
            additionalProperties: false,
          },
        },
      },
    };
  return {
    id,
    type: "image",
    capabilities: edit ? ["edit"] : [],
    requestSchemas,
  };
}
/** Advertises a deterministic voice and WAV output, with unsupported controls omitted. */
function speechDescriptor(
  id: string,
  voices: string[],
  instructions = false,
  speed?: z.infer<typeof Parameter>,
): ModelDescriptor {
  const properties: JsonRecord = {
    model: { type: "string" },
    input: { type: "string", minLength: 1, maxLength: 500 },
    voice: { type: "string", enum: voices, default: voices[0] ?? "" },
    speed: {
      type: "number",
      minimum: Math.min(1, Math.max(0.25, speed?.min ?? 1)),
      maximum: Math.max(1, Math.min(4, speed?.max ?? 1)),
      default: 1,
    },
    response_format: { type: "string", enum: ["wav"], default: "wav" },
  };
  if (instructions)
    properties.instructions = { type: "string", maxLength: 1000 };
  return {
    id,
    type: "speech",
    capabilities: instructions ? ["instructions"] : [],
    voices: voices.map((voice) => ({ id: voice })),
    requestSchemas: {
      "audio/speech": {
        type: "object",
        required: ["model", "input"],
        additionalProperties: false,
        properties,
      },
    },
  };
}
/** Checks the required PCM16 WAV contract without transforming or trusting the response MIME. */
export function validateWav(bytes: Buffer): void {
  if (
    bytes.length < 44 ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.subarray(0, 4).toString() !== "RIFF" ||
    bytes.subarray(8, 12).toString() !== "WAVE"
  )
    throw new Error("Invalid WAV response");
  let format = false;
  let data = false;
  let blockAlign = 0;
  let offset = 12;
  for (let chunks = 0; offset + 8 <= bytes.length && chunks < 256; chunks++) {
    const size = bytes.readUInt32LE(offset + 4);
    const kind = bytes.subarray(offset, offset + 4).toString();
    if (offset + 8 + size > bytes.length)
      throw new Error("Truncated WAV response");
    if (kind === "fmt ") {
      if (
        size < 16 ||
        bytes.readUInt16LE(offset + 8) !== 1 ||
        bytes.readUInt16LE(offset + 22) !== 16 ||
        !bytes.readUInt16LE(offset + 10) ||
        !bytes.readUInt32LE(offset + 12)
      )
        throw new Error("WAV must be PCM16");
      blockAlign = bytes.readUInt16LE(offset + 10) * 2;
      if (
        bytes.readUInt16LE(offset + 20) !== blockAlign ||
        bytes.readUInt32LE(offset + 16) !==
          bytes.readUInt32LE(offset + 12) * blockAlign
      )
        throw new Error("Invalid PCM16 layout");
      format = true;
    }
    if (kind === "data" && size > 0) {
      if (!format || size % blockAlign !== 0)
        throw new Error("Invalid PCM16 data");
      data = true;
    }
    offset += 8 + size + (size % 2);
  }
  if (!format || !data || offset !== bytes.length)
    throw new Error("Incomplete WAV response");
}
/** Discovers media separately so unsupported modalities never masquerade as chat models. */
export function gatewayMedia(kind: "openrouter" | "vercel", send: GatewaySend) {
  const descriptors = new Map<string, ModelDescriptor>();
  /** Reads public provider metadata with a fixed byte ceiling. */
  async function catalogPath(path: string, context: CallContext) {
    const response = await send(path, context.signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Media catalog unavailable");
    }
    return MediaCatalog.parse(
      JSON.parse(await boundedText(response, 8 * 1024 * 1024)),
    ).data;
  }
  return {
    async catalog(
      context: CallContext,
      requested?: ReadonlySet<ModelDescriptor["type"]>,
    ): Promise<ModelDescriptor[]> {
      const result: ModelDescriptor[] = [];
      if (kind === "openrouter") {
        const [images, speech] = await Promise.all([
          !requested || requested.has("image")
            ? catalogPath("images/models", context)
            : [],
          !requested || requested.has("speech")
            ? catalogPath("audio/speech/models", context)
            : [],
        ]);
        for (const model of images) {
          const params = z
            .record(z.string(), Parameter)
            .parse(model.supported_parameters ?? {});
          if ((params.input_references?.min ?? 0) > 0) continue;
          if (
            params.output_format?.values &&
            !params.output_format.values.some((format) =>
              ["png", "jpeg", "webp"].includes(format),
            )
          )
            continue;
          result.push(
            imageDescriptor(
              model.id,
              (params.input_references?.max ?? 0) >= 1,
              params,
            ),
          );
        }
        for (const model of speech) {
          const params = model.output_modalities?.find(
            (entry) => entry.type === "speech",
          )?.supported_parameters;
          const voices = params?.voice?.values?.slice(0, 256);
          if (
            !params?.response_format?.values?.includes("wav") ||
            !voices?.length
          )
            continue;
          result.push(
            speechDescriptor(
              model.id,
              voices,
              !!params.instructions,
              params.speed,
            ),
          );
        }
      } else {
        for (const model of await catalogPath("models", context)) {
          if (
            model.type === "image" ||
            model.modalities?.output.includes("image")
          )
            result.push(
              imageDescriptor(
                model.id,
                model.modalities?.input.includes("image") ?? false,
              ),
            );
          if (model.type === "speech") {
            if (model.id.startsWith("openai/"))
              result.push(speechDescriptor(model.id, ["alloy"]));
            else if (
              model.id.startsWith("google/gemini-") &&
              model.id.includes("tts")
            )
              result.push(speechDescriptor(model.id, ["Kore"], true));
            else if (model.id.startsWith("microsoft/mai-voice-"))
              result.push(speechDescriptor(model.id, ["en-US-Harper"]));
          }
        }
      }
      descriptors.clear();
      for (const descriptor of result)
        descriptors.set(`${descriptor.type}:${descriptor.id}`, descriptor);
      return result;
    },
    async request(
      context: CallContext,
      route: string,
      input: JsonRecord,
    ): Promise<Response> {
      const model = z.string().parse(input.model);
      const speech = route === "audio/speech";
      const descriptor = descriptors.get(
        `${speech ? "speech" : "image"}:${model}`,
      );
      if (!descriptor?.requestSchemas?.[route])
        throw new Error("Unsupported media model route");
      let response: Response;
      if (speech) {
        const voice = z
          .string()
          .parse(input.voice ?? descriptor.voices?.[0]?.id);
        const speechBody: JsonRecord =
          kind === "vercel"
            ? { text: input.input ?? "", voice, outputFormat: "wav" }
            : {
                model,
                input: input.input ?? "",
                voice,
                response_format: "wav",
              };
        if (input.instructions) speechBody.instructions = input.instructions;
        if (kind === "openrouter" && input.speed !== undefined)
          speechBody.speed = input.speed;
        if (kind === "vercel") {
          response = await send(
            "/v4/ai/speech-model",
            context.signal,
            speechBody,
            {
              "ai-gateway-protocol-version": "0.0.1",
              "ai-speech-model-specification-version": "4",
              "ai-model-id": model,
            },
          );
          if (!response.ok) return safeUpstreamError(response);
          const parsed = z
            .object({
              audio: z.string(),
              warnings: z.array(z.json()).optional(),
            })
            .parse(JSON.parse(await boundedText(response, 16 * 1024 * 1024)));
          if (parsed.warnings?.length)
            throw new Error("Gateway did not honor speech options");
          const bytes = decodeBase64(parsed.audio, 10 * 1024 * 1024);
          validateWav(bytes);
          return new Response(Uint8Array.from(bytes), {
            headers: { "content-type": "audio/wav" },
          });
        }
        response = await send(route, context.signal, speechBody);
        if (!response.ok) return safeUpstreamError(response);
        const bytes = await boundedBytes(response, 10 * 1024 * 1024);
        validateWav(bytes);
        return new Response(Uint8Array.from(bytes), {
          headers: { "content-type": "audio/wav" },
        });
      }
      const body: JsonRecord = { ...input, response_format: "b64_json" };
      if (input.background === "transparent" && input.output_format === "jpeg")
        throw new Error("Transparent JPEG is invalid");
      if (kind === "openrouter") {
        if (body.images) {
          body.input_references = z
            .array(z.object({ image_url: z.string() }))
            .parse(body.images)
            .map((entry) => ({
              type: "image_url",
              image_url: { url: entry.image_url },
            }));
          delete body.images;
        }
        response = await send("images", context.signal, body);
      } else if (route === "images/edits") {
        const form = new FormData();
        for (const [name, value] of Object.entries(body))
          if (name !== "images") form.set(name, String(value));
        for (const entry of z
          .array(z.object({ image_url: z.string() }))
          .parse(body.images)) {
          const image = inlineImage(entry.image_url);
          form.append(
            "image[]",
            new Blob([Uint8Array.from(image.bytes)], { type: image.mimeType }),
            "image",
          );
        }
        response = await send(route, context.signal, form);
      } else response = await send(route, context.signal, body);
      if (!response.ok) return safeUpstreamError(response);
      const parsed = z
        .object({
          created: z.number().optional(),
          data: z
            .array(z.object({ b64_json: z.string() }))
            .min(1)
            .max(4),
          usage: ObjectValue.optional(),
        })
        .parse(JSON.parse(await boundedText(response, 24 * 1024 * 1024)));
      if (parsed.data.length !== (input.n ?? 1))
        throw new Error("Image provider returned an unexpected image count");
      const facts = parsed.data.map((entry) => {
        const bytes = decodeBase64(entry.b64_json, 16 * 1024 * 1024);
        const mime = sniffMedia(bytes);
        if (!mime || !["image/png", "image/jpeg", "image/webp"].includes(mime))
          throw new Error("Unsupported generated image type");
        const size = imageSize(bytes);
        return {
          size: `${size.width}x${size.height}`,
          output_format: mime.slice(6),
        };
      });
      const first = facts[0];
      if (
        !first ||
        facts.some(
          (fact) =>
            fact.size !== first.size ||
            fact.output_format !== first.output_format,
        )
      )
        throw new Error(
          "Image provider returned inconsistent output formats or sizes",
        );
      if (input.output_format && first.output_format !== input.output_format)
        throw new Error("Image provider did not honor output format");
      const result: JsonRecord = {
        created: parsed.created ?? Math.floor(Date.now() / 1000),
        data: parsed.data,
        ...first,
      };
      if (parsed.usage) result.usage = parsed.usage;
      return Response.json(result);
    },
  };
}
/** Returns a fixed upstream error without prompts or provider response details. */
async function safeUpstreamError(response: Response): Promise<Response> {
  await response.body?.cancel();
  return Response.json(
    {
      error: {
        type: "upstream_error",
        message: "Media provider request failed",
      },
    },
    { status: response.status === 429 ? 429 : 502 },
  );
}
/** Reads binary responses without decoding or allocating an unbounded array buffer. */
export async function boundedBytes(
  response: Response,
  limit: number,
): Promise<Buffer> {
  if (!response.body) throw new Error("Empty media response");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > limit) throw new Error("Media response exceeds byte limit");
      parts.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(parts, size);
}
