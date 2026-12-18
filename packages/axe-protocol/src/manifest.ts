// Agent manifest schema and parser.
//
// The manifest is the `agent.json` file at the root of an `.axe` bundle. It is an
// ENVIRONMENT declaration: identity (name/version), presentation
// (displayName/about/visuals, and `repo`, where the source code is), what the
// platform provides at run time
// (`runtime`: model needs and grant requests), how the process starts
// (`setup`/`entrypoint`), the wire protocol it speaks (`protocol`), what the
// guest image must supply (`env`), whether it needs the internet (`network`), and
// free-form metadata (`meta`). Every bundle names its own `entrypoint`: there
// is no managed harness that runs a bundle without one. Harness configuration
// is NOT here: a harness reads its own files from the bundle.
//
// The canonical shape lives in `AgentManifestSchema` (zod); `AgentManifest` is
// the inferred TypeScript type and the single source of truth consumed by the
// CLI, the platform, and the runtime.
//
// Legacy shape: `manifestVersion` stays 1 across the reshape. A manifest whose
// `runtime` carries `capabilities` or `harness` is the pre-reshape shape;
// `AgentManifestSchema` detects it in a zod preprocess, parses it with
// `LegacyAgentManifestSchema`, and maps it onto the current shape (§5 of the
// plan), so every consumer sees exactly one shape. Published bundle bytes and
// stored `agent_bundles.manifest` rows are immutable, which is why the legacy
// `custom` shape must keep parsing. The legacy `angie` shape named the managed
// harness, which no longer exists, so it is refused with a clear message.

import { z } from "zod";
import { normalizeMcpHttpUrl } from "./mcp-url";
import {
  IMAGE_CAPABILITIES,
  MODEL_CAPABILITIES,
  MODEL_TYPES,
  type ModelType,
  SPEECH_CAPABILITIES,
  SYSTEMONE_CAPABILITIES,
} from "./model-capabilities";
import { invalidAgentNameReason } from "./refs/agentName";

// The space before `)` is inside the optional alpha group. With a `\s*` on
// each side of that group, a long run of spaces that ends in no `)` made
// the engine try every split of the run: 200,000 characters took over 10 s.
// Each `\s*` is now followed by a fixed character, so a match is linear.
const VISUAL_COLOR_REGEX =
  /^(rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)|#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8}))$/;
const MCP_REQUIREMENT_KEY_PATTERN = /^[A-Za-z0-9._-]+$/;
/** Environment variable NAME a stdio MCP server expects; values never ship in a bundle. */
const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

/**
 * True when `name` is a valid stdio MCP env variable name (`^[A-Z_][A-Z0-9_]*$`).
 * The RPC boundary uses this to reject a bad key as InvalidArgument before the
 * composer's parse would report it as an unexpected server error.
 */
export function isEnvVarName(name: string): boolean {
  return ENV_VAR_NAME_PATTERN.test(name);
}
/** Harness identifier: a lowercase slug that names what runs the bundle. */
const HARNESS_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** An `env.requires` entry: a tool name with an optional `@version` suffix. */
const REQUIREMENT_PATTERN = /^[a-z0-9][a-z0-9._-]*(?:@[^\s@]+)?$/;
/** One DNS label: letters, digits, inner hyphens, at most 63 chars. */
const HOSTNAME_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** A hostname with an optional leading `*.` wildcard: no scheme, path, or port. */
const NETWORK_HOST_PATTERN = new RegExp(
  `^(?:\\*\\.)?${HOSTNAME_LABEL}(?:\\.${HOSTNAME_LABEL})*$`,
  "i",
);

/**
 * SemVer 2.0.0, per the grammar on semver.org. Enforced by `aex pack` and the
 * publish validator (`MANIFEST_VERSION_NOT_SEMVER`), deliberately NOT by
 * `parseManifest`: stored rows and already-published bytes must keep parsing
 * whatever version string they were published with.
 */
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** The wire protocols a bundle can expose. The version travels in the value.
 * `agentrpc.v1` is the deprecated name of `portal.v1`, the same protocol,
 * kept so that bundles packed before the rename still parse. */
export const MANIFEST_PROTOCOLS = ["portal.v1", "agentrpc.v1"] as const;
/** The only `env.target` profile today; see axe/specs/file-format.md §5 for its definition. */
export const MANIFEST_ENV_TARGETS = ["linux/amd64-glibc"] as const;

/** Caps on the presentation and environment lists (axe/specs/file-format.md §10). */
export const MANIFEST_LIMITS = {
  /** `displayName` length after trim. */
  maxDisplayNameLength: 80,
  /** `about.summary` length in Unicode code points, after trim. */
  maxSummaryLength: 140,
  /** `recommended` entries in one `runtime.model` slot. */
  maxRecommendedModels: 8,
  /** Aliases in the `runtime.model` alias form. */
  maxModelAliases: 8,
  /** A model alias `description`, after trim. */
  maxModelDescriptionLength: 200,
  /** `languages` entries in one `speech` model slot. */
  maxSpeechLanguages: 16,
  /** stdio MCP `env` names per requirement. */
  maxStdioEnvNames: 32,
  /** `env.requires` entries. */
  maxRequires: 32,
  /** Smallest and largest guest memory an `env.resources` block may request, in MiB. */
  minMemoryMiB: 256,
  maxMemoryMiB: 32768,
  /** Smallest and largest vCPU count an `env.resources` block may request. */
  minVcpus: 1,
  maxVcpus: 16,
  /** Smallest and largest writable guest disk an `env.resources` block may request, in MiB. */
  minDiskMiB: 1024,
  maxDiskMiB: 131072,
  /** `meta.tags` entries. */
  maxTags: 10,
  /** `meta.tags` entry length. */
  maxTagLength: 32,
  /** `network` hostnames in the retired list form. */
  maxNetworkHosts: 64,
  /** `files` allowlist patterns. */
  maxFiles: 256,
  /** `repo` URL length, in UTF-16 code units as written. */
  maxRepoLength: 2048,
  /** `documentation` URL length, in UTF-16 code units as written. */
  maxDocumentationLength: 2048,
  /** Inline scheduled prompt characters and extracted prompt file bytes. */
  maxSchedulePromptLength: 4000,
  maxSchedulePromptBytes: 16 * 1024,
} as const;

/**
 * Why a link value of the manifest (`repo`, `documentation`) is invalid, or
 * null when it is acceptable. A link is an absolute `https:` URL of at most
 * `max` characters, with no user name or password and no whitespace or
 * control characters (the WHATWG URL parser would silently strip some of
 * them, so the raw string is checked first). The value is kept as written:
 * nothing normalizes it. Browser-safe (the global `URL` only).
 */
