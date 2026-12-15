// Provider contracts use local HTTP fixtures; no service accounts or billable calls.
import { expect, test } from "bun:test";
import { z } from "zod";
import {
  BUILTIN_PROVIDERS,
  openAICompatibleModels,
  providerRegistry,
} from "../src/providers";

test("registry accepts external factories and refuses duplicate adapter ids", () => {
  const definition = BUILTIN_PROVIDERS[0];
  if (!definition) throw new Error("missing built-in");
  expect(
    providerRegistry([{ ...definition, id: "my-models" }]).get("my-models").id,
  ).toBe("my-models");
  expect(() => providerRegistry([definition, definition])).toThrow("duplicate");
});
test("model credentials rotate per request and redirects never receive a secret", async () => {
  const authorizations: string[] = [];
  const requests: string[] = [];
  let secret = "first";
  let redirect = false;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      authorizations.push(request.headers.get("authorization") ?? "");
      if (redirect)
        return new Response(null, {
          status: 307,
          headers: { location: "http://127.0.0.1:1/stolen" },
        });
      if (new URL(request.url).pathname.endsWith("/models"))
        return Response.json({
          data: [
            {
              id: "model",
              supported_parameters: ["tools"],
              architecture: {
                input_modalities: ["image"],
                output_modalities: ["text"],
              },
            },
          ],
        });
      requests.push(z.string().parse((await request.json()).model));
      return new Response("data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  try {
    const provider = openAICompatibleModels({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      credential: {
        async resolve() {
          return secret;
        },
      },
    });
    const context = { signal: AbortSignal.timeout(5000), requestId: "test" };
    expect((await provider.catalog(context))[0]?.capabilities).toEqual([
      "tool_use",
      "vision",
    ]);
    secret = "second";
    const response = await provider.request(context, "chat/completions", {
      model: "model",
    });
    expect(await response.text()).toContain("DONE");
    expect(authorizations).toEqual(["Bearer first", "Bearer second"]);
    expect(requests).toEqual(["model"]);
    redirect = true;
    await expect(provider.catalog(context)).rejects.toThrow();
    await expect(
      provider.request(context, "images/generations", {}),
    ).rejects.toThrow("chat completions only");
  } finally {
    server.stop(true);
  }
});

test("a chat-only PIC profile does not depend on media or decisions endpoints", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      if (
        url.pathname !== "/v1/models/user" ||
        url.search ||
        request.headers.get("authorization") !== "Bearer fixture"
      )
        return new Response(null, { status: 503 });
      return Response.json({ data: [{ id: "chat" }] });
    },
  });
  try {
    const provider = openAICompatibleModels({
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      gateway: "openrouter",
      credential: {
        async resolve() {
          return "fixture";
        },
      },
    });
    const catalog = await provider.catalog(
      { signal: AbortSignal.timeout(3000), requestId: "chat" },
      new Set(["llm"]),
    );
    expect(catalog).toMatchObject([{ id: "chat", type: "llm" }]);
  } finally {
    server.stop(true);
  }
});

test("only OpenRouter recommends an available DeepSeek Flash and exposes optional price metadata", async () => {
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      Response.json({
        data: [
          {
            id: "deepseek/deepseek-v4-flash",
            name: "Flash",
            supported_parameters: ["tools"],
            pricing: { prompt: "0.000001", completion: "0.000002" },
          },
          { id: "other", pricing: null },
        ],
      }),
  });
  const provider = openAICompatibleModels({
    baseUrl: server.url.href,
    gateway: "openrouter",
  });
  const models = await provider.catalog(
    { signal: AbortSignal.timeout(3000), requestId: "setup" },
    new Set(["llm"]),
  );
  expect(models[0]).toMatchObject({
    name: "Flash",
    pricing: { input: 1, output: 2 },
  });
  expect(provider.recommend?.(models, "default")).toBe(
    "deepseek/deepseek-v4-flash",
  );
  expect(provider.recommend?.(models, "maintenance")).toBe(
    "deepseek/deepseek-v4-flash",
  );
  expect(provider.recommend?.(models.slice(1), "maintenance")).toBeUndefined();
  expect(
    openAICompatibleModels({ baseUrl: server.url.href }).recommend?.(
      models,
      "maintenance",
    ),
  ).toBeUndefined();
});
