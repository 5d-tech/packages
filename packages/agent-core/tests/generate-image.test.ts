// Tests for the `generate_image` tool: its parameters are the alias's request
// schema from `rt://info`, a call becomes one broker request with an
// idempotency key, input images are session files sent as data URLs on the
// edits route, and the images made are published as session files whose
// references the model reads. The broker is a function, and the turn is a
// plain object with the session's files in memory.

import { expect, test } from "bun:test";
import {
  type JsonObject,
  parseJsonText,
  type SessionFileContent,
} from "@portal-protocol/core/v1";
import { Value } from "typebox/value";
import vectors from "../../../vendor/protocols/axe/specs/request-schema-vectors.json";
import { isRecord } from "../src/json.ts";
import {
  generateImageTools,
  type ImageAlias,
  type ImageTurn,
  imageAliasesFrom,
  imageInputFile,
  imageRequestBody,
  imageRequestKey,
  imageSaveBase,
  imageSavedAt,
  imageSavePaths,
  imageToolParameters,
} from "../src/pi/index.ts";
import { runtimeInfoFrom } from "../src/runtime-info.ts";

const DIALECT = "https://json-schema.org/draft/2020-12/schema";

/** The first bytes of a PNG and of a JPEG file. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const PNG = Buffer.from(PNG_BYTES).toString("base64");
const JPEG = Buffer.from(JPEG_BYTES).toString("base64");

/** The fields of a model that takes any size, has no quality setting and can
 * make transparent images. */
const FIELDS: JsonObject = {
  model: { const: "photo" },
  prompt: { type: "string", minLength: 1, maxLength: 4000 },
  n: { type: "integer", minimum: 1, maximum: 4, default: 1 },
  size: {
    default: "auto",
    anyOf: [
      { enum: ["auto", "1024x1024", "1536x1024"] },
      { type: "string", pattern: "^[1-9][0-9]{1,4}x[1-9][0-9]{1,4}$" },
    ],
  },
  quality: { enum: ["auto"], default: "auto" },
  output_format: { enum: ["png", "jpeg", "webp"], default: "png" },
  background: { enum: ["auto", "opaque", "transparent"], default: "auto" },
  response_format: { const: "b64_json", default: "b64_json" },
};

/** A generations schema like the one a host serves for that model. */
const GENERATIONS: JsonObject = {
  $schema: DIALECT,
  type: "object",
  required: ["model", "prompt"],
  additionalProperties: false,
  properties: FIELDS,
};

/** The edits schema of the same alias: at most two input images. */
const EDITS: JsonObject = {
  ...GENERATIONS,
  required: ["model", "prompt", "images"],
  properties: {
    ...FIELDS,
    images: {
      type: "array",
      minItems: 1,
      maxItems: 2,
      description: "Each image is at most 16 MiB.",
      items: {
        type: "object",
        required: ["image_url"],
        additionalProperties: false,
        properties: {
          image_url: {
            type: "string",
            pattern: "^data:image/(png|jpeg|webp);base64,",
          },
        },
      },
    },
  },
};

const PHOTO: ImageAlias = {
  name: "photo",
  description: "Photos for the listing.",
  schemas: { "images/generations": GENERATIONS, "images/edits": EDITS },
};

/** An alias that cannot edit. */
const SKETCH: ImageAlias = {
  name: "sketch",
  schemas: {
    "images/generations": {
      ...GENERATIONS,
      properties: {
        ...FIELDS,
        model: { const: "sketch" },
      },
    },
  },
};

/** One request the fake broker saw. */
type Seen = { url: string; key: string | null; body: JsonObject };

/**
 * A fake broker and a turn with the session's files in memory. The broker
 * answers each request with `images` and records it; the turn records what
 * was published.
 */
function setup(
  images: string[] = [PNG],
  files: Record<string, Uint8Array> = {},
) {
  const seen: Seen[] = [];
  const published: { path: string; bytes: Uint8Array; mimeType: string }[] = [];
  const reads: { path: string; sha256: string | undefined }[] = [];
  const turn: ImageTurn = {
    sessionId: "session-1",
    turnId: "turn-1",
    readFile: async (path, sha256): Promise<SessionFileContent | undefined> => {
      reads.push({ path, sha256 });
      const bytes = files[path];
      return bytes === undefined
        ? undefined
        : {
            bytes,
            file: {
              path,
              sha256: "0".repeat(64),
              size: bytes.byteLength,
              mimeType: "application/octet-stream",
              sequence: 1,
            },
          };
    },
    publishFile: async (path, bytes, mimeType) => {
      published.push({ path, bytes, mimeType });
      return {};
    },
  };
  const options = {
    pause: async () => undefined,
    fetcher: async (url: string, init: RequestInit) => {
      const body = parseJsonText(String(init.body));
      seen.push({
        url,
        key: new Headers(init.headers).get("idempotency-key"),
        body: isRecord(body) ? body : {},
      });
      return Response.json({
        created: 1764720000,
        data: images.map((b64_json) => ({ b64_json })),
        size: "1536x1024",
        output_format: "png",
      });
    },
  };
  return {
    seen,
    published,
    reads,
    turn,
    options,
    slot: { activeTurn: () => turn },
  };
}

