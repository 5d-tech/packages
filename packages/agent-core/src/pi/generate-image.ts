// The `generate_image` tool: images from one of the run's `image` model
// aliases (ModelBroker.md, "Image routes"). The loop runs on an `llm` alias;
// this is how it reaches an image model.
//
// The tool's parameters are the alias's request schema from `rt://info`
// (`requestSchemas`, RuntimeMCP.md): the schema's `properties` are used as
// they are, so the model sees the sizes, qualities and formats that the
// pinned model accepts. A field with one allowed value is left out, because
// there is nothing to choose. An alias that can edit also takes `images`,
// session files to change or to use as references. With more than one image
// alias there is one tool for each, `generate_image_<alias>`, so each tool
// has the schema of its own alias.
//
// The images are published as session files, and the model reads their
// references, not their bytes: an image in the context costs tokens, and the
// person sees the file. Each request has an idempotency key made from the
// session, the turn, the tool call and the request, so a call that runs again
// is paid once.

import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import {
  type AgentToolResult,
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  FILE_REFERENCE_SCHEME,
  type FileReference,
  formatFileReference,
  isUploadPath,
  type JsonObject,
  type JsonValue,
  parseFileReference,
  parseJsonText,
  type TurnOutputContext,
  validFilePath,
} from "@portal-protocol/core/v1";
import {
  IMAGE_ROUTES,
  type ImageAccess,
  type ImageRequest,
  type ImageRequestOptions,
  type ImageRoute,
  imageMediaType,
  type MadeImages,
  requestImages,
} from "../images.ts";
import { isRecord, readNumber, readString } from "../json.ts";
import type { RuntimeModels, RuntimeRequestSchemas } from "../runtime-info.ts";

/** The longest one call may take, with every time the request is sent
 * again. A broker allows a few minutes for one request. */
const IMAGE_TIMEOUT_MS = 300_000;

/** The folder for images that the model gave no path. */
const DEFAULT_FOLDER = "images";

/** The request fields the tool sets itself and never shows the model. */
const OWN_FIELDS: ReadonlySet<string> = new Set(["model", "response_format"]);

/** The image types an input image can have: a broker takes a base64 `data:`
 * URL of one of these, and nothing else (ModelBroker.md, "Request fields"). */
const INPUT_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

/** The file extension for each image type a broker can make. */
const EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

/** One `image` alias the tool can call. */
export type ImageAlias = {
  name: string;
  description?: string;
  /** The alias's request schemas by route, from `rt://info`. */
  schemas: RuntimeRequestSchemas;
};

/** What the tools use of the running turn: its ids for the idempotency key,
 * and the session's files. A `TurnOutputContext` is one. */
export type ImageTurn = Pick<
  TurnOutputContext,
  "sessionId" | "turnId" | "readFile"
> & {
  publishFile(
    path: string,
    bytes: Uint8Array,
    mimeType: string,
  ): Promise<object>;
};

/** Where the tools find the running turn. A `SceneSlot` is one. */
export type ImageTurnSource = {
  /** The running turn; throws when there is none. */
  activeTurn(): ImageTurn;
};

/** Where one call goes and what it sends: an `ImageRequest` without its key,
 * which is made from this. */
export type ImageCall = Pick<ImageRequest, "route" | "body">;

/** How the tools send their requests; tests pass a fetcher and a pause. */
export type GenerateImageOptions = Pick<
  ImageRequestOptions,
  "fetcher" | "pause"
>;

/**
 * The aliases a run can make images with: each available `image` alias that
 * has a request schema for the generations route, by name. An alias without
 * that schema is left out, because the tool cannot tell the model what the
 * alias accepts.
 */
