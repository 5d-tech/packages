// Field readers for JSON that arrived from outside the CLI.
//
// Every one of these boundaries — an OAuth token response, the config
// file, an agent's card — is text the CLI did not write and cannot assume the
// shape of. `parseJsonObjectText` gets the payload to a `JsonObject`; these
// readers take one field from it and answer with a domain value or `undefined`,
// so a caller branches on the value rather than on its representation.
//
// The alternative these replace is `JSON.parse(text) as SomeShape` followed by
// `typeof field === "string"` checks: that pattern asserts a contract the
// payload never established, and each site restates the shape slightly
// differently.

import { isJsonString, type JsonObject } from "@portal-protocol/core/v1";

/** One field of a parsed JSON object, before it has been read as anything. */
export type JsonField = JsonObject[string] | undefined;

/** Accepts only finite JSON numbers. */
function isFiniteNumberField(value: JsonField): value is number {
  return Number.isFinite(value);
}

/** Reads a string field, or undefined when it is absent or another type. */
export function jsonString(value: JsonField): string | undefined {
  return isJsonString(value) ? value : undefined;
}

/** Reads a non-empty string field, treating "" as absent. */
export function jsonNonEmptyString(value: JsonField): string | undefined {
  const text = jsonString(value);
  return text !== undefined && text.length > 0 ? text : undefined;
}

/** Reads a finite number field, or undefined for anything else. */
export function jsonNumber(value: JsonField): number | undefined {
  return isFiniteNumberField(value) ? value : undefined;
}