const ACCESS = { url: "http://backend/api/tokens/v1", bearer: "tok-1" };

/** Runs a tool as Pi does, with a call id and arguments. */
function run(
  tool: ReturnType<typeof generateImageTools>[number],
  id: string,
  args: JsonObject,
) {
  return tool.execute(
    id,
    args,
    AbortSignal.timeout(5_000),
    undefined,
    // SAFETY: the tool never reads its context.
    undefined as never,
  );
}

/** The text of a tool result. */
function textOf(result: Awaited<ReturnType<typeof run>>): string {
  const [first] = result.content;
  return first?.type === "text" ? first.text : "";
}

test("the tool's parameters are the alias's schema, without the fields that have no choice", () => {
  const parameters = imageToolParameters(PHOTO);
  const properties = isRecord(parameters.properties)
    ? parameters.properties
    : {};

  // `model` and `response_format` are the tool's own; `quality` has one
  // value. The other fields are the schema's, unchanged.
  expect(Object.keys(properties)).toEqual([
    "prompt",
    "n",
    "size",
    "output_format",
    "background",
    "images",
    "path",
  ]);
  for (const name of ["prompt", "n", "size", "output_format", "background"]) {
    expect(properties[name]).toEqual(FIELDS[name]);
  }
  expect(parameters.required).toEqual(["prompt"]);
  expect(parameters.additionalProperties).toBe(false);
  // `images` takes session file paths, with the alias's own limit.
  expect(properties.images).toMatchObject({
    type: "array",
    items: { type: "string" },
    maxItems: 2,
  });
  expect(JSON.stringify(properties.images)).toContain("at most 16 MiB");
});

test("an alias that cannot edit has no images parameter", () => {
  const parameters = imageToolParameters(SKETCH);
  expect(
    isRecord(parameters.properties) && "images" in parameters.properties,
  ).toBe(false);
});

test("the parameters accept what the schema accepts, and refuse what it refuses", () => {
  const parameters = imageToolParameters(PHOTO);
  const accepted: JsonObject[] = [
    { prompt: "A lighthouse" },
    {
      prompt: "A lighthouse",
      n: 4,
      size: "800x600",
      background: "transparent",
    },
    { prompt: "Pink sky", images: ["images/sky.png"], path: "images/pink" },
  ];
  const refused: JsonObject[] = [
    {},
    { prompt: "" },
    { prompt: "A lighthouse", n: 5 },
    { prompt: "A lighthouse", size: "large" },
    { prompt: "A lighthouse", output_format: "gif" },
    { prompt: "A lighthouse", quality: "high" },
    { prompt: "A lighthouse", seed: 7 },
    { prompt: "A lighthouse", model: "photo" },
    { prompt: "A lighthouse", images: ["a", "b", "c"] },
  ];
  for (const args of accepted) expect(Value.Check(parameters, args)).toBe(true);
  for (const args of refused) expect(Value.Check(parameters, args)).toBe(false);
});

test("every body the tool builds from the shared vectors' schemas is valid for them", () => {
  // The spec's own schemas, so the tool agrees with what a broker checks.
  for (const entry of vectors.schemas) {
    if (entry.route !== "images/generations") continue;
    const schema = parseJsonText(JSON.stringify(entry.schema));
    if (!isRecord(schema))
      throw new Error("the vector's schema is not an object");
    const name =
      isRecord(schema.properties) && isRecord(schema.properties.model)
        ? String(schema.properties.model.const)
        : "";
    const alias: ImageAlias = {
      name,
      schemas: { "images/generations": schema },
    };
    for (const vector of entry.valid) {
      const request = parseJsonText(JSON.stringify(vector.request));
      if (!isRecord(request)) throw new Error("the request is not an object");
      const { model: _model, response_format: _format, ...args } = request;
      const { body } = imageRequestBody(alias, args, []);
      expect([...Value.Errors(schema, body)]).toEqual([]);
    }
  }
});