export function imageAliasesFrom(models: RuntimeModels): ImageAlias[] {
  const aliases = Object.entries(models).flatMap(([name, model]) => {
    const usable =
      model.type === "image" &&
      model.available &&
      model.requestSchemas[IMAGE_ROUTES.generations] !== undefined;
    if (!usable) return [];
    const alias: ImageAlias = { name, schemas: model.requestSchemas };
    if (model.description) alias.description = model.description;
    return [alias];
  });
  return aliases.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

/** The `properties` of a request schema, or none. */
function propertiesOf(schema: JsonObject | undefined): JsonObject {
  return schema && isRecord(schema.properties) ? schema.properties : {};
}

/** The names a request schema requires. */
function requiredOf(schema: JsonObject | undefined): string[] {
  return schema && Array.isArray(schema.required)
    ? schema.required.flatMap((name) => readString(name) ?? [])
    : [];
}

/**
 * The one value a field's schema allows (a `const`, or an `enum` with one
 * entry), in a list; or the empty list when the field has a choice.
 */
function onlyValue(field: JsonValue | undefined): JsonValue[] {
  if (!isRecord(field)) return [];
  if (field.const !== undefined) return [field.const];
  const [first, ...rest] = Array.isArray(field.enum) ? field.enum : [];
  return first !== undefined && rest.length === 0 ? [first] : [];
}

/** True when the alias has an edits route that takes input images. */
function canEdit(alias: ImageAlias): boolean {
  return isRecord(propertiesOf(alias.schemas[IMAGE_ROUTES.edits]).images);
}

/**
 * The tool's parameters for an alias, as a JSON Schema: the fields of the
 * alias's generations schema that have a choice, `images` when the alias can
 * edit, and `path`.
 */
export function imageToolParameters(alias: ImageAlias): JsonObject {
  const generations = alias.schemas[IMAGE_ROUTES.generations];
  const properties: JsonObject = {};
  for (const [name, field] of Object.entries(propertiesOf(generations))) {
    if (OWN_FIELDS.has(name) || onlyValue(field).length > 0) continue;
    properties[name] = field;
  }
  if (canEdit(alias)) {
    const images = propertiesOf(alias.schemas[IMAGE_ROUTES.edits]).images;
    const most = isRecord(images) ? readNumber(images.maxItems) : undefined;
    const limit = isRecord(images) ? readString(images.description) : undefined;
    const input: JsonObject = {
      type: "array",
      items: { type: "string" },
      description: `Session file paths of images to change, or to use as references, such as images/photo.png. Leave it out to make new images.${limit ? ` ${limit}` : ""}`,
    };
    if (most !== undefined) input.maxItems = most;
    properties.images = input;
  }
  properties.path = {
    type: "string",
    description: `Where to save, as a session file path without an extension, such as ${DEFAULT_FOLDER}/lighthouse. Default: a new name in ${DEFAULT_FOLDER}/.`,
  };
  return {
    type: "object",
    required: requiredOf(generations).filter((name) => name in properties),
    additionalProperties: false,
    properties,
  };
}

/**
 * The broker request for one call: the generations route, or the edits
 * route when the call has input images (`inputs`, as `data:` URLs). The body
 * has the alias as `model`, the arguments that the route's schema names, and
 * the one value of each required field that has no choice.
 */
export function imageRequestBody(
  alias: ImageAlias,
  args: JsonObject,
  inputs: readonly string[],
): ImageCall {
  const route =
    inputs.length > 0 ? IMAGE_ROUTES.edits : IMAGE_ROUTES.generations;
  const schema = alias.schemas[route];
  const body: JsonObject = { model: alias.name };
  const required = new Set(requiredOf(schema));
  for (const [name, field] of Object.entries(propertiesOf(schema))) {
    if (name === "model" || name === "images") continue;
    const value = args[name];
    if (value !== undefined && !OWN_FIELDS.has(name)) body[name] = value;
    else if (required.has(name)) {
      for (const only of onlyValue(field)) body[name] = only;
    }
  }
  if (inputs.length > 0)
    body.images = inputs.map((url) => ({ image_url: url }));
  return { route, body };
}

/**
 * The idempotency key of one call: the same for the same tool call in the
 * same turn with the same request, and different otherwise.
 */
export function imageRequestKey(
  turn: Pick<ImageTurn, "sessionId" | "turnId">,
  toolCallId: string,
  request: ImageCall,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        turn.sessionId,
        turn.turnId,
        toolCallId,
        request.route,
        request.body,
      ]),
    )
    .digest("hex");
}

/**
 * Where the images of one call are saved: a session file path without an
 * extension. `given` is the model's `path`, without or with an image
 * extension; without it the files go in `images/` under a name from the
 * request's key. Throws for a path that is not a session file path the agent
 * can publish. The tool calls it before it sends the request, so a path that
 * cannot be used costs nothing.
 */
export function imageSaveBase(given: string | undefined, key: string): string {
  const base = (given?.trim() || `${DEFAULT_FOLDER}/image-${key.slice(0, 12)}`)
    .replace(/^\/+/u, "")
    .replace(/\.(png|jpe?g|webp|gif)$/iu, "");
  // The longest name the images can get: a number and an extension.
  const longest = `${base}-99.webp`;
  if (!validFilePath(longest) || isUploadPath(longest))
    throw new Error(
      `${JSON.stringify(given)} is not a path you can save to: give a session file path outside uploads/, such as ${DEFAULT_FOLDER}/lighthouse`,
    );
  return base;
}

/**
 * The session file paths for the images of one call, from the base of
 * `imageSaveBase`: the base and the extension of each image's type. Several
 * images get `-1`, `-2`.
 */
export function imageSavePaths(base: string, made: MadeImages): string[] {
  return made.images.map((image, index) => {
    const suffix = made.images.length > 1 ? `-${index + 1}` : "";
    return `${base}${suffix}.${EXTENSIONS.get(image.mediaType) ?? "bin"}`;
  });
}

/**
 * True when an image of a call that saves under `base` can get the path
 * `path`: the base, or the base and a number, with an image extension. The
 * tool refuses such a path as an input of the same call. If the result
 * replaced an input, a call that runs again would read other bytes, make
 * another request with another key, and be paid twice.
 */
export function imageSavedAt(base: string, path: string): boolean {
  const stem = path.replace(/\.(png|jpe?g|webp|gif|bin)$/iu, "");
  if (stem === base) return true;
  return (
    stem.startsWith(`${base}-`) && /^[0-9]+$/u.test(stem.slice(base.length + 1))
  );
}

