// Runs the shared request schema vectors in
// axe/specs/request-schema-vectors.json: each schema is in the profile
// (`requestSchemaProblems`), each request is accepted or refused as the
// vector says, and each refused request is at fault in exactly the one field
// its `param` names. The requests are checked with a general JSON Schema
// 2020-12 validator (typebox), not with code of this package: a schema of the
// profile is plain JSON Schema, and the vectors must hold for any validator.

import { describe, expect, test } from "bun:test";
import { Value } from "typebox/value";
import { z } from "zod";
import vectors from "../../../vendor/protocols/axe/specs/request-schema-vectors.json";
import {
  isRequestSchema,
  REQUEST_SCHEMA_DIALECT,
  REQUEST_SCHEMA_KEYWORDS,
  requestSchemaProblems,
} from "./request-schema";

/**
 * Reads a vector's value as plain JSON, the type the profile checker takes.
 * The JSON import types each vector as a union with absent keys, which is
 * not that type.
 */
const Json = z.json();

/** One request of a vector, as the JSON file holds it. */
type VectorRequest =
  (typeof vectors.schemas)[number]["invalid"][number]["request"];

/** One schema of a vector, as the JSON file holds it. */
type VectorSchema = (typeof vectors.schemas)[number]["schema"];

/**
 * The top-level fields a validator blames for `request`, each once. A fault
 * of the body itself (it is not an object) is the empty name.
 */
function fieldsAtFault(schema: VectorSchema, request: VectorRequest): string[] {
  const fields = new Set<string>();
  for (const error of Value.Errors(schema, request)) {
    const [, first] = error.instancePath.split("/");
    if (first !== undefined) fields.add(first);
    else if (error.keyword === "required") {
      for (const name of error.params.requiredProperties) fields.add(name);
    } else if (error.keyword === "additionalProperties") {
      for (const name of error.params.additionalProperties) fields.add(name);
    } else fields.add("");
  }
  return [...fields];
}

describe("request schema shared vectors", () => {
  for (const entry of vectors.schemas) {
    describe(entry.name, () => {
      test("the schema is in the profile", () => {
        expect(requestSchemaProblems(Json.parse(entry.schema))).toEqual([]);
        expect(entry.schema.$schema).toBe(REQUEST_SCHEMA_DIALECT);
      });

      for (const vector of entry.valid) {
        test(`valid: ${vector.name}`, () => {
          expect([...Value.Errors(entry.schema, vector.request)]).toEqual([]);
        });
      }

      for (const vector of entry.invalid) {
        test(`invalid: ${vector.name}`, () => {
          expect(Value.Check(entry.schema, vector.request)).toBe(false);
          expect(fieldsAtFault(entry.schema, vector.request)).toEqual([
            vector.param,
          ]);
        });
      }

      test("every default is a value the schema accepts", () => {
        const defaults = Object.fromEntries(
          Object.entries(entry.schema.properties).flatMap(([name, field]) =>
            "default" in field ? [[name, field.default]] : [],
          ),
        );
        const required = Object.fromEntries(
          entry.valid
            .slice(0, 1)
            .flatMap((vector) => Object.entries(vector.request))
            .filter(([name]) => entry.schema.required.includes(name)),
        );
        expect(Value.Check(entry.schema, { ...required, ...defaults })).toBe(
          true,
        );
      });
    });
  }

  for (const vector of vectors.notInProfile) {
    test(`not in the profile: ${vector.name}`, () => {
      const document = Json.parse(vector.document);
      expect(requestSchemaProblems(document).length).toBeGreaterThan(0);
      expect(isRequestSchema(document)).toBe(false);
    });
  }
});

