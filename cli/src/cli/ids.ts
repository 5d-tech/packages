// UUID helpers for aex: the grammar the platform accepts for agent and bundle
// ids, and a generator for throwaway ids (sandbox names, temp files).

/**
 * The canonical UUID grammar Agency accepts: 8-4-4-4-12 hex, an RFC 9562
 * version nibble of 1-8, and a variant nibble of 8-b. That rejects the nil
 * and max UUIDs, which no generator produces.
 */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** True when `value` uses the canonical UUID grammar. */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Makes a UUIDv4 for a value that is never a stored key, such as a sandbox
 * name. A v4 id carries no timestamp, so it stays opaque in logs.
 */
export function newEphemeralId(): string {
  return crypto.randomUUID();
}