test("a call is one request to the generations route, and the image is published", async () => {
  const { seen, published, slot, options } = setup([PNG]);
  const [tool] = generateImageTools(ACCESS, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  expect(tool.name).toBe("generate_image");
  expect(tool.description).toContain("`photo`");
  expect(tool.description).toContain("Photos for the listing.");

  const result = await run(tool, "call-1", {
    prompt: "A lighthouse at dusk",
    size: "1536x1024",
    path: "images/lighthouse",
  });

  expect(seen).toHaveLength(1);
  expect(seen[0]?.url).toBe("http://backend/api/tokens/v1/images/generations");
  // The alias is the model; `path` is the tool's own and is not sent.
  expect(seen[0]?.body).toEqual({
    model: "photo",
    prompt: "A lighthouse at dusk",
    size: "1536x1024",
  });
  expect(Value.Check(GENERATIONS, seen[0]?.body)).toBe(true);
  expect(seen[0]?.key).toMatch(/^[0-9a-f]{64}$/);
  expect(published).toEqual([
    { path: "images/lighthouse.png", bytes: PNG_BYTES, mimeType: "image/png" },
  ]);
  expect(textOf(result)).toBe(
    "Made 1 image with photo, 1536x1024: files:images/lighthouse.png. You do not see the image; show one to the person with ![](files:<path>).",
  );
});

test("several images get numbered paths and their own types, and fewer than asked is said", async () => {
  const { published, slot, options } = setup([PNG, JPEG]);
  const [tool] = generateImageTools(ACCESS, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  const result = await run(tool, "call-1", { prompt: "A fox", n: 3 });

  expect(published.map((file) => [file.path, file.mimeType])).toEqual([
    [expect.stringMatching(/^images\/image-[0-9a-f]{12}-1\.png$/), "image/png"],
    [
      expect.stringMatching(/^images\/image-[0-9a-f]{12}-2\.jpg$/),
      "image/jpeg",
    ],
  ]);
  expect(textOf(result)).toContain("Made 2 images with photo");
  expect(textOf(result)).toContain(
    "The model made 2 of the 3 images you asked for.",
  );
});

test("input images are session files, sent as data URLs on the edits route", async () => {
  const { seen, slot, options } = setup([PNG], {
    "images/sky.png": PNG_BYTES,
    "photos/fox.jpg": JPEG_BYTES,
  });
  const [tool] = generateImageTools(ACCESS, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  await run(tool, "call-1", {
    prompt: "Put the fox under the sky",
    // A `files:` reference is read as its path.
    images: ["images/sky.png", "files:photos/fox.jpg"],
  });

  expect(seen[0]?.url).toBe("http://backend/api/tokens/v1/images/edits");
  expect(seen[0]?.body).toEqual({
    model: "photo",
    prompt: "Put the fox under the sky",
    // The type comes from the bytes, not from the file's name or record.
    images: [
      { image_url: `data:image/png;base64,${PNG}` },
      { image_url: `data:image/jpeg;base64,${JPEG}` },
    ],
  });
  expect(Value.Check(EDITS, seen[0]?.body)).toBe(true);
});

test("a files: reference is read by Portal's rules: its path decoded, with its pin", async () => {
  const pin = "a".repeat(64);
  const { seen, reads, slot, options } = setup([PNG], {
    "photos/my fox.jpg": JPEG_BYTES,
    "images/sky.png": PNG_BYTES,
  });
  const [tool] = generateImageTools(ACCESS, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  // The reference the tool itself gives for a path with a space.
  expect(imageInputFile("files:photos/my%20fox.jpg")).toEqual({
    path: "photos/my fox.jpg",
  });
  await run(tool, "call-1", {
    prompt: "Put the fox under the sky",
    images: ["files:photos/my%20fox.jpg", `files:images/sky.png?sha256=${pin}`],
  });
  expect(reads).toEqual([
    { path: "photos/my fox.jpg", sha256: undefined },
    { path: "images/sky.png", sha256: pin },
  ]);
  expect(seen).toHaveLength(1);

  // A plain path is used as it is, with no decoding.
  expect(imageInputFile("photos/100%25.png")).toEqual({
    path: "photos/100%25.png",
  });
  // A reference that is not valid names no file, and costs no request.
  expect(imageInputFile("files:bad%zz.png")).toBeUndefined();
  await expect(
    run(tool, "call-2", { prompt: "x", images: ["files:bad%zz.png"] }),
  ).rejects.toThrow("files:bad%zz.png is not a session file");
  expect(seen).toHaveLength(1);
});

test("a result is never saved over an input image of the same call", async () => {
  const { seen, published, slot, options } = setup([PNG], {
    "images/sky.png": PNG_BYTES,
    "images/fox-2.jpg": JPEG_BYTES,
  });
  const [tool] = generateImageTools(ACCESS, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  // The same name, with or without the extension, and by reference.
  for (const [images, path] of [
    [["images/sky.png"], "images/sky"],
    [["images/sky.png"], "images/sky.png"],
    [["files:images/sky.png"], "images/sky.webp"],
    // With several results, `images/fox` gives `images/fox-2.<type>`.
    [["images/fox-2.jpg"], "images/fox"],
  ] as const) {
    await expect(
      run(tool, "c", { prompt: "x", images: [...images], path }),
    ).rejects.toThrow("is an input image of this call");
  }
  expect(seen).toHaveLength(0);
  expect(published).toEqual([]);

  // Another path in the same folder is fine.
  await run(tool, "c", {
    prompt: "x",
    images: ["images/sky.png"],
    path: "images/sky-pink",
  });
  expect(published.map((file) => file.path)).toEqual(["images/sky-pink.png"]);

  expect(imageSavedAt("images/fox", "images/fox.png")).toBe(true);
  expect(imageSavedAt("images/fox", "images/fox-12.webp")).toBe(true);
  expect(imageSavedAt("images/fox", "images/fox-b.png")).toBe(false);
  expect(imageSavedAt("images/fox", "images/foxes.png")).toBe(false);
  expect(imageSavedAt("images/fox", "other/fox.png")).toBe(false);
});

test("a call with an input that runs again sends the same key", async () => {
  const { seen, slot, options } = setup([PNG], { "images/sky.png": PNG_BYTES });
  const [tool] = generateImageTools(ACCESS, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  const args = {
    prompt: "Pink sky",
    images: ["images/sky.png"],
    path: "out/sky",
  };
  await run(tool, "call-1", args);
  await run(tool, "call-1", args);
  expect(seen).toHaveLength(2);
  expect(seen[1]?.key).toBe(seen[0]?.key ?? "");
});

test("an input that is not a session file, or not an image, is refused before any request", async () => {
  const { seen, slot, options } = setup([PNG], {
    "notes.txt": new TextEncoder().encode("hello"),
    // A GIF is an image, but a broker takes only PNG, JPEG and WebP input.
    "anim.gif": new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
  });
  const [tool] = generateImageTools(ACCESS, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  await expect(
    run(tool, "c", { prompt: "x", images: ["images/missing.png"] }),
  ).rejects.toThrow("images/missing.png is not a session file");
  await expect(
    run(tool, "c", { prompt: "x", images: ["notes.txt"] }),
  ).rejects.toThrow("notes.txt is not a PNG, JPEG or WebP image");
  await expect(
    run(tool, "c", { prompt: "x", images: ["anim.gif"] }),
  ).rejects.toThrow("anim.gif is not a PNG, JPEG or WebP image");
  expect(seen).toHaveLength(0);
});

test("an alias that cannot edit refuses input images", async () => {
  const { seen, slot, options } = setup([PNG], { "a.png": PNG_BYTES });
  const [tool] = generateImageTools(ACCESS, [SKETCH], slot, options);
  if (!tool) throw new Error("no tool");
  await expect(
    run(tool, "c", { prompt: "x", images: ["a.png"] }),
  ).rejects.toThrow("the image model sketch cannot edit images");
  expect(seen).toHaveLength(0);
});

test("a path the agent cannot publish to is refused before any request, so it costs nothing", async () => {
  const { seen, published, slot, options } = setup([PNG]);
  const [tool] = generateImageTools(ACCESS, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  for (const path of ["uploads/mine", "../outside", "a//b"]) {
    await expect(run(tool, "c", { prompt: "x", path })).rejects.toThrow(
      "is not a path you can save to",
    );
  }
  expect(seen).toHaveLength(0);
  expect(published).toEqual([]);
});

test("save paths: an image extension is dropped, and the default name comes from the key", () => {
  const key = "abcdef0123456789";
  expect(imageSaveBase("images/fox.jpeg", key)).toBe("images/fox");
  expect(imageSaveBase("/art/fox", key)).toBe("art/fox");
  expect(imageSaveBase(undefined, key)).toBe("images/image-abcdef012345");
  expect(imageSaveBase("  ", key)).toBe("images/image-abcdef012345");
  expect(() => imageSaveBase("uploads/fox", key)).toThrow("uploads/");

  const png = { bytes: PNG_BYTES, mediaType: "image/png" };
  const other = {
    bytes: new Uint8Array([1]),
    mediaType: "application/octet-stream",
  };
  expect(
    imageSavePaths("images/fox", { images: [png], size: undefined, raw: {} }),
  ).toEqual(["images/fox.png"]);
  expect(
    imageSavePaths("images/fox", {
      images: [png, other],
      size: undefined,
      raw: {},
    }),
  ).toEqual(["images/fox-1.png", "images/fox-2.bin"]);
});

test("the key is the same for the same call, and differs with the turn, the call or the request", () => {
  const request = imageRequestBody(PHOTO, { prompt: "A fox" }, []);
  const turn = { sessionId: "s", turnId: "t" };
  const key = imageRequestKey(turn, "call-1", request);
  expect(imageRequestKey({ ...turn }, "call-1", { ...request })).toBe(key);
  const others = [
    imageRequestKey({ ...turn, turnId: "t2" }, "call-1", request),
    imageRequestKey({ ...turn, sessionId: "s2" }, "call-1", request),
    imageRequestKey(turn, "call-2", request),
    imageRequestKey(
      turn,
      "call-1",
      imageRequestBody(PHOTO, { prompt: "A cat" }, []),
    ),
    imageRequestKey(
      turn,
      "call-1",
      imageRequestBody(PHOTO, { prompt: "A fox" }, [
        "data:image/png;base64,AAAA",
      ]),
    ),
  ];
  expect(new Set([key, ...others]).size).toBe(6);
});

test("a call that runs again sends the same key, so the broker makes the images once", async () => {
  const { seen, slot, options } = setup([PNG]);
  const [tool] = generateImageTools(ACCESS, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  await run(tool, "call-1", { prompt: "A fox" });
  await run(tool, "call-1", { prompt: "A fox" });
  await run(tool, "call-2", { prompt: "A fox" });
  expect(seen[0]?.key).toBe(seen[1]?.key ?? "");
  expect(seen[2]?.key).not.toBe(seen[0]?.key);
});

test("a required field with one value is sent, and an optional one is left to the broker", () => {
  const alias: ImageAlias = {
    name: "art",
    schemas: {
      "images/generations": {
        ...GENERATIONS,
        required: ["model", "prompt", "response_format", "quality"],
      },
    },
  };
  expect(imageRequestBody(alias, { prompt: "A fox" }, []).body).toEqual({
    model: "art",
    prompt: "A fox",
    quality: "auto",
    response_format: "b64_json",
  });
  // An argument the schema does not name is not sent.
  expect(
    imageRequestBody(PHOTO, { prompt: "A fox", seed: 7, model: "other" }, [])
      .body,
  ).toEqual({ model: "photo", prompt: "A fox" });
});

test("several aliases give one tool each, with its own schema", () => {
  const { slot, options } = setup();
  const tools = generateImageTools(ACCESS, [PHOTO, SKETCH], slot, options);
  expect(tools.map((tool) => tool.name)).toEqual([
    "generate_image_photo",
    "generate_image_sketch",
  ]);
  expect(generateImageTools(ACCESS, [], slot, options)).toEqual([]);
});

test("the run's image aliases: available ones that have a generations schema, by name", () => {
  const info = runtimeInfoFrom({
    config: {
      models: {
        default: { type: "llm", available: true, id: "acme/model-1" },
        sketch: {
          type: "image",
          available: true,
          id: "acme/image-2",
          requestSchemas: { "images/generations": GENERATIONS },
        },
        photo: {
          type: "image",
          available: true,
          id: "acme/image-1",
          description: "Photos for the listing.",
          requestSchemas: {
            "images/generations": GENERATIONS,
            "images/edits": EDITS,
          },
        },
        // Not available, and available with no schema: neither has a tool.
        poster: {
          type: "image",
          available: false,
          requestSchemas: { "images/generations": GENERATIONS },
        },
        blind: { type: "image", available: true, id: "acme/image-3" },
      },
    },
  });
  expect(imageAliasesFrom(info.models)).toEqual([
    {
      name: "photo",
      description: "Photos for the listing.",
      schemas: { "images/generations": GENERATIONS, "images/edits": EDITS },
    },
    { name: "sketch", schemas: { "images/generations": GENERATIONS } },
  ]);
});

test("without the broker the tool says that image models need it", async () => {
  const { slot, options } = setup();
  const [tool] = generateImageTools(undefined, [PHOTO], slot, options);
  if (!tool) throw new Error("no tool");
  await expect(run(tool, "c", { prompt: "x" })).rejects.toThrow(
    "image models are served only through the platform broker",
  );
});