function invalidLinkReason(
  key: string,
  value: string,
  max: number,
): string | null {
  if (value.length > max) {
    return `${key} must be ${max} characters or fewer`;
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) {
      return `${key} must not contain whitespace or control characters`;
    }
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${key} must be an absolute https: URL`;
  }
  if (url.protocol !== "https:") {
    return `${key} must be an https: URL`;
  }
  if (url.username !== "" || url.password !== "") {
    return `${key} must not embed credentials`;
  }
  return null;
}

/**
 * Why a `repo` value is invalid, or null when it is acceptable: an absolute
 * `https:` URL of at most `MANIFEST_LIMITS.maxRepoLength` characters (see
 * `invalidLinkReason`). Exported so a composer can check one value with the
 * same rule the schema applies.
 */
export function invalidRepoReason(value: string): string | null {
  return invalidLinkReason("repo", value, MANIFEST_LIMITS.maxRepoLength);
}

/**
 * Why a `documentation` value is invalid, or null when it is acceptable:
 * the same rule as `repo`, with `MANIFEST_LIMITS.maxDocumentationLength`.
 */
export function invalidDocumentationReason(value: string): string | null {
  return invalidLinkReason(
    "documentation",
    value,
    MANIFEST_LIMITS.maxDocumentationLength,
  );
}

/**
 * Why a `files` pattern is invalid, or null when it is acceptable. The rules
 * are about the STRING only (browser-safe): a pattern is a root-relative POSIX
 * path or glob, optionally negated with a leading `!`. Matching lives in
 * `lock/files-filter.ts`. Exported so a composer can validate one pattern
 * with the same rule the schema applies.
 */
export function invalidFilesPatternReason(pattern: string): string | null {
  const body = pattern.startsWith("!") ? pattern.slice(1) : pattern;
  if (body.length === 0) return "must not be empty";
  if (body.includes("\0")) return "must not contain a NUL byte";
  if (body.includes("\\")) {
    return "must use forward slashes (no backslash)";
  }
  if (body.startsWith("/")) return "must be relative to the bundle root";
  if (body.split("/").includes("..")) return 'must not contain a ".." segment';
  return null;
}

/** Returns true when a manifest `version` is a valid SemVer 2.0.0 string. */
export function isSemVer(version: string): boolean {
  return SEMVER_PATTERN.test(version);
}

// The capability list is the single source of truth in `./model-capabilities`
// (dependency-free so browser consumers can import it without zod/node deps);
// here we only build the zod enum that validates the manifest against it.
const ModelCapabilitySchema = z.enum(MODEL_CAPABILITIES);
const ModelCapabilitiesSchema = z.array(ModelCapabilitySchema).default([]);
// The capabilities of an `image` slot, from the same module.
const ImageCapabilitiesSchema = z.array(z.enum(IMAGE_CAPABILITIES)).default([]);

const HttpMcpAuthSchema = z.enum(["none", "api_key", "oauth"]);
const AgentMcpRequirementKeySchema = z
  .string()
  .min(1)
  .max(100)
  .regex(
    MCP_REQUIREMENT_KEY_PATTERN,
    "must use letters, digits, dots, underscores, or hyphens",
  );

const AgentMcpHttpRequirementSchema = z.object({
  type: z.literal("http"),
  url: z
    .string()
    .url()
    .refine(isHttpUrl, "must use http or https")
    .refine(hasNoEmbeddedCredentials, "must not embed credentials in the URL"),
  required: z.boolean().default(false),
  auth: HttpMcpAuthSchema.default("oauth"),
});

/** The NAMES of the environment variables a stdio MCP server expects. */
const StdioEnvNamesSchema = z
  .array(
    z
      .string()
      .regex(
        ENV_VAR_NAME_PATTERN,
        "must be an environment variable name (A-Z, 0-9, _)",
      ),
  )
  .max(MANIFEST_LIMITS.maxStdioEnvNames);

const AgentMcpStdioRequirementSchema = z.object({
  type: z.literal("stdio"),
  command: z.string().trim().min(1),
  args: z.array(z.string()).optional(),
  required: z.boolean().default(false),
  // Names only. Values are never written into a bundle (they would be
  // secrets in a content-addressed, shareable artifact); a per-user secret
  // store that supplies them at launch is planned.
  env: StdioEnvNamesSchema.optional(),
});

export const AgentMcpRequirementSchema = z.discriminatedUnion("type", [
  AgentMcpHttpRequirementSchema,
  AgentMcpStdioRequirementSchema,
]);

export const AgentMcpRequirementsSchema = z.record(
  AgentMcpRequirementKeySchema,
  AgentMcpRequirementSchema,
);

const MemoryGrantSchema = z.enum(["owned", "shared"]);
// Legacy vocabulary from already-published bundles. Bundle bytes are
// sha-addressed and immutable, so old manifests must keep parsing; the legacy
// strings survive ONLY here, as parse-time transforms onto the two-grant
// model. Requests are maximums —
// mapping a request wide is safe because the user still consents at launch.
const LegacyOwnedMemoryGrantSchema = z
  .enum(["read", "read:own", "write"])
  .transform(() => "owned" as const);
const LegacySharedMemoryGrantSchema = z
  .enum(["read:shared", "read:all"])
  .transform(() => "shared" as const);

// Memory grants the agent requests: `owned` (read + write its own memories)
// or `shared` (that, plus read every agent's memories for this user — never
// write another agent's). At most one applies; `shared` implies `owned`.
// The launch UI grants a subset. Legacy vocabulary from published bundles
// is upgraded by the legacy grant parsers above. No grant crosses users.
const MemoryGrantsSchema = z
  .array(
    z.union([
      MemoryGrantSchema,
      LegacyOwnedMemoryGrantSchema,
      LegacySharedMemoryGrantSchema,
    ]),
  )
  .default([])
  // Legacy pairs collapse onto the same grant ("read" + "write" are both
  // "owned"); dedupe so the parsed manifest is canonical.
  .transform((grants) => [...new Set(grants)]);
// Web capabilities the agent requests: `search` (the host's `web_search`)
// and `fetch` (the host's `web_fetch`). Any other verb is refused. A
// manifest that predates the field requests none — grants stay strictly
// manifest-requested (grants plan, decision 1).
const WebGrantsSchema = z.array(z.enum(["search", "fetch"])).default([]);
// The user-summary capability the agent requests; `read` is the only verb.
// It exposes the user's userSummary primer (rt://user-summary) — PII by
// design — so it is never default-on: a FIRST launch renders it unchecked
// even when requested, and only an explicit always-allow remembers a
// checked choice. A manifest that predates the field requests none.
const UserSummaryGrantsSchema = z.array(z.enum(["read"])).default([]);
// Payment capabilities the agent requests; `spend` is the only verb (settle
// x402 payments from the platform wallet, under the user's approval). Absent
// means none requested; pay is never a default-on grant.
const PayGrantsSchema = z.array(z.enum(["spend"])).default([]);

// The agent's model needs.
// `runtime.model` takes one of two forms:
//
// - The SINGLE form, `{ recommended?, capabilities? }`: one text model. It is
//   what every manifest before model aliases carries, and it stays valid.
// - The ALIAS form, `{ [alias]: slot }`: one named model slot per alias, each
//   with a type (`llm` by default, `systemone`, `image`, or `speech`). An agent sends
//   the alias name as the `model` of a tokens-broker request.
//
// The object is the single form when it carries a `recommended` or
// `capabilities` key (or is empty), so those two names are reserved. The
// parser always yields the alias form: the single form becomes
// `{ default: { type: "llm", ... } }`, and every consumer sees one shape.
//
// In a slot, `recommended` is an ORDERED list of model ids the author would
// prefer the platform serve; the first entry that satisfies the required
// capabilities and is served for the launching user wins (an unknown id
// can't be verified, so it is skipped when capabilities are required). The
// `capabilities` are REQUIRED: the platform must select a model that provides
// every one, and refuses to launch otherwise. `tool_use` also tells the
// harness it may attempt native tool-calling. An `optional` slot that cannot
// be resolved is left out instead of failing the launch. A manifest with no
// `model` block keeps the default-model behavior with no required
// capabilities.
const RecommendedModelsSchema = z
  .array(z.string().trim().min(1))
  .max(MANIFEST_LIMITS.maxRecommendedModels)
  .transform((models) => [...new Set(models)]);

/**
 * What an alias is for, in the author's words, for the people who launch the
 * agent and for the harness (the launch dialog shows it under the alias). A
 * plain line of text: trimmed, 1–200 characters. Alias form only.
 */
const ModelDescriptionSchema = z
  .string()
  .trim()
  .min(1)
  .max(MANIFEST_LIMITS.maxModelDescriptionLength)
  .optional();

/** Alias names: lowercase, start with a letter, and never contain `/`, so an alias can't be mistaken for a catalog id. */
export const MODEL_ALIAS_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/** Keys that mark the single form of `runtime.model`, so they can never be alias names. */
export const RESERVED_MODEL_ALIASES = ["recommended", "capabilities"] as const;
/**
 * The alias the single form normalizes to. It must be an `llm` slot; it is the
 * model the harness talks to when it names no alias.
 */
export const DEFAULT_MODEL_ALIAS = "default";

/** The single form: one text model, as every manifest before aliases wrote it. */
const SingleModelSchema = z.object({
  recommended: RecommendedModelsSchema.optional(),
  capabilities: ModelCapabilitiesSchema,
});

/** An alias-form slot of type `llm` (the default type). */
const LlmModelSlotSchema = z.strictObject({
  type: z.literal("llm").default("llm"),
  recommended: RecommendedModelsSchema.optional(),
  capabilities: ModelCapabilitiesSchema,
  optional: z.boolean().default(false),
  description: ModelDescriptionSchema,
});

/** An alias-form slot of type `systemone`. Its capabilities specify the media it must read. */
const SystemOneModelSlotSchema = z.strictObject({
  type: z.literal("systemone"),
  recommended: RecommendedModelsSchema.optional(),
  capabilities: z.array(z.enum(SYSTEMONE_CAPABILITIES)).default([]),
  optional: z.boolean().default(false),
  description: ModelDescriptionSchema,
});

/**
 * An alias-form slot of type `image`: a model that makes images from a text
 * prompt. Its one capability, `edit`, requires a model that also takes input
 * images.
 */
const ImageModelSlotSchema = z.strictObject({
  type: z.literal("image"),
  recommended: RecommendedModelsSchema.optional(),
  capabilities: ImageCapabilitiesSchema,
  optional: z.boolean().default(false),
  description: ModelDescriptionSchema,
});

/**
 * A language a `speech` slot requires: a BCP 47 tag of the form language,
 * optional script, optional region, in canonical case (`en`, `pt-BR`,
 * `zh-Hant`, `es-419`). Variants and extensions are not accepted.
 */
export const SPEECH_LANGUAGE_PATTERN =
  /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$/;

/**
 * An alias-form slot of type `speech`: a text-to-speech model. `languages`
 * are REQUIRED like `capabilities`: the host pins a model that speaks every
 * one, or the slot is unsatisfiable. Deduped in order, like `recommended`.
 */
const SpeechModelSlotSchema = z.strictObject({
  type: z.literal("speech"),
  recommended: RecommendedModelsSchema.optional(),
  capabilities: z.array(z.enum(SPEECH_CAPABILITIES)).default([]),
  languages: z
    .array(
      z
        .string()
        .regex(
          SPEECH_LANGUAGE_PATTERN,
          "must be a BCP 47 tag such as en, pt-BR or zh-Hant, in canonical case",
        ),
    )
    .max(MANIFEST_LIMITS.maxSpeechLanguages)
    .default([])
    .transform((languages) => [...new Set(languages)]),
  optional: z.boolean().default(false),
  description: ModelDescriptionSchema,
});

/** One parsed `llm` slot. */
export type LlmModelSlot = z.output<typeof LlmModelSlotSchema>;
/** One parsed `systemone` slot. */
export type SystemOneModelSlot = z.output<typeof SystemOneModelSlotSchema>;
/** One parsed `image` slot. */
export type ImageModelSlot = z.output<typeof ImageModelSlotSchema>;
/** One parsed `speech` slot. */
export type SpeechModelSlot = z.output<typeof SpeechModelSlotSchema>;
/** One parsed model slot, discriminated by `type`. */
export type ModelSlot =
  | LlmModelSlot
  | SystemOneModelSlot
  | ImageModelSlot
  | SpeechModelSlot;
/** The parsed `runtime.model`: always the alias form. */
export type ModelAliases = Record<string, ModelSlot>;
/** One alias-form slot as an author writes it, before defaults apply. */
export type ModelSlotInput =
  | z.input<typeof LlmModelSlotSchema>
  | z.input<typeof SystemOneModelSlotSchema>
  | z.input<typeof ImageModelSlotSchema>
  | z.input<typeof SpeechModelSlotSchema>;
/** `runtime.model` as an author writes it: the single form or the alias form. */
export type ModelBlockInput =
  | z.input<typeof SingleModelSchema>
  | Record<string, ModelSlotInput>;

/** Any JSON object. The model block and its slots are first checked as this, then routed. */
const JsonObjectSchema = z.record(z.string(), z.json());
/** One JSON object, as {@link JsonObjectSchema} parses it. */
type JsonObject = z.output<typeof JsonObjectSchema>;

/**
 * Parses `value` with `schema` inside another schema's transform and
 * re-reports any issue at its own path under the current one, so a publisher
 * sees the real problem (`default.capabilities.0`) instead of a generic union
 * failure. Returns `z.NEVER` when the value is invalid.
 */
function parseNested<T extends z.ZodType>(
  schema: T,
  value: JsonObject,
  ctx: z.RefinementCtx,
): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  for (const issue of result.error.issues) {
    ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
  }
  return z.NEVER;
}

/**
 * One alias-form slot, routed to the schema its `type` names (`llm` when
 * absent). `z.custom` without a check only carries the author-facing input
 * type; the JSON-object parse behind it does the checking.
 */
const ModelSlotSchema = z
  .custom<ModelSlotInput>()
  .pipe(JsonObjectSchema)
  .transform((value, ctx) => {
    const type = value.type ?? "llm";
    if (type === "speech") {
      return parseNested(SpeechModelSlotSchema, value, ctx);
    }
    if ("languages" in value && MODEL_TYPES.some((known) => known === type)) {
      // Said plainly: the strict schemas below would only call the key unknown.
      ctx.addIssue({
        code: "custom",
        path: ["languages"],
        message: "only a speech slot takes languages",
      });
      return z.NEVER;
    }
    if (type === "llm") return parseNested(LlmModelSlotSchema, value, ctx);
    if (type === "systemone") {
      return parseNested(SystemOneModelSlotSchema, value, ctx);
    }
    if (type === "image") return parseNested(ImageModelSlotSchema, value, ctx);
    ctx.addIssue({
      code: "custom",
      path: ["type"],
      message: `must be one of: ${MODEL_TYPES.join(", ")}`,
    });
    return z.NEVER;
  });

/** The alias form: alias names, their count, and the `default` slot's type. */
const ModelAliasMapSchema = z
  .record(z.string(), ModelSlotSchema)
  .superRefine((aliases, ctx) => {
    const names = Object.keys(aliases);
    if (names.length > MANIFEST_LIMITS.maxModelAliases) {
      ctx.addIssue({
        code: "custom",
        message: `declares at most ${MANIFEST_LIMITS.maxModelAliases} model aliases`,
      });
    }
    for (const name of names) {
      if (!MODEL_ALIAS_PATTERN.test(name)) {
        ctx.addIssue({
          code: "custom",
          path: [name],
          message:
            "alias names use lowercase letters, digits, underscores, or hyphens, start with a letter, and are at most 32 characters",
        });
      }
    }
    const fallback = aliases[DEFAULT_MODEL_ALIAS];
    if (fallback && fallback.type !== "llm") {
      ctx.addIssue({
        code: "custom",
        path: [DEFAULT_MODEL_ALIAS, "type"],
        message: `the "${DEFAULT_MODEL_ALIAS}" alias must be an llm model`,
      });
    }
  });

/** True when a `runtime.model` object is the single form (see the comment above). */
function isSingleModelForm(value: JsonObject): boolean {
  return (
    Object.keys(value).length === 0 ||
    RESERVED_MODEL_ALIASES.some((key) => key in value)
  );
}

/** True when `key` is one of {@link RESERVED_MODEL_ALIASES}. */
function isReservedModelKey(key: string): boolean {
  return RESERVED_MODEL_ALIASES.some((reserved) => reserved === key);
}

/**
 * `runtime.model` in either form, always parsed to the alias form. A single
 * form that also carries an object-valued key is an author mixing the two
 * forms; it is refused rather than silently dropping the would-be alias. Any
 * other unknown key in the single form is stripped, as it always was, so
 * published manifests keep parsing.
 */
const ModelSchema = z
  .custom<ModelBlockInput>()
  .pipe(JsonObjectSchema)
  .transform((block, ctx) => {
    if (!isSingleModelForm(block)) {
      return parseNested(ModelAliasMapSchema, block, ctx);
    }
    const mixed = Object.keys(block).find(
      (key) =>
        !isReservedModelKey(key) &&
        JsonObjectSchema.safeParse(block[key]).success,
    );
    if (mixed !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: [mixed],
        message: `recommended and capabilities are reserved for the single form and cannot be combined with aliases; move them under a "${DEFAULT_MODEL_ALIAS}" alias`,
      });
      return z.NEVER;
    }
    const single = parseNested(SingleModelSchema, block, ctx);
    const slot: LlmModelSlot = {
      type: "llm",
      capabilities: single.capabilities,
      optional: false,
    };
    if (single.recommended !== undefined) slot.recommended = single.recommended;
    return { [DEFAULT_MODEL_ALIAS]: slot };
  });

/**
 * The `runtime.model` schema on its own, for callers that receive a model
 * block outside a whole manifest (the backend's local-descriptor launch
 * rebuilds one from wire slots). Same rules and output as inside a manifest.
 */
export const ModelBlockSchema = ModelSchema;

/**
 * The `default` alias of a parsed `runtime.model`, or undefined when the
 * manifest declares no model block or no `default` alias. This is the text
 * model every consumer that predates aliases means by "the agent's model".
 */
export function defaultModelSlot(
  model: ModelAliases | undefined,
): LlmModelSlot | undefined {
  const slot = model?.[DEFAULT_MODEL_ALIAS];
  return slot?.type === "llm" ? slot : undefined;
}

/**
 * A parsed slot back in the shape an author writes: `type` only when it is
 * not `llm`, `capabilities` only when non-empty, `optional` only when true,
 * `description` only when set (last, so the web preview's key order matches).
 * Parsing the result yields the same slot, so a composer that rewrites
 * `agent.json` keeps an alias it did not edit without adding default keys.
 */
export function modelSlotToInput(slot: ModelSlot): ModelSlotInput {
  if (slot.type === "systemone") {
    const input: ModelSlotInput = { type: "systemone" };
    if (slot.recommended !== undefined) input.recommended = slot.recommended;
    if (slot.capabilities.length > 0) input.capabilities = slot.capabilities;
    if (slot.optional) input.optional = true;
    if (slot.description !== undefined) input.description = slot.description;
    return input;
  }
  if (slot.type === "image") {
    const input: ModelSlotInput = { type: "image" };
    if (slot.recommended !== undefined) input.recommended = slot.recommended;
    if (slot.capabilities.length > 0) input.capabilities = slot.capabilities;
    if (slot.optional) input.optional = true;
    if (slot.description !== undefined) input.description = slot.description;
    return input;
  }
  if (slot.type === "speech") {
    const input: z.input<typeof SpeechModelSlotSchema> = { type: "speech" };
    if (slot.recommended !== undefined) input.recommended = slot.recommended;
    if (slot.capabilities.length > 0) input.capabilities = slot.capabilities;
    if (slot.languages.length > 0) input.languages = slot.languages;
    if (slot.optional) input.optional = true;
    if (slot.description !== undefined) input.description = slot.description;
    return input;
  }
  const input: z.input<typeof LlmModelSlotSchema> = {};
  if (slot.recommended !== undefined) input.recommended = slot.recommended;
  if (slot.capabilities.length > 0) input.capabilities = slot.capabilities;
  if (slot.optional) input.optional = true;
  if (slot.description !== undefined) input.description = slot.description;
  return input;
}

/**
 * Every alias of a parsed `runtime.model` except `default`, in the author's
 * input shape. A composer that edits only the `default` model (the web
 * create/edit form) merges these back so it never drops an alias.
 */
export function nonDefaultModelAliases(
  model: ModelAliases | undefined,
): Record<string, ModelSlotInput> {
  return Object.fromEntries(
    Object.entries(model ?? {})
      .filter(([alias]) => alias !== DEFAULT_MODEL_ALIAS)
      .map(([alias, slot]) => [alias, modelSlotToInput(slot)]),
  );
}

/**
 * The aliases of a parsed `runtime.model` of one type, in declaration order.
 * A harness uses this to decide which tools to offer (for example, a
 * `decide` tool when there is a `systemone` alias, or a `generate_image`
 * tool when there is an `image` alias).
 */
export function modelAliasesOfType(
  model: ModelAliases | undefined,
  type: ModelType,
): string[] {
  return Object.entries(model ?? {})
    .filter(([, slot]) => slot.type === type)
    .map(([alias]) => alias);
}

/**
 * What the platform provides at run time: the model to serve and the grant
 * REQUESTS (memory, mcp, web, userSummary, pay). Requests are what the user
 * consents to at launch, never a ceiling (owner-added capabilities plan).
 * Strict so a leftover legacy key (`harnessConfig`, `customConfig`) in a
 * current-shape manifest is an error rather than silently ignored.
 */
const AgentRuntimeSchema = z.strictObject({
  model: ModelSchema.optional(),
  memory: MemoryGrantsSchema,
  // Portable MCP requirements keyed by authoring namespace.
  mcp: AgentMcpRequirementsSchema.default({}),
  web: WebGrantsSchema,
  userSummary: UserSummaryGrantsSchema,
  pay: PayGrantsSchema,
  schedule: z.array(z.literal("resume")).optional(),
});

/** One host-triggered cron; the host resolves local time and obtains owner consent. */
const AgentScheduleSchema = z
  .strictObject({
    cron: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine(
        (cron) => cron.split(/\s+/u).length === 5,
        "schedule.cron requires five fields without seconds",
      ),
    prompt: z
      .string()
      .min(1)
      .max(MANIFEST_LIMITS.maxSchedulePromptLength)
      .refine(
        (prompt) => !prompt.includes("\u0000"),
        "schedule.prompt cannot contain NUL",
      )
      .optional(),
    promptPath: z
      .string()
      .min(1)
      .max(1024)
      .superRefine((path, ctx) => {
        if (
          path.startsWith("!") ||
          /[*?[\]{}]/u.test(path) ||
          invalidFilesPatternReason(path)
        ) {
          ctx.addIssue({
            code: "custom",
            message: "schedule.promptPath must be a bundle-relative file path",
          });
        }
      })
      .optional(),
  })
  .refine(
    (schedule) =>
      (schedule.prompt === undefined) !== (schedule.promptPath === undefined),
    "schedule requires exactly one of prompt or promptPath",
  );

/**
 * Whether the agent needs the internet: `"*"` (internet on) or `"none"`
 * (internet off, the default). A host enforces it as on or off; the owner may
 * turn internet on at launch for a `"none"` agent (file-format.md §5.1).
 *
 * Retired form: a list of hostnames. Host allowlists cannot be enforced (a
 * guest can reach an allowed host's IP with another site's SNI), so a list
 * reads as `"*"`. Published bundles carry lists and must keep parsing; a
 * malformed list is still refused, as before. `manifestWarnings` reports
 * the retired form so `aex check` and `aex pack` can say so.
 */
const NetworkSchema = z.union([
  z.literal("none"),
  z.literal("*"),
  z
    .array(
      z
        .string()
        .trim()
        .max(253)
        .regex(
          NETWORK_HOST_PATTERN,
          "must be a hostname (no scheme, path, or port; wildcard only as a leading *.)",
        ),
    )
    .max(MANIFEST_LIMITS.maxNetworkHosts)
    .transform(() => "*" as const),
]);

/** The warning for a `network` host list, the retired form read as `"*"`. */
export const RETIRED_NETWORK_LIST_WARNING =
  'agent.json: network as a list of hosts is retired and reads as "*" (internet on); set network to "*" or "none"';

/**
 * The warning for a `stdio` MCP requirement: the schema still parses one,
 * but no host starts the server or supplies its `env` yet
 * (axe/specs/file-format.md §5.1).
 */
export function stdioMcpWarning(key: string): string {
  return `agent.json: runtime.mcp.${key} is a stdio requirement, which no host supports yet: no host starts it or supplies its env. Remove it, and start the server from the agent's own code if it needs one`;
}