describe("the request schema profile", () => {
  /** A schema that uses every keyword of the profile at least once. */
  const everyKeyword = {
    $schema: REQUEST_SCHEMA_DIALECT,
    type: "object",
    required: ["model"],
    additionalProperties: false,
    description: "A request.",
    properties: {
      model: { const: "art" },
      prompt: { type: "string", minLength: 1, maxLength: 9, pattern: "^a" },
      n: { type: "integer", minimum: 1, maximum: 4, default: 1 },
      size: { anyOf: [{ enum: ["auto"] }, { type: "string" }] },
      images: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        items: { type: "string" },
      },
      labels: {
        type: "object",
        minProperties: 1,
        maxProperties: 3,
        additionalProperties: { type: "string" },
      },
    },
  };

  test("a schema with every keyword of the list is in the profile", () => {
    expect(requestSchemaProblems(Json.parse(everyKeyword))).toEqual([]);
    const used = new Set<string>();
    JSON.stringify(everyKeyword, (key, value) => {
      used.add(key);
      return value;
    });
    for (const keyword of REQUEST_SCHEMA_KEYWORDS) {
      expect(used.has(keyword)).toBe(true);
    }
  });

  test("a keyword outside the list is refused at any depth, with its path", () => {
    const document = Json.parse({
      ...everyKeyword,
      properties: {
        ...everyKeyword.properties,
        images: { type: "array", items: { type: "string", format: "uri" } },
      },
    });
    expect(requestSchemaProblems(document)).toEqual([
      '/properties/images/items: Unrecognized key: "format"',
    ]);
  });

  test("additionalProperties is a boolean or a schema of the profile", () => {
    /** The every-keyword schema with a map whose values are `values`. */
    const withMap = (values: z.infer<typeof Json>) =>
      Json.parse({
        ...everyKeyword,
        properties: {
          ...everyKeyword.properties,
          labels: { type: "object", additionalProperties: values },
        },
      });
    expect(requestSchemaProblems(withMap({ type: "string" }))).toEqual([]);
    expect(
      requestSchemaProblems(withMap({ type: "string", format: "uri" })),
    ).toEqual([
      '/properties/labels/additionalProperties: Unrecognized key: "format"',
    ]);
    expect(
      requestSchemaProblems(
        withMap({ type: "object", properties: {}, required: ["id"] }),
      ),
    ).toEqual([
      '/properties/labels/additionalProperties/required: requires "id", which properties does not describe',
    ]);
  });

  test("a required name must be a key of properties itself, once", () => {
    const fields = { model: { const: "art" }, toString: { type: "string" } };
    const root = { $schema: REQUEST_SCHEMA_DIALECT, type: "object" };
    // `toString` is a name every object inherits. It counts only when the
    // schema lists it.
    expect(
      requestSchemaProblems(
        Json.parse({ ...root, properties: fields, required: ["toString"] }),
      ),
    ).toEqual([]);
    expect(
      requestSchemaProblems(
        Json.parse({ ...root, properties: {}, required: ["toString"] }),
      ),
    ).toEqual([
      '/required: requires "toString", which properties does not describe',
    ]);
    // An empty list and a list of different names are fine; a repeat is not,
    // at the root and in a nested schema.
    for (const required of [[], ["model"], ["model", "toString"]]) {
      expect(
        requestSchemaProblems(
          Json.parse({ ...root, properties: fields, required }),
        ),
      ).toEqual([]);
    }
    expect(
      requestSchemaProblems(
        Json.parse({
          ...root,
          properties: fields,
          required: ["model", "model"],
        }),
      ),
    ).toEqual(['/required: names "model" more than once']);
    expect(
      requestSchemaProblems(
        Json.parse({
          ...root,
          properties: {
            item: {
              type: "object",
              properties: { url: { type: "string" } },
              required: ["url", "url"],
            },
          },
        }),
      ),
    ).toEqual(['/properties/item/required: names "url" more than once']);
  });

  test("a problem names the place in the document", () => {
    const otherDialect = Json.parse({ ...everyKeyword, $schema: "draft-07" });
    expect(requestSchemaProblems(otherDialect)).toEqual([
      `/$schema: must be "${REQUEST_SCHEMA_DIALECT}"`,
    ]);
    const unknownRequired = Json.parse({
      ...everyKeyword,
      required: ["model", "seed"],
    });
    expect(requestSchemaProblems(unknownRequired)).toEqual([
      '/required: requires "seed", which properties does not describe',
    ]);
  });
});
