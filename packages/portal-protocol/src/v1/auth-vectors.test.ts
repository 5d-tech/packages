// Holds the TypeScript auth helpers to the shared vectors in
// portal/specs/auth-vectors.json: how it reads challenges, forms protocol
// roots and metadata URLs, runs the resource check, and judges card `auth`,
// `authorization` payloads and session IDs.

import { expect, test } from "bun:test";
import vectors from "../../../../vendor/protocols/portal/specs/auth-vectors.json";
import {
  authorizationServerMetadataUrls,
  bearerChallenge,
  isValidSessionId,
  parseBearerChallenge,
  protectedResourceMetadataUrl,
  protocolRoot,
  resourceMatches,
} from "./auth.ts";
import { parseCardAuth, parseLegacyCardAuth } from "./card.ts";
import type { JsonValue } from "./types.ts";
import {
  isJsonObject,
  parseAuthorizationRequest,
  parseJsonText,
} from "./wire.ts";

interface Vector {
  name: string;
  kind: string;
  header?: string;
  params?: Partial<Record<string, string>> | null;
  baseUrl?: string;
  protocolRoot?: string;
  metadataUrl?: string | null;
  issuer?: string;
  urls?: string[] | null;
  resource?: string;
  matches?: boolean;
  value?: unknown;
  valid?: boolean;
  methods?: unknown[];
}

/** A vector's `value`, re-read through the wire JSON parser. */
function jsonValue(vector: Vector): JsonValue | undefined {
  return parseJsonText(JSON.stringify(vector.value));
}

/** Returns a vector field, or fails the test when the file lacks it. */
function field<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`vector has no ${name}`);
  return value;
}

/** A member of a vector's `value` object, or fails the test when the
 * value is not an object or lacks it. */
function memberOf(vector: Vector, name: string): JsonValue {
  const value = jsonValue(vector);
  if (!isJsonObject(value) || value[name] === undefined)
    throw new Error(`vector value has no ${name}`);
  return value[name];
}

for (const entry of vectors) {
  const vector: Vector = entry;
  test(`auth vector: ${vector.name}`, () => {
    switch (vector.kind) {
      case "challenge": {
        const params = parseBearerChallenge(field(vector.header, "header"));
        expect<Vector["params"]>(params).toEqual(vector.params ?? undefined);
        if (params !== undefined) {
          // Forming a challenge from the parameters reads back to them.
          const formed = bearerChallenge(params);
          expect(parseBearerChallenge(formed ?? "")).toEqual(params);
        }
        return;
      }
      case "protocolRoot":
        expect(protocolRoot(field(vector.baseUrl, "baseUrl"))).toBe(
          field(vector.protocolRoot, "protocolRoot"),
        );
        return;
      case "metadataUrl":
        expect(
          protectedResourceMetadataUrl(
            field(vector.protocolRoot, "protocolRoot"),
          ),
        ).toBe(vector.metadataUrl ?? undefined);
        return;
      case "authServerMetadataUrls":
        expect(
          authorizationServerMetadataUrls(field(vector.issuer, "issuer")),
        ).toEqual(vector.urls ?? undefined);
        return;
      case "resourceMatch":
        expect(
          resourceMatches(
            field(vector.baseUrl, "baseUrl"),
            field(vector.resource, "resource"),
          ),
        ).toBe(field(vector.matches, "matches"));
        return;
      case "cardAuth": {
        const auth = parseLegacyCardAuth(jsonValue(vector) ?? null);
        expect(auth !== undefined).toBe(field(vector.valid, "valid"));
        // The whole projection: `required` as well as the URL.
        if (auth !== undefined)
          expect(parseJsonText(JSON.stringify(auth))).toEqual({
            required: memberOf(vector, "required"),
            resourceMetadata: memberOf(vector, "resourceMetadata"),
          });
        return;
      }
      case "cardAuthMethods": {
        const auth = parseCardAuth(jsonValue(vector) ?? null);
        expect(auth !== undefined).toBe(field(vector.valid, "valid"));
        // The whole projection: `required` as well as the ordered methods.
        if (auth !== undefined)
          expect(parseJsonText(JSON.stringify(auth))).toEqual(
            parseJsonText(
              JSON.stringify({
                required: memberOf(vector, "required"),
                methods: field(vector.methods, "methods"),
              }),
            ),
          );
        return;
      }
      case "authorizationRequest":
        expect(parseAuthorizationRequest(jsonValue(vector)) !== undefined).toBe(
          field(vector.valid, "valid"),
        );
        return;
      case "sessionId":
        expect(isValidSessionId(String(vector.value))).toBe(
          field(vector.valid, "valid"),
        );
        return;
      default:
        throw new Error(`unknown vector kind ${vector.kind}`);
    }
  });
}

test("bearerChallenge refuses a name or value it cannot carry", () => {
  expect(bearerChallenge()).toBe("Bearer");
  expect(bearerChallenge({ "bad name": "x" })).toBeUndefined();
  expect(bearerChallenge({ error: "line\nbreak" })).toBeUndefined();
  expect(bearerChallenge({ realm: "caf\u00e9" })).toBeUndefined();
  expect(
    bearerChallenge({ error: "invalid_token", resource_metadata: 'a"b\\c' }),
  ).toBe('Bearer error="invalid_token", resource_metadata="a\\"b\\\\c"');
});