/**
 * The session file that an input names: a `files:` reference, read by the
 * rules of Portal.md (its path decoded, with its pin when it has one), or a
 * plain path. Undefined for a `files:` reference that is not valid.
 */
export function imageInputFile(given: string): FileReference | undefined {
  return given.startsWith(FILE_REFERENCE_SCHEME)
    ? parseFileReference(given)
    : { path: given };
}

/** One input image of a call: the session file, and its bytes as a base64
 * `data:` URL, the only form in which a broker takes an input image. */
type InputImage = { path: string; url: string };

/** Reads one input image. `given` is what the model wrote: a path or a
 * `files:` reference. The type comes from the file's bytes. */
async function inputImage(turn: ImageTurn, given: string): Promise<InputImage> {
  const file = imageInputFile(given);
  const content = file
    ? await turn.readFile(file.path, file.sha256)
    : undefined;
  if (!file || !content)
    throw new Error(
      `${given} is not a session file: give the path of an image in the session's files`,
    );
  const type = imageMediaType(content.bytes);
  if (!INPUT_TYPES.has(type))
    throw new Error(`${given} is not a PNG, JPEG or WebP image`);
  return {
    path: file.path,
    url: `data:${type};base64,${Buffer.from(content.bytes).toString("base64")}`,
  };
}

/** A tool result with one line of text for the model. */
function said(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

/** The line the model reads about the images of one call. */
function madeLine(
  alias: ImageAlias,
  asked: number,
  made: MadeImages,
  paths: readonly string[],
): string {
  const count = paths.length;
  const references = paths.map((path) => formatFileReference(path)).join(", ");
  const size = made.size ? `, ${made.size}` : "";
  const fewer =
    count < asked
      ? ` The model made ${count} of the ${asked} images you asked for.`
      : "";
  return `Made ${count} image${count === 1 ? "" : "s"} with ${alias.name}${size}: ${references}.${fewer} You do not see the image${count === 1 ? "" : "s"}; show one to the person with ![](files:<path>).`;
}

/** The tool for one alias, under `name`. */
function imageTool(
  name: string,
  access: ImageAccess | undefined,
  alias: ImageAlias,
  slot: ImageTurnSource,
  options: GenerateImageOptions,
): ToolDefinition {
  const edits = canEdit(alias);
  return defineTool({
    name,
    label: "Generate image",
    description: `Make images from a text prompt with the image model \`${alias.name}\`.${alias.description ? ` ${alias.description}` : ""} The images are saved as session files, and you get their references.${edits ? " With `images`, the model changes those images or uses them as references." : ""} A size that is not listed is made at the nearest size the model can make.`,
    parameters: Type.Unsafe<JsonObject>(imageToolParameters(alias)),
    async execute(id, params, signal) {
      const parsed = parseJsonText(JSON.stringify(params));
      const args: JsonObject = isRecord(parsed) ? parsed : {};
      const turn = slot.activeTurn();
      const given = Array.isArray(args.images) ? args.images : [];
      const paths = given.flatMap((path) => readString(path) ?? []);
      if (paths.length > 0 && !edits)
        throw new Error(`the image model ${alias.name} cannot edit images`);
      const inputs = await Promise.all(
        paths.map((path) => inputImage(turn, path)),
      );
      const request = imageRequestBody(
        alias,
        args,
        inputs.map((input) => input.url),
      );
      const key = imageRequestKey(turn, id, request);
      // Before the request: a path that cannot be used must cost nothing.
      const base = imageSaveBase(readString(args.path), key);
      const replaced = inputs.find((input) => imageSavedAt(base, input.path));
      if (replaced)
        throw new Error(
          `${replaced.path} is an input image of this call, and the result would replace it: give another path`,
        );
      const made = await requestImages(
        access,
        { ...request, idempotencyKey: key },
        {
          ...options,
          signal: signal ?? AbortSignal.timeout(IMAGE_TIMEOUT_MS),
          timeoutMs: IMAGE_TIMEOUT_MS,
        },
      );
      const saved = imageSavePaths(base, made);
      for (const [index, image] of made.images.entries()) {
        const path = saved[index];
        if (path !== undefined)
          await turn.publishFile(path, image.bytes, image.mediaType);
      }
      return said(madeLine(alias, readNumber(args.n) ?? 1, made, saved));
    },
  });
}

/**
 * The image tools for `aliases`: `generate_image` for one alias, and
 * `generate_image_<alias>` for each of several. None for no alias.
 */
export function generateImageTools(
  access: ImageAccess | undefined,
  aliases: readonly ImageAlias[],
  slot: ImageTurnSource,
  options: GenerateImageOptions = {},
): ToolDefinition[] {
  const [only, ...others] = aliases;
  if (only === undefined) return [];
  if (others.length === 0)
    return [imageTool("generate_image", access, only, slot, options)];
  return aliases.map((alias) =>
    imageTool(`generate_image_${alias.name}`, access, alias, slot, options),
  );
}