/**
 * The `visuals` keys removed from the manifest. A host makes any colour it needs from
 * `visuals.creatorColor`, and no host uses a generated cover. `VisualsSchema`
 * drops them, so an old manifest still parses; `manifestWarnings` names them.
 */
export const REMOVED_VISUALS_KEYS = [
  "agentTextColor",
  "agentChatBubbleColor",
  "agentBackgroundColor",
  "coverSeed",
] as const;

/**
 * The warning for the removed `visuals` keys that a raw `agent.json` still
 * carries, one line that names each key present.
 */
export function removedVisualsWarning(keys: readonly string[]): string {
  const named = keys.map((key) => `visuals.${key}`).join(", ");
  return `agent.json: ${named} ${keys.length === 1 ? "is" : "are"} removed and ignored; a host makes its colours from visuals.creatorColor. Delete ${keys.length === 1 ? "it" : "them"}`;
}

/** The raw `visuals` object, read only to find the removed keys, whatever their values. */
const RawVisualsSchema = z.looseObject({
  visuals: z.record(z.string(), z.unknown()),
});

/** The raw `network` field, read only to tell whether it is the retired list form. */
const RawNetworkFieldSchema = z.looseObject({ network: z.array(z.unknown()) });

/** The raw `runtime.mcp` entries, read only to find `stdio` ones. */
const RawMcpTypesSchema = z.looseObject({
  runtime: z.looseObject({
    mcp: z.record(z.string(), z.looseObject({ type: z.string() })),
  }),
});

