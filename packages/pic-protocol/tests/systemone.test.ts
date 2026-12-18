// Pins all four model types and exercises System One validation with the existing conformance vectors.
import { expect, test } from "bun:test";
import { z } from "zod";
import vectors from "../../../vendor/protocols/axe/specs/request-schema-vectors.json";
import { openAICompatibleModels } from "../src/providers";
import { createRuntime } from "../src/runtime";
import { ephemeralRuntimeStore } from "../src/state";
import { systemOneDescriptor } from "../src/systemone";
import { identity } from "./adapter-support";

test("OpenRouter discovers all Axe model types and routes typed decisions without chat emulation", async () => {
  const requests: {
    path: string;
    body: Record<string, z.core.util.JSONType>;
  }[] = [];
  const provider = openAICompatibleModels({
    baseUrl: "https://openrouter.ai/api/v1",
    gateway: "openrouter",
    credential: { resolve: async () => "host-secret" },
    fetch: Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer host-secret",
        );
        expect(init?.redirect).toBe("error");
        if (init?.method === "POST") {
          requests.push({
            path: url.pathname,
            body: z
              .record(z.string(), z.json())
              .parse(JSON.parse(String(init.body))),
          });
          return Response.json({
            model: "fixture-decision",
            answers: { ready: { type: "noul", noul: 0.9 } },
          });
        }
        if (url.search)
          return Response.json({
            data: [
              {
                id: "typesafe/fixture",
                architecture: {
                  input_modalities: ["text", "image", "audio", "video", "file"],
                  output_modalities: ["decisions"],
                },
              },
            ],
          });
        if (url.pathname.endsWith("/images/models"))
          return Response.json({
            data: [{ id: "image", supported_parameters: {} }],
          });
        if (url.pathname.endsWith("/audio/speech/models"))
          return Response.json({
            data: [
              {
                id: "speech",
                output_modalities: [
                  {
                    type: "speech",
                    supported_parameters: {
                      voice: { type: "enum", values: ["voice"] },
                      response_format: { type: "enum", values: ["wav"] },
                    },
                  },
                ],
              },
            ],
          });
        return Response.json({
          data: [
            {
              id: "chat",
              architecture: {
                input_modalities: ["text", "image", "audio", "file"],
                output_modalities: ["text"],
              },
            },
            {
              id: "typesafe/fixture",
              architecture: {
                input_modalities: ["text", "image", "audio", "video", "file"],
                output_modalities: ["decisions"],
              },
            },
          ],
        });
      },
      { preconnect() {} },
    ),
  });
  const models = await provider.catalog({
    signal: AbortSignal.timeout(5000),
    requestId: "catalog",
  });
  expect(models.map((model) => model.type).sort()).toEqual([
    "image",
    "llm",
    "speech",
    "systemone",
  ]);
  expect(models.find((model) => model.type === "llm")?.capabilities).toEqual([
    "vision",
    "audio_input",
    "file_input",
  ]);
  const decision = models.find((model) => model.type === "systemone");
  if (!decision) throw new Error("Missing decision model");
  const runtime = createRuntime({
    runtimeVersion: "2026-07-28",
    store: ephemeralRuntimeStore(),
    models: new Map([["gateway", provider]]),
  });
  const launched = await runtime.control.launch({
    ...identity,
    grants: [],
    aliases: {
      triage: { provider: "gateway", type: "systemone", model: decision },
      textOnly: {
        provider: "gateway",
        type: "systemone",
        model: systemOneDescriptor("text-only"),
      },
      unavailable: { provider: "gateway", type: "systemone" },
      chat: {
        provider: "gateway",
        type: "llm",
        model: models.find((model) => model.type === "llm"),
      },
    },
  });
  /** Sends a broker request with the launched run's credential. */
  async function send(body: Record<string, z.core.util.JSONType>) {
    return runtime.fetch(
      new Request("http://runtime/tokens/systemone", {
        method: "POST",
        headers: {
          authorization: `Bearer ${launched.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  }
  const example = {
    model: "triage",
    state: "Ready",
    questions: { ready: { type: "noul", instructions: "Ready?" } },
    extra: { preserved: true },
  };
  expect((await send(example)).status).toBe(200);
  expect(requests[0]).toEqual({
    path: "/api/alpha/decisions",
    body: { ...example, model: "typesafe/fixture" },
  });
  expect((await send({ ...example, model: "unavailable" })).status).toBe(404);
  expect(
    await (await send({ ...example, model: "chat" })).json(),
  ).toMatchObject({ error: { type: "model_type_mismatch" } });
  expect(
    await (await send({ ...example, model: "not-an-alias" })).json(),
  ).toMatchObject({ error: { type: "unknown_model_alias" } });
  const vector = vectors.schemas.find((entry) => entry.route === "systemone");
  if (!vector) throw new Error("Missing System One vectors");
  for (const value of vector.valid) {
    const body = z.record(z.string(), z.json()).parse(value.request);
    expect((await send(body)).status).toBe(200);
  }
  const count = requests.length;
  for (const value of vector.invalid) {
    const body = z.record(z.string(), z.json()).parse(value.request);
    expect((await send(body)).status, value.name).toBe(400);
  }
  expect(requests.length).toBe(count);
  expect(decision.capabilities).toEqual([
    "vision",
    "audio_input",
    "video_input",
    "file_input",
  ]);
  const unsupported = await send({
    ...example,
    model: "textOnly",
    state: [
      { type: "image_url", image_url: { url: "data:image/png;base64,AQ==" } },
    ],
  });
  expect(unsupported.status).toBe(400);
  expect(await unsupported.json()).toMatchObject({
    error: { type: "invalid_request_error", param: "state" },
  });
  expect(requests.length).toBe(count);
  expect(
    (
      await send({
        ...example,
        model: "textOnly",
        state: [null, 1, { type: "event" }],
      })
    ).status,
  ).toBe(200);
});
