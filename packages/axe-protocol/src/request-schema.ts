// The request schema profile: the part of JSON Schema 2020-12 that a host may
// use for the request schemas it serves in `rt://info`
// (axe/specs/RuntimeMCP.md, "Request schemas"). A request schema describes
// the body one model broker route accepts for one model alias, so that the
// broker and the agent read the same document.
//
// The profile is small on purpose. LLM tool definitions accept only part of
// JSON Schema, and a client must be able to use a request schema's
// `properties` as the parameters of a tool without translating them. So the
// profile is one dialect, a fixed keyword list, and nothing that needs a
// reference or a condition (`$ref`, `oneOf`, `if`). `additionalProperties`
// can be a schema, so a schema can describe a map whose keys the client
// chooses (the questions of a SystemOne request).
//
// This module checks that a document is in the profile. It does not check a
// request against a schema: every schema in the profile is plain JSON Schema,
// so any 2020-12 validator does that.

import { z } from "zod";

/** The JSON Schema dialect every request schema declares in `$schema`. */
export const REQUEST_SCHEMA_DIALECT =
  "https://json-schema.org/draft/2020-12/schema";

/**
 * The keywords a request schema may use, at its root and in every schema
 * nested in it. The root also carries `$schema`.
 */
export const REQUEST_SCHEMA_KEYWORDS = [
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "default",
  "description",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "anyOf",
] as const;

/** The values `type` takes: one JSON Schema type name, never a list. */
export const REQUEST_SCHEMA_TYPES = [
  "object",
  "array",
  "string",
  "integer",
  "number",
  "boolean",
  "null",
] as const;

/** A whole number that is zero or more, for the length and count keywords. */
const CountSchema = z.int().min(0);

/** True when `pattern` is a regular expression ECMAScript accepts. */
function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern, "u");
    return true;
  } catch {
    return false;
  }
}

/**
 * The keywords of one schema in the profile. Strict, so a keyword outside
 * {@link REQUEST_SCHEMA_KEYWORDS} is refused wherever it is. The nested
 * schemas (`properties`, `items`, `anyOf`, and `additionalProperties` when it
 * is a schema) follow the same rules.
 */
const RequestSchemaKeywordsSchema = z.strictObject({
  type: z.enum(REQUEST_SCHEMA_TYPES).optional(),
  get properties() {
    return z.record(z.string(), RequestSchemaNodeSchema).optional();
  },
  required: z.array(z.string()).optional(),
  get additionalProperties() {
    return z.union([z.boolean(), RequestSchemaNodeSchema]).optional();
  },
  get items() {
    return RequestSchemaNodeSchema.optional();
  },
  enum: z.array(z.json()).min(1).optional(),
  const: z.json().optional(),
  default: z.json().optional(),
  description: z.string().optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  minLength: CountSchema.optional(),
  maxLength: CountSchema.optional(),
  pattern: z
    .string()
    .refine(compiles, { error: "is not a regular expression" })
    .optional(),
  minItems: CountSchema.optional(),
  maxItems: CountSchema.optional(),
  minProperties: CountSchema.optional(),
  maxProperties: CountSchema.optional(),
  get anyOf() {
    return z.array(RequestSchemaNodeSchema).min(1).optional();
  },
});

/**
 * Reports each `required` name that `properties` does not describe (a field
 * the agent must send and cannot learn the values of), and each name that
 * `required` has more than once (JSON Schema wants them unique). A name is
 * described only by a key of `properties` itself: a name such as `toString`,
 * which every object inherits, is not described unless the schema lists it.
 */
function checkRequiredNames(
  node: z.output<typeof RequestSchemaKeywordsSchema>,
  ctx: z.RefinementCtx,
): void {
  const described = new Set(Object.keys(node.properties ?? {}));
  const seen = new Set<string>();
  for (const name of node.required ?? []) {
    if (seen.has(name)) {
      ctx.addIssue({
        code: "custom",
        path: ["required"],
        message: `names "${name}" more than once`,
      });
      continue;
    }
    seen.add(name);
    if (described.has(name)) continue;
    ctx.addIssue({
      code: "custom",
      path: ["required"],
      message: `requires "${name}", which properties does not describe`,
    });
  }
}

/** One schema in the profile, at any depth below the root. */
const RequestSchemaNodeSchema =
  RequestSchemaKeywordsSchema.superRefine(checkRequiredNames);

/**
 * A request schema: the root of the document. It is an object schema that
 * declares the dialect and describes its fields. `$schema` is a root-only
 * keyword, as in JSON Schema.
 */
const RequestSchemaSchema = RequestSchemaKeywordsSchema.extend({
  $schema: z.literal(REQUEST_SCHEMA_DIALECT, {
    error: `must be "${REQUEST_SCHEMA_DIALECT}"`,
  }),
  type: z.literal("object", { error: 'must be "object"' }),
  get properties() {
    return z.record(z.string(), RequestSchemaNodeSchema, {
      error: "must describe the request's fields",
    });
  },
}).superRefine(checkRequiredNames);

/** One schema of the profile, at any depth. */
export type RequestSchemaNode = z.output<typeof RequestSchemaNodeSchema>;

/** A request schema: a profile schema whose root is an object schema. */
export type RequestSchema = z.output<typeof RequestSchemaSchema>;

/** Any JSON value: what a request schema is before it is checked. */
type Json = z.output<ReturnType<typeof z.json>>;

/**
 * The reasons `document` is not a request schema, each as
 * `<path>: <reason>` with a `/`-separated path into the document (`/` is the
 * root). Empty when the document is in the profile.
 */
export function requestSchemaProblems(document: Json): string[] {
  const result = RequestSchemaSchema.safeParse(document);
  if (result.success) return [];
  const problems = result.error.issues.map(
    (issue) => `/${issue.path.join("/")}: ${issue.message}`,
  );
  return [...new Set(problems)];
}

/** True when `document` is a request schema of the profile. */
export function isRequestSchema(document: Json): boolean {
  return requestSchemaProblems(document).length === 0;
}