/**
 * Non-fatal findings about a raw `agent.json` that `parseManifest` accepts:
 * the retired `network` host list, `stdio` MCP requirements, which no
 * host supports yet, and the removed `visuals` keys (`REMOVED_VISUALS_KEYS`),
 * which the schema drops. Returns an empty list for invalid JSON;
 * `parseManifest` reports that.
 */
export function manifestWarnings(content: string): string[] {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return [];
  }
  const warnings: string[] = [];
  if (RawNetworkFieldSchema.safeParse(json).success) {
    warnings.push(RETIRED_NETWORK_LIST_WARNING);
  }
  const mcp = RawMcpTypesSchema.safeParse(json);
  if (mcp.success) {
    for (const [key, requirement] of Object.entries(mcp.data.runtime.mcp)) {
      if (requirement.type === "stdio") warnings.push(stdioMcpWarning(key));
    }
  }
  const visuals = RawVisualsSchema.safeParse(json);
  if (visuals.success) {
    const removed = REMOVED_VISUALS_KEYS.filter((key) =>
      Object.hasOwn(visuals.data.visuals, key),
    );
    if (removed.length > 0) warnings.push(removedVisualsWarning(removed));
  }
  return warnings;
}

/**
 * The smallest guest the agent can run in (`env.resources`). Each value is a
 * MINIMUM the author needs, never a maximum or a reservation; a host that
 * cannot provide one refuses the launch. Memory and disk are in MiB. Absent means
 * whatever size the host provides. Unknown keys are dropped, like an unknown
 * key of `env` itself, so a manifest a newer producer wrote still parses.
 */
