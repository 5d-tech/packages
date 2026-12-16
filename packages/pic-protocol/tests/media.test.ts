// Broker media contracts, gateway translation and restart-safe image replay without billable requests.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { JsonRecord, ModelProvider } from "../src/contracts";
import { fileGenerationStore } from "../src/generations";
import { gatewayMedia, validateWav } from "../src/media";
import { createRuntime } from "../src/runtime";
import { fileRuntimeStore } from "../src/state";
import { identity } from "./adapter-support";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkX8AAAAASUVORK5CYII=";

test("OpenRouter publishes and forwards catalog-backed image controls and speech speed", async () => {
  const calls: JsonRecord[] = [];
  const media = gatewayMedia("openrouter", async (path, _signal, body) => {
    if (!body)
      return Response.json({
        data:
          path === "images/models"
            ? [
                {
                  id: "image",
                  supported_parameters: {
                    n: { type: "range", min: 1, max: 6 },
                    input_references: { type: "range", min: 0, max: 14 },
                    resolution: { type: "enum", values: ["1K", "2K"] },
                    aspect_ratio: { type: "enum", values: ["1:1", "16:9"] },
                  },
                },
              ]
            : [
                {
                  id: "speech",
                  output_modalities: [
                    {
                      type: "speech",
                      supported_parameters: {
                        voice: { type: "enum", values: ["a", "b"] },
                        response_format: { type: "enum", values: ["wav"] },
                        speed: { type: "range", min: 0.5, max: 2 },
                      },
                    },
                  ],
                },
              ],
      });
    const parsed = z.record(z.string(), z.json()).parse(body);
    calls.push(parsed);
    return path === "images"
      ? Response.json({ data: [{ b64_json: png }, { b64_json: png }] })
      : new Response(wav());
  });
  const context = {
    signal: AbortSignal.timeout(5000),
    requestId: "expanded-media",
  };
  const models = await media.catalog(context);
  const image = models.find((model) => model.type === "image");
  expect(image?.requestSchemas?.["images/generations"]).toMatchObject({
    properties: {
      n: { maximum: 4 },
      resolution: { enum: ["1K", "2K"] },
      aspect_ratio: { enum: ["1:1", "16:9"] },
    },
  });
  expect(image?.requestSchemas?.["images/edits"]).toMatchObject({
    properties: { images: { maxItems: 14 } },
  });
  expect(
    models.find((model) => model.type === "speech")?.requestSchemas?.[
      "audio/speech"
    ],
  ).toMatchObject({ properties: { speed: { minimum: 0.5, maximum: 2 } } });
  const response = await media.request(context, "images/edits", {
    model: "image",
    prompt: "combine",
    n: 2,
    resolution: "2K",
    aspect_ratio: "1:1",
    images: [
      { image_url: `data:image/png;base64,${png}` },
      { image_url: `data:image/png;base64,${png}` },
    ],
  });
  expect(await response.json()).toMatchObject({
    data: [{ b64_json: png }, { b64_json: png }],
  });
  expect(calls[0]).toMatchObject({
    n: 2,
    resolution: "2K",
    aspect_ratio: "1:1",
  });
  expect(z.array(z.json()).parse(calls[0]?.input_references).length).toBe(2);
  await media.request(context, "audio/speech", {
    model: "speech",
    input: "hello",
    speed: 1.5,
  });
  expect(calls[1]?.speed).toBe(1.5);
});
/** Produces a small valid PCM16 WAV fixture. */
function wav() {
  const bytes = Buffer.alloc(46);
  bytes.write("RIFF");
  bytes.writeUInt32LE(38, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24000, 24);
  bytes.writeUInt32LE(48000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(2, 40);
  return bytes;
}
/** Constructs a JSON broker request with an optional run-scoped replay key. */
function request(token: string, route: string, body: JsonRecord, key?: string) {
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });
  if (key) headers.set("Idempotency-Key", key);
  return new Request(`http://runtime/tokens/${route}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

test("OpenRouter images and speech translate to the documented endpoints", async () => {
  const calls: { path: string; body: JsonRecord }[] = [];
  const media = gatewayMedia("openrouter", async (path, _signal, body) => {
    if (!body)
      return Response.json({
        data:
          path === "images/models"
            ? [
                {
                  id: "vendor/image",
                  supported_parameters: {
                    input_references: { type: "range", min: 0, max: 1 },
                  },
                },
              ]
            : [
                {
                  id: "vendor/speech",
                  output_modalities: [
                    {
                      type: "speech",
                      supported_parameters: {
                        voice: { type: "enum", values: ["voice-a"] },
                        response_format: { type: "enum", values: ["wav"] },
                      },
                    },
                  ],
                },
              ],
      });
    const parsed = z.record(z.string(), z.json()).parse(body);
    calls.push({ path, body: parsed });
    return path === "images"
      ? Response.json({ data: [{ b64_json: png }] })
      : new Response(wav());
  });
  const context = { signal: AbortSignal.timeout(5000), requestId: "media" };
  const models = await media.catalog(context);
  expect(models.map((model) => model.type)).toEqual(["image", "speech"]);
  const image = await media.request(context, "images/edits", {
    model: "vendor/image",
    prompt: "edit",
    images: [{ image_url: `data:image/png;base64,${png}` }],
  });
  expect(await image.json()).toMatchObject({
    size: "1x1",
    output_format: "png",
    data: [{ b64_json: png }],
  });
  expect(calls[0]?.body.input_references).toEqual([
    { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
  ]);
  const speech = await media.request(context, "audio/speech", {
    model: "vendor/speech",
    input: "Hello",
  });
  expect(speech.headers.get("content-type")).toBe("audio/wav");
  expect(calls[1]?.body.voice).toBe("voice-a");
  expect(Buffer.from(await speech.arrayBuffer())).toEqual(wav());
});

test("Vercel speech uses the gateway model header and rejects ignored options", async () => {
  let warnings: object[] = [];
  const media = gatewayMedia("vercel", async (path, _signal, body, headers) => {
    if (!body)
      return Response.json({ data: [{ id: "openai/tts-1", type: "speech" }] });
    expect(path).toBe("/v4/ai/speech-model");
    expect(headers?.["ai-model-id"]).toBe("openai/tts-1");
    expect(body).toMatchObject({
      text: "Hello",
      voice: "alloy",
      outputFormat: "wav",
    });
    return Response.json({ audio: wav().toString("base64"), warnings });
  });
  const context = { signal: AbortSignal.timeout(5000), requestId: "media" };
  await media.catalog(context);
  expect(
    (
      await media.request(context, "audio/speech", {
        model: "openai/tts-1",
        input: "Hello",
      })
    ).ok,
  ).toBe(true);
  warnings = [{ type: "unsupported-setting" }];
  await expect(
    media.request(context, "audio/speech", {
      model: "openai/tts-1",
      input: "Hello",
    }),
  ).rejects.toThrow("honor");
  const invalid = wav();
  invalid.writeUInt16LE(3, 20);
  expect(() => validateWav(invalid)).toThrow("PCM16");
});

test("image schemas, multipart translation and idempotency survive restart and block remote image URLs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "media-runtime-"));
  let calls = 0;
  const media = gatewayMedia("openrouter", async (path, _signal, body) => {
    if (!body)
      return Response.json({
        data:
          path === "images/models"
            ? [
                {
                  id: "vendor/image",
                  supported_parameters: {
                    input_references: { type: "range", min: 0, max: 1 },
                  },
                },
              ]
            : [],
      });
    calls++;
    return Response.json({ data: [{ b64_json: png }] });
  });
  const models = await media.catalog({
    signal: AbortSignal.timeout(5000),
    requestId: "catalog",
  });
  const image = models[0];
  if (!image) throw new Error("Missing fixture model");
  const provider: ModelProvider = {
    catalog: media.catalog,
    request: media.request,
  };
  /** Reconstructs handlers and stores without reusing in-memory replay state. */
  function runtime() {
    return createRuntime({
      runtimeVersion: "2026-12-12",
      store: fileRuntimeStore(join(directory, "runs")),
      generations: fileGenerationStore(join(directory, "images")),
      models: new Map([["gateway", provider]]),
    });
  }
  try {
    const host = runtime();
    const run = await host.control.launch({
      ...identity,
      grants: [],
      aliases: { art: { provider: "gateway", type: "image", model: image } },
    });
    const body = { model: "art", prompt: "hello" };
    const first = await host.fetch(
      request(run.token, "images/generations", body, "key"),
    );
    const output = await first.json();
    expect(output.size).toBe("1x1");
    expect(
      await (
        await runtime().fetch(
          request(
            run.token,
            "images/generations",
            { prompt: "hello", model: "art" },
            "key",
          ),
        )
      ).json(),
    ).toEqual(output);
    expect(calls).toBe(1);
    expect(
      (
        await host.fetch(
          request(
            run.token,
            "images/generations",
            { ...body, prompt: "changed" },
            "key",
          ),
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await host.fetch(
          request(run.token, "images/generations", {
            ...body,
            model: "foreign",
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await host.fetch(
          request(run.token, "images/edits", {
            ...body,
            images: [{ image_url: "http://169.254.169.254/" }],
          }),
        )
      ).status,
    ).toBe(400);
    expect(calls).toBe(1);
    const form = new FormData();
    form.set("model", "art");
    form.set("prompt", "edit");
    form.set("n", "1");
    form.set(
      "image",
      new Blob([Buffer.from(png, "base64")], { type: "image/png" }),
      "input.png",
    );
    const edited = await host.fetch(
      new Request("http://runtime/tokens/images/edits", {
        method: "POST",
        headers: {
          authorization: `Bearer ${run.token}`,
          "Idempotency-Key": "edit",
        },
        body: form,
      }),
    );
    expect(edited.status).toBe(200);
    expect(calls).toBe(2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent generation claims admit one operation and preserve failed outcomes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "image-claims-"));
  try {
    const store = fileGenerationStore(directory);
    const racing = await Promise.all([
      store.claim("race", "key", "digest"),
      fileGenerationStore(directory).claim("race", "key", "digest"),
    ]);
    expect(racing.map((entry) => entry.kind).sort()).toEqual([
      "pending",
      "started",
    ]);
    const first = await store.claim("run", "key", "digest");
    expect(first.kind).toBe("started");
    expect(
      (await fileGenerationStore(directory).claim("run", "key", "digest")).kind,
    ).toBe("pending");
    expect((await store.claim("run", "key", "changed")).kind).toBe("conflict");
    await store.finish("run", "key", "digest", {
      status: 502,
      body: '{"error":{"type":"upstream_error"}}',
    });
    expect(
      await fileGenerationStore(directory).claim("run", "key", "digest"),
    ).toMatchObject({ kind: "complete", status: 502 });
    expect((await store.claim("another-run", "key", "digest")).kind).toBe(
      "started",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
