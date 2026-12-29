// Streamable HTTP request metadata shared by the runtime client and provider.
import { z } from "zod";

type Json = z.core.util.JSONType;
type Schema = Record<string, Json>;
const types = { string: z.string(), integer: z.int(), boolean: z.boolean() };
const token = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u);

export interface HeaderParameter {
  name: string;
  path: string[];
  kind: keyof typeof types;
}

/** JSON object keys can be arbitrary strings, including schema keywords. */
function object(value: Json | undefined): value is Schema {
  return Object.prototype.toString.call(value) === "[object Object]";
}

/** Visit annotations even off the properties path. Map keys and literal data
 * such as defaults and examples are never schema keywords. */
export function visitHeaderAnnotations(
  schema: Json,
  visit: (node: Schema, path: string[] | undefined) => void,
) {
  /** Only a properties edge extends a reachable path. */
  function walk(node: Json, path?: string[]) {
    if (!object(node)) return;
    if (Object.hasOwn(node, "x-mcp-header")) visit(node, path);
    for (const [key, child] of Object.entries(node)) {
      switch (key) {
        case "properties":
        case "$defs":
        case "definitions":
        case "patternProperties":
        case "dependentSchemas":
        case "dependencies":
          if (object(child))
            for (const [name, sub] of Object.entries(child))
              walk(
                sub,
                key === "properties" && path ? [...path, name] : undefined,
              );
          break;
        case "default":
        case "examples":
        case "enum":
        case "const":
          break;
        default:
          if (Array.isArray(child)) {
            for (const item of child) walk(item);
          } else walk(child);
      }
    }
  }
  walk(schema, []);
}

/** Reject the whole definition if even one annotation is ambiguous. */
export function headerParameters(schema: Json): HeaderParameter[] {
  const fields = new Map<string, HeaderParameter>();
  visitHeaderAnnotations(schema, (node, path) => {
    if (!path?.length) throw new Error("Invalid x-mcp-header path");
    const suffix = token.safeParse(node["x-mcp-header"]).data;
    if (!suffix) throw new Error("Invalid x-mcp-header token");
    const name = `mcp-param-${suffix.toLowerCase()}`;
    if (fields.has(name)) throw new Error("Duplicate x-mcp-header");
    const kind = node.type;
    if (kind !== "string" && kind !== "boolean" && kind !== "integer")
      throw new Error("Invalid x-mcp-header type");
    fields.set(name, { name, path, kind });
  });
  return [...fields.values()];
}

/** Extract primitive values without coercing arguments or following prototypes. */
export function parameterValues(fields: HeaderParameter[], args: Schema) {
  const values = new Map<string, string | number | boolean>();
  for (const { name, path, kind } of fields) {
    let value: Json | undefined = args;
    for (const key of path) {
      value =
        object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
    }
    if (value === undefined || value === null) continue;
    const parsed = types[kind].safeParse(value);
    if (!parsed.success) return undefined;
    values.set(name, parsed.data);
  }
  return values;
}

/** The sentinel is case sensitive and escapes itself exactly once. */
function encoded(text: string) {
  return text.startsWith("=?base64?") && text.endsWith("?=");
}

/** Use canonical padded Base64 for both encoding and validation. */
function sentinel(text: string) {
  return `=?base64?${Buffer.from(text).toString("base64")}?=`;
}

/** Encode both Mcp-Name and Mcp-Param-* before HTTP can trim whitespace. */
export function headerValue(text: string): string {
  if (/^[\t -~]*$/u.test(text) && text.trim() === text && !encoded(text))
    return text;
  return sentinel(text);
}

/** Round-trip the bytes to reject malformed UTF-8 and permissive Base64 decodes. */
export function headerText(header: string | null): string | undefined {
  if (header === null || !/^[\t -~]*$/u.test(header)) return undefined;
  if (!encoded(header)) return header;
  const payload = header.slice("=?base64?".length, -2);
  const text = Buffer.from(payload, "base64").toString("utf8");
  return sentinel(text) === header ? text : undefined;
}