const EnvResourcesSchema = z.object({
  memoryMiB: z
    .number()
    .int()
    .min(MANIFEST_LIMITS.minMemoryMiB)
    .max(MANIFEST_LIMITS.maxMemoryMiB)
    .optional(),
  vcpus: z
    .number()
    .int()
    .min(MANIFEST_LIMITS.minVcpus)
    .max(MANIFEST_LIMITS.maxVcpus)
    .optional(),
  diskMiB: z
    .number()
    .int()
    .min(MANIFEST_LIMITS.minDiskMiB)
    .max(MANIFEST_LIMITS.maxDiskMiB)
    .optional(),
});

/**
 * What the guest image must supply. `target` names a documented profile
 * (arch, libc floor, baseline userland, file-mode and network rules).
 * Packing must preserve an omitted target so the host can choose its guest.
 * `requires` lists tools the guest must provide, by name with an optional
 * `@version` (a bare name means any version);
 * `resources` names the smallest guest the agent can run in.
 * The author vendors anything else the agent needs.
 */
const EnvSchema = z.object({
  target: z.enum(MANIFEST_ENV_TARGETS).optional(),
  requires: z
    .array(
      z
        .string()
        .trim()
        .regex(
          REQUIREMENT_PATTERN,
          "must be a tool name, optionally with @version",
        ),
    )
    .max(MANIFEST_LIMITS.maxRequires)
    .default([]),
  resources: EnvResourcesSchema.optional(),
});

