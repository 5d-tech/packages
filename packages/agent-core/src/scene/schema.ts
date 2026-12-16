// A small JSON Schema checker for a scene kit's contract. It runs in the
// agent and in the scene, so it imports types only. It covers the schemas
// that TypeBox's `Type` builds for JSON data: `type` (one or a list),
// `const`, `enum`, `anyOf` and `oneOf` (either one matching), `properties`,
// `required`, `additionalProperties`, `items`, `minLength`, `maxLength`,
// `pattern`, `minimum`, `maximum`, `minItems` and `maxItems`. A keyword it
// does not know is ignored, so an unknown schema accepts more, never less.

import type { JsonObject, JsonValue } from "@portal-protocol/core/v1";
import { isRecord, readNumber, readString } from "../json.ts";

/** A JSON Schema as JSON (a TypeBox schema passed through JSON). */
export type Schema = JsonObject;

/** The JSON type names a value has: an integer is also a number. */
function typesOf(value: JsonValue): string[] {
  if (value === null) return ["null"];
  if (Array.isArray(value)) return ["array"];
  if (isRecord(value)) return ["object"];
  if (readString(value) !== undefined) return ["string"];
  if (readNumber(value) !== undefined)
    return Number.isInteger(value) ? ["integer", "number"] : ["number"];
  return ["boolean"];
}

const show = (path: string) => (path === "" ? "the value" : path);
const same = (a: JsonValue | undefined, b: JsonValue) =>
  JSON.stringify(a) === JSON.stringify(b);
const list = (value: JsonValue | undefined) =>
  Array.isArray(value) ? value : undefined;

/** Why `value` does not match `schema`, or undefined when it does. */
export function schemaError(
  schema: Schema | undefined,
  value: JsonValue,
  path = "",
): string | undefined {
  if (schema === undefined) return undefined;
  const where = show(path);
  if (Object.hasOwn(schema, "const") && !same(schema.const, value))
    return `${where} must be ${JSON.stringify(schema.const)}`;
  const options = list(schema.enum);
  if (options && !options.some((option) => same(option, value)))
    return `${where} must be one of ${options.map((option) => JSON.stringify(option)).join(", ")}`;
  const anyOf = list(schema.anyOf) ?? list(schema.oneOf);
  if (anyOf) {
    const errors = anyOf.map((option) =>
      isRecord(option) ? schemaError(option, value, path) : undefined,
    );
    if (!errors.includes(undefined)) return errors[0];
  }
  if (schema.type !== undefined) {
    const wanted = list(schema.type) ?? [schema.type];
    const has = typesOf(value);
    if (!wanted.some((type) => has.includes(String(type))))
      return `${where} must be ${wanted.join(" or ")}`;
  }
  const text = readString(value);
  if (text !== undefined) return stringError(schema, text, where);
  const number = readNumber(value);
  if (number !== undefined) return numberError(schema, number, where);
  if (Array.isArray(value)) return arrayError(schema, value, path);
  if (isRecord(value)) return objectError(schema, value, path);
  return undefined;
}

function stringError(schema: Schema, value: string, where: string) {
  const length = [...value].length;
  const min = readNumber(schema.minLength);
  const max = readNumber(schema.maxLength);
  const pattern = readString(schema.pattern);
  if (min !== undefined && length < min)
    return `${where} must have at least ${min} characters`;
  if (max !== undefined && length > max)
    return `${where} must have at most ${max} characters`;
  if (pattern !== undefined && !new RegExp(pattern, "u").test(value))
    return `${where} must match ${pattern}`;
  return undefined;
}

function numberError(schema: Schema, value: number, where: string) {
  const min = readNumber(schema.minimum);
  const max = readNumber(schema.maximum);
  if (min !== undefined && value < min)
    return `${where} must be at least ${min}`;
  if (max !== undefined && value > max)
    return `${where} must be at most ${max}`;
  return undefined;
}

function arrayError(schema: Schema, value: JsonValue[], path: string) {
  const where = show(path);
  const min = readNumber(schema.minItems);
  const max = readNumber(schema.maxItems);
  if (min !== undefined && value.length < min)
    return `${where} must have at least ${min} items`;
  if (max !== undefined && value.length > max)
    return `${where} must have at most ${max} items`;
  const items = schema.items;
  if (!isRecord(items)) return undefined;
  for (const [index, item] of value.entries()) {
    const error = schemaError(items, item, `${path}[${index}]`);
    if (error) return error;
  }
  return undefined;
}

function objectError(schema: Schema, value: JsonObject, path: string) {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const extra = schema.additionalProperties;
  const at = (key: string) => (path === "" ? key : `${path}.${key}`);
  for (const key of list(schema.required) ?? []) {
    const name = readString(key);
    if (name !== undefined && !Object.hasOwn(value, name))
      return `${at(name)} is missing`;
  }
  for (const [key, item] of Object.entries(value)) {
    const property = properties[key];
    if (isRecord(property)) {
      const error = schemaError(property, item, at(key));
      if (error) return error;
    } else if (extra === false) return `${at(key)} is not expected`;
    else if (isRecord(extra)) {
      const error = schemaError(extra, item, at(key));
      if (error) return error;
    }
  }
  return undefined;
}

/** The TypeScript type a schema describes, as source text. `Json` stands
 * for any JSON value. */
export function schemaType(schema: Schema | undefined, indent = ""): string {
  if (schema === undefined) return "Json";
  if (Object.hasOwn(schema, "const")) return JSON.stringify(schema.const);
  const options = list(schema.enum);
  if (options)
    return options.map((option) => JSON.stringify(option)).join(" | ");
  const anyOf = list(schema.anyOf) ?? list(schema.oneOf);
  if (anyOf)
    return anyOf
      .map((option) => (isRecord(option) ? schemaType(option, indent) : "Json"))
      .join(" | ");
  const types = list(schema.type) ?? [schema.type ?? null];
  return types
    .map((type) => typeName(schema, String(type), indent))
    .join(" | ");
}

function typeName(schema: Schema, type: string, indent: string): string {
  switch (type) {
    case "string":
    case "boolean":
    case "null":
      return type;
    case "number":
    case "integer":
      return "number";
    case "array": {
      const items = isRecord(schema.items)
        ? schemaType(schema.items, indent)
        : "Json";
      return `${items.includes(" | ") ? `(${items})` : items}[]`;
    }
    case "object":
      return objectType(schema, indent);
    default:
      return "Json";
  }
}

function objectType(schema: Schema, indent: string): string {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set((list(schema.required) ?? []).map(String));
  const inner = `${indent}  `;
  const lines = Object.entries(properties).map(([key, property]) => {
    const name = /^[A-Za-z_$][\w$]*$/u.test(key) ? key : JSON.stringify(key);
    const optional = required.has(key) ? "" : "?";
    const type = isRecord(property) ? schemaType(property, inner) : "Json";
    return `${inner}${name}${optional}: ${type};`;
  });
  if (lines.length === 0)
    return schema.additionalProperties === false
      ? "Record<string, never>"
      : "Record<string, Json>";
  return `{\n${lines.join("\n")}\n${indent}}`;
}