/**
 * Pure metadata: every key optional, no defaults, unknown keys preserved.
 * `harness` names what runs the bundle so the platform can optimize for a
 * known harness (the substrate chooser reads it as a hint); agrt never
 * reads it. `tags` are catalog labels.
 */
const MetaSchema = z.looseObject({
  harness: z
    .string()
    .regex(HARNESS_ID_PATTERN, "must be a lowercase harness id")
    .optional(),
  tags: z
    .array(z.string().trim().min(1).max(MANIFEST_LIMITS.maxTagLength))
    .max(MANIFEST_LIMITS.maxTags)
    .optional(),
});

// The name is an addressable identifier, not a title: it becomes the
// `<name>.axe` file the CLI packs, the `name` half of a `@owner/name` ref, and
// the agent's unique key in a namespace. Validated here, at the earliest
// boundary a name crosses, so a bad one fails at `aex pack` with a message
// about the name rather than later as an unsafe-filename error.
const NameSchema = z.string().superRefine((name, ctx) => {
  const reason = invalidAgentNameReason(name);
  if (reason !== null) {
    ctx.addIssue({
      code: "custom",
      message: `invalid agent name: ${reason}`,
    });
  }
});
/**
 * One `files` pattern. A `!` prefix negates; the rest is a path or glob
 * relative to the bundle root. See `invalidFilesPatternReason` for the rules.
 */
const FilesPatternSchema = z.string().superRefine((pattern, ctx) => {
  const reason = invalidFilesPatternReason(pattern);
  if (reason !== null) {
    ctx.addIssue({ code: "custom", message: `files pattern ${reason}` });
  }
});
/**
 * The ordered allowlist of what `aex pack` ships (axe/specs/file-format.md §5.1).
 * ABSENT means every file under the root; an empty array means only the
 * always-included `agent.json`. Patterns are
 * validated here and applied by the walker (`lock/files-filter.ts`), never by
 * the schema, so browser consumers can parse a manifest without a matcher.
 */
const FilesSchema = z.array(FilesPatternSchema).max(MANIFEST_LIMITS.maxFiles);

// Presentation only; `name` stays the addressable slug.
const DisplayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MANIFEST_LIMITS.maxDisplayNameLength);
/**
 * Where the agent's source code is: an optional https URL checked by
 * `invalidRepoReason` and kept as written. Absent is valid, and nothing may
 * require it (axe/specs/file-format.md §5.1). Presentation only; nothing
 * verifies that the repository holds this agent's source.
 */
const RepoSchema = z.string().superRefine((repo, ctx) => {
  const reason = invalidRepoReason(repo);
  if (reason !== null) {
    ctx.addIssue({ code: "custom", message: reason });
  }
});
/**
 * Where the agent's documentation is: an optional https URL checked by
 * `invalidDocumentationReason` and kept as written (axe/specs/file-format.md
 * §5.1). Presentation only, like `repo`.
 */
const DocumentationSchema = z.string().superRefine((url, ctx) => {
  const reason = invalidDocumentationReason(url);
  if (reason !== null) {
    ctx.addIssue({ code: "custom", message: reason });
  }
});
// Format version of the manifest itself. Bumped when the on-disk shape
// changes in a way the legacy normalizer cannot absorb; decoders must reject
// versions they do not understand (per axe/specs/file-format.md), so this is
// pinned to the only version we support today. Persisted to the
// `agent_bundles.manifest_version` column.
const ManifestVersionSchema = z.literal(1);
const AboutSchema = z.object({
  // Human-facing one-liner. The 140-code-point cap is NOT in this schema (nor
  // in `parseManifest`): a stored manifest published before the cap must still
  // load. The publish validator and `aex pack` enforce it (`summaryLengthError`).
  summary: z.string(),
  description: z.string().optional(),
});
// `z.object` drops unknown keys, so a manifest written before the visuals
// were cut to `icon` and `creatorColor` (with `agentTextColor`,
// `agentChatBubbleColor`, `agentBackgroundColor` or `coverSeed`) still parses
// and loses those keys (axe/specs/file-format.md §5.6).
const VisualsSchema = z.object({
  // The one colour the creator picked. A host makes any other colour it
  // needs (bubble, text, page) from it at paint time; none is stored.
  creatorColor: z
    .string()
    .regex(VISUAL_COLOR_REGEX, "must be rgba() or #hex")
    .optional(), // #9146ff
  icon: z
    .string()
    .regex(
      /^(https?:\/\/.+|(?:\.{0,2}\/)?[^/\\:][^\\:]*)$/,
      "must be a local path or remote URL",
    )
    .optional(), // path local or remote
});

/** The message for a manifest with no `entrypoint`. */
export const MISSING_ENTRYPOINT_MESSAGE =
  "entrypoint is required: set the command that starts the agent, for example bun dist/agent.js. A bundle with no entrypoint (the managed harness) is no longer supported";

/**
 * The start command. Required; an absent key fails with
 * `MISSING_ENTRYPOINT_MESSAGE` instead of zod's generic "expected string".
 */
const EntrypointSchema = z
  .string({
    error: (issue) =>
      issue.input === undefined
        ? MISSING_ENTRYPOINT_MESSAGE
        : "entrypoint must be a string",
  })
  .trim()
  .min(1, MISSING_ENTRYPOINT_MESSAGE);

/**
 * The current manifest shape. `AgentManifestSchema` wraps this in the legacy
 * normalizer; the inner schema is kept separate so composers (the backend and
 * web builders) can type the object they emit as its INPUT shape, before
 * defaults apply.
 */
const CurrentAgentManifestSchema = z.strictObject({
  name: NameSchema,
  displayName: DisplayNameSchema.optional(),
  // SemVer is enforced at pack and publish (`isSemVer`), not here.
  version: z.string(),
  manifestVersion: ManifestVersionSchema,
  about: AboutSchema.optional(),
  visuals: VisualsSchema.optional(),
  repo: RepoSchema.optional(),
  documentation: DocumentationSchema.optional(),
  files: FilesSchema.optional(),
  runtime: AgentRuntimeSchema.optional(),
  schedule: AgentScheduleSchema.optional(),
  network: NetworkSchema.default("none"),
  // Runs once at prepare (before the first serve), in the bundle root.
  setup: z.string().trim().min(1).optional(),
  // The command agrt execs (through `sh -c`) to start the agent. Required:
  // every bundle brings its own process, and this is the source of truth
  // for how a bundle runs.
  entrypoint: EntrypointSchema,
  protocol: z.enum(MANIFEST_PROTOCOLS).default("portal.v1"),
  env: EnvSchema.default({ requires: [] }),
  meta: MetaSchema.optional(),
});

/**
 * The current shape BEFORE defaults apply — what a composer builds and
 * serializes. Optional-with-default keys (`network`, `protocol`, `env`, the
 * runtime grant lists) may be omitted; `parseManifest` fills them in.
 */
export type AgentManifestInput = z.input<typeof CurrentAgentManifestSchema>;
export type AgentMcpRequirement = z.infer<typeof AgentMcpRequirementSchema>;
export type AgentMcpRequirements = z.infer<typeof AgentMcpRequirementsSchema>;

// ---------------------------------------------------------------------------
// Legacy shape (reshape plan §5). Everything below exists so that bundles and
// stored rows published before the reshape keep parsing; nothing new is ever
// written in this shape.
// ---------------------------------------------------------------------------

/**
 * Detects the legacy shape: a `runtime` carrying `capabilities` or `harness`.
 * A manifest with no `runtime` is the same in both shapes and is not legacy.
 * `safeParse(raw).success` answers "is this raw manifest legacy?".
 */
export const LegacyManifestMarkerSchema = z.object({
  runtime: z
    .looseObject({})
    .refine((runtime) => "capabilities" in runtime || "harness" in runtime),
});

/**
 * A legacy stdio requirement carried its env as `Record<name, value>`. The
 * current shape keeps only the names: nothing at run time ever read the
 * values (verified in the reshape plan §6), and a bundle is no place for a
 * secret. Any other requirement passes through for the current schema to
 * validate.
 */
const LegacyMcpRequirementSchema = z.union([
  AgentMcpStdioRequirementSchema.extend({
    env: z
      .record(z.string(), z.string())
      // A legacy key that is not an environment variable name (a bundle
      // could write anything into the map) was never usable; dropping it
      // keeps a stored row readable instead of failing the name rule.
      .transform((env) =>
        Object.keys(env)
          .filter((name) => ENV_VAR_NAME_PATTERN.test(name))
          .slice(0, MANIFEST_LIMITS.maxStdioEnvNames),
      )
      .optional(),
  }),
  AgentMcpRequirementSchema,
]);

/** Legacy `model.recommended` was one string; the current shape is a list. */
const LegacyModelSchema = z.object({
  recommended: z
    .union([
      z
        .string()
        .trim()
        .min(1)
        .transform((model) => [model]),
      RecommendedModelsSchema,
    ])
    .optional(),
  capabilities: ModelCapabilitiesSchema,
});

/** The message for a legacy manifest that names the managed harness. */
export const LEGACY_MANAGED_HARNESS_MESSAGE =
  "legacy runtime.harness angie (the managed harness) is no longer supported: repack the agent with an entrypoint";

/**
 * The legacy `runtime` block. Strict, so a manifest that mixes legacy keys
 * with current-shape runtime keys (`memory`, `mcp`, ...) is rejected as an
 * unrecognized key rather than guessed at. `harnessConfig` is accepted only
 * so that an `angie` manifest reaches the clear refusal below.
 */
const LegacyRuntimeSchema = z
  .strictObject({
    harness: z.enum(["angie", "custom"], {
      error: 'legacy runtime.harness must be "angie" or "custom"',
    }),
    capabilities: z
      .object({
        memory: MemoryGrantsSchema,
        mcp: z
          .record(AgentMcpRequirementKeySchema, LegacyMcpRequirementSchema)
          .default({}),
        web: WebGrantsSchema,
        userSummary: UserSummaryGrantsSchema,
        pay: PayGrantsSchema,
      })
      // Input-side default: an absent block gets every grant list's default.
      .prefault({}),
    model: LegacyModelSchema.optional(),
    harnessConfig: z.looseObject({}).optional(),
    customConfig: z
      .object({
        buildCommand: z.string().optional(),
        entrypoint: z.string(),
      })
      .optional(),
  })
  // `angie` was the v1 alias for the managed harness, which no longer
  // exists: such a bundle has nothing to run, so it is refused. A "custom"
  // harness needs a customConfig (with an entrypoint to exec).
  .superRefine((runtime, ctx) => {
    if (runtime.harness === "angie") {
      ctx.addIssue({
        code: "custom",
        path: ["harness"],
        message: LEGACY_MANAGED_HARNESS_MESSAGE,
      });
      return;
    }
    if (!runtime.customConfig) {
      ctx.addIssue({
        code: "custom",
        path: ["customConfig"],
        message: 'runtime.harness "custom" requires a customConfig',
      });
    }
  });

/**
 * The legacy manifest, parsed and MAPPED onto the current input shape (the
 * §5 table): grant lists flattened, `customConfig` → `entrypoint`/`setup`,
 * `harnessConfig` dropped. Only the `custom` harness reaches the transform.
 * Strict at the top level, so a legacy manifest that also carries
 * current-shape keys (`entrypoint`, `env`, `meta`, ...) is rejected as mixed.
 */
const LegacyAgentManifestSchema = z
  .strictObject({
    name: NameSchema,
    displayName: DisplayNameSchema.optional(),
    version: z.string(),
    manifestVersion: ManifestVersionSchema,
    about: AboutSchema.optional(),
    visuals: VisualsSchema.optional(),
    // Not legacy keys, but an author may add the allowlist or the source
    // repository to a manifest they never reshaped; they pass through
    // untouched.
    repo: RepoSchema.optional(),
    documentation: DocumentationSchema.optional(),
    files: FilesSchema.optional(),
    runtime: LegacyRuntimeSchema,
  })
  .transform((legacy, ctx): AgentManifestInput => {
    const { runtime } = legacy;
    // The runtime refinement already refused a manifest without one; this
    // narrows the type.
    if (!runtime.customConfig) {
      ctx.addIssue({ code: "custom", message: LEGACY_MANAGED_HARNESS_MESSAGE });
      return z.NEVER;
    }
    return {
      name: legacy.name,
      displayName: legacy.displayName,
      version: legacy.version,
      manifestVersion: legacy.manifestVersion,
      about: legacy.about,
      visuals: legacy.visuals,
      repo: legacy.repo,
      documentation: legacy.documentation,
      files: legacy.files,
      runtime: { ...runtime.capabilities, model: runtime.model },
      entrypoint: runtime.customConfig.entrypoint,
      setup: runtime.customConfig.buildCommand,
    };
  });

/**
 * The manifest schema: accepts the current shape and the legacy shape, and
 * always yields the current shape (defaults applied, legacy keys normalized).
 * The legacy branch's issues are re-reported on the outer parse so a
 * publisher sees the real problem, not "unrecognized key: capabilities".
 */
export const AgentManifestSchema = z.preprocess((value, ctx) => {
  if (!LegacyManifestMarkerSchema.safeParse(value).success) return value;
  const legacy = LegacyAgentManifestSchema.safeParse(value);
  if (legacy.success) return legacy.data;
  for (const issue of legacy.error.issues) {
    ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
  }
  return z.NEVER;
}, CurrentAgentManifestSchema);

/** The parsed manifest: the current shape with every default applied. */
export type AgentManifest = z.output<typeof AgentManifestSchema>;

/**
 * Returns true when a string URL has an http(s) protocol.
 */
function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Returns true when a string URL does not include userinfo credentials.
 */
function hasNoEmbeddedCredentials(value: string): boolean {
  try {
    const url = new URL(value);
    return url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/**
 * Returns a copy of a manifest with HTTP MCP URLs canonicalized for packing.
 */
export function normalizeManifestMcpUrls(
  manifest: AgentManifest,
): AgentManifest {
  const runtime = manifest.runtime;
  if (!runtime) {
    return manifest;
  }
  const normalizedRequirements = Object.fromEntries(
    Object.entries(runtime.mcp).map(([key, requirement]) => [
      key,
      requirement.type === "http"
        ? { ...requirement, url: normalizeMcpHttpUrl(requirement.url) }
        : requirement,
    ]),
  );
  return {
    ...manifest,
    runtime: { ...runtime, mcp: normalizedRequirements },
  };
}

/**
 * The length of an `about.summary` as the cap counts it: Unicode code points
 * after trim, not UTF-16 units or graphemes (axe/specs/file-format.md section
 * 5.1).
 */
export function summaryLength(summary: string): number {
  return Array.from(summary.trim()).length;
}

/**
 * Returns the error text when `summary` is over the cap
 * (`MANIFEST_LIMITS.maxSummaryLength`), else `undefined`. A publish-time rule
 * like SemVer: the publish validator and `aex pack` call it; `parseManifest`
 * does not, so a stored manifest from before the cap still loads.
 */
export function summaryLengthError(
  summary: string | undefined,
): string | undefined {
  if (summary === undefined) return undefined;
  const length = summaryLength(summary);
  if (length <= MANIFEST_LIMITS.maxSummaryLength) return undefined;
  return `about.summary must be ${MANIFEST_LIMITS.maxSummaryLength} characters or fewer (yours is ${length})`;
}

/**
 * Parse and validate the raw contents of an `agent.json` manifest.
 *
 * Performs JSON parsing followed by zod schema validation (which absorbs the
 * legacy shape). Throws an `Error` with an `agent.json:`-prefixed message on
 * either malformed JSON or a schema violation, so callers can surface a single
 * user-facing error regardless of the failure mode.
 */
export function parseManifest(content: string): AgentManifest {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch (cause) {
    const error = z.instanceof(Error).safeParse(cause);
    const message = error.success ? error.data.message : "unknown JSON error";
    throw new Error(`agent.json: invalid JSON — ${message}`);
  }
  const result = AgentManifestSchema.safeParse(json);
  if (!result.success) {
    throw new Error(`agent.json: ${result.error.message}`);
  }
  return result.data;
}
