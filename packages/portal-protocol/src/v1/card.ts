// The Portal agent card (Portal.md, "Agent card"): its reader, the
// deprecated flat members that a server also writes, the intermediary rule,
// and the icon route's image check.
//
// A card has two blocks with different owners. `agent` is what the agent
// is: the engine writes it, and an intermediary copies it unchanged.
// `endpoint` is how this endpoint serves the agent: whatever serves the
// protocol root writes it. `links` holds pointers, each owned by one of the
// two. During the deprecation window a server also writes the flat members
// of the old card, and a reader reads a block from them only when the block
// is absent ("The flat card (deprecated)").

import { isResourceMetadataUrl } from "./auth.ts";
import type {
  AgentCard,
  BundleLink,
  CardAgent,
  CardAuth,
  CardAuthMethod,
  CardConnector,
  CardEndpoint,
  CardFiles,
  CardLinks,
  CardPublisher,
  CardRequires,
  CardSessions,
  HydrationMode,
  JsonObject,
  JsonValue,
  LegacyCardAuth,
  LegacyCardFields,
  LegacyCardFiles,
  OtherInterface,
  WireAgentCard,
} from "./types.ts";
import { LEGACY_PROTOCOL_NAME, PROTOCOL_NAME } from "./types.ts";
import { isJsonObject, isJsonString } from "./wire.ts";

/** The feature values that Portal defines (Portal.md, "Card features"). */
export const CARD_FEATURES = ["scene.v1", "blocks"] as const;

/** The five hint values of the old `capabilities`. They are removed from
 * `agent.features`: a client handles those events whether or not a hint is
 * present. A reader ignores them like any unknown value. */
export const RETIRED_CARD_HINTS: readonly string[] = [
  "htmlSnippets",
  "toolEvents",
  "elicitation",
  "steering",
  "streaming",
];

/** The image types that the icon route may serve (Portal.md, "The icon
 * route"). SVG is not one: it can hold script. */
export type IconMediaType = "image/png" | "image/jpeg" | "image/webp";

/** The largest icon the SDK server serves, in bytes (5 MiB). Portal sets no
 * limit; this keeps a public, unauthenticated route bounded. It is the limit
 * that Agency's bundle validator applies to `visuals.icon`, so an icon that a
 * host accepted at publish is also one that this route serves. */
export const ICON_MAX_BYTES = 5_242_880;

/** An RFC 9110 token: the name of an `apiKey` method's header. */
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

// ---------------------------------------------------------------------------
// Small readers
// ---------------------------------------------------------------------------

/** The result of reading one optional member: `valid` is false when the
 * member is present and malformed. */
interface Optional<T> {
  valid: boolean;
  value?: T;
}

/** Reads an optional member with `read`, which returns undefined when the
 * member is malformed. */
function optional<T>(
  object: JsonObject,
  key: string,
  read: (value: JsonValue) => T | undefined,
): Optional<T> {
  const value = object[key];
  if (value === undefined) return { valid: true };
  const parsed = read(value);
  return parsed === undefined
    ? { valid: false }
    : { valid: true, value: parsed };
}

/** A string, or undefined. */
function readString(value: JsonValue): string | undefined {
  return isJsonString(value) ? value : undefined;
}

/** A boolean, or undefined. */
function readBoolean(value: JsonValue): boolean | undefined {
  return value === true || value === false ? value : undefined;
}

/** A non-negative safe integer, or undefined. */
function readNonNegativeInteger(value: JsonValue): number | undefined {
  return Number(value) === value &&
    Number.isSafeInteger(Number(value)) &&
    Number(value) >= 0
    ? Number(value)
    : undefined;
}

/** A positive safe integer, or undefined. */
function readPositiveInteger(value: JsonValue): number | undefined {
  const n = readNonNegativeInteger(value);
  return n === undefined || n === 0 ? undefined : n;
}

/** An array whose every item `read` accepts, or undefined. */
function readArray<T>(
  value: JsonValue,
  read: (item: JsonValue) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: T[] = [];
  for (const item of value) {
    const parsed = read(item);
    if (parsed === undefined) return undefined;
    items.push(parsed);
  }
  return items;
}

/** An array of strings, or undefined. */
function readStringArray(value: JsonValue): string[] | undefined {
  return readArray(value, readString);
}

/** A hydration mode, or undefined. */
function readHydration(
  value: JsonValue | undefined,
): HydrationMode | undefined {
  return value === "none" || value === "events" ? value : undefined;
}

/** True when every optional read is valid. */
function allValid(...fields: Optional<unknown>[]): boolean {
  return fields.every((field) => field.valid);
}

// ---------------------------------------------------------------------------
// The agent block
// ---------------------------------------------------------------------------

/** Reads one `requires.connectors` entry. */
function readConnector(value: JsonValue): CardConnector | undefined {
  if (!isJsonObject(value)) return undefined;
  const { key, url, required } = value;
  if (
    !isJsonString(key) ||
    !isJsonString(url) ||
    readBoolean(required ?? null) === undefined
  )
    return undefined;
  return { key, url, required: required === true };
}

/** Reads `agent.requires`, or undefined when it is malformed. */
export function parseCardRequires(value: JsonValue): CardRequires | undefined {
  if (!isJsonObject(value)) return undefined;
  const { profile } = value;
  const connectors = optional(value, "connectors", (v) =>
    readArray(v, readConnector),
  );
  const grants = optional(value, "grants", readStringArray);
  if (!isJsonString(profile) || profile === "" || !allValid(connectors, grants))
    return undefined;
  const requires: CardRequires = { profile };
  if (connectors.value !== undefined) requires.connectors = connectors.value;
  if (grants.value !== undefined) requires.grants = grants.value;
  return requires;
}

/** Reads the `agent` block, or undefined when it is malformed. A malformed
 * `requires` is dropped, not fatal: it is informative. */
export function parseCardAgent(value: JsonValue): CardAgent | undefined {
  if (!isJsonObject(value) || !isJsonString(value.name)) return undefined;
  const displayName = optional(value, "displayName", readString);
  const description = optional(value, "description", readString);
  const version = optional(value, "version", readString);
  const features = optional(value, "features", readStringArray);
  if (!allValid(displayName, description, version, features)) return undefined;
  const agent: CardAgent = { name: value.name };
  if (displayName.value !== undefined) agent.displayName = displayName.value;
  if (description.value !== undefined) agent.description = description.value;
  if (version.value !== undefined) agent.version = version.value;
  if (features.value !== undefined) agent.features = features.value;
  const requires =
    value.requires === undefined
      ? undefined
      : parseCardRequires(value.requires);
  if (requires !== undefined) agent.requires = requires;
  return agent;
}

/** Reads the `agent` block from the flat members (`name`, `description`,
 * `capabilities`). */
function flatAgent(value: JsonObject): CardAgent | undefined {
  if (!isJsonString(value.name)) return undefined;
  const description = optional(value, "description", readString);
  const capabilities = optional(value, "capabilities", readStringArray);
  if (!allValid(description, capabilities)) return undefined;
  const agent: CardAgent = { name: value.name };
  if (description.value !== undefined) agent.description = description.value;
  if (capabilities.value !== undefined) agent.features = capabilities.value;
  return agent;
}

// ---------------------------------------------------------------------------
// The endpoint block
// ---------------------------------------------------------------------------

/** Reads one sign-in method. Null means a well-formed method of a type that
 * this reader does not know, which a client ignores; undefined means
 * malformed. */
function readAuthMethod(value: JsonValue): CardAuthMethod | null | undefined {
  if (!isJsonObject(value) || !isJsonString(value.type)) return undefined;
  switch (value.type) {
    case "oauth": {
      const { resourceMetadata } = value;
      if (
        !isJsonString(resourceMetadata) ||
        !isResourceMetadataUrl(resourceMetadata)
      )
        return undefined;
      return { type: "oauth", resourceMetadata };
    }
    case "bearer":
      return { type: "bearer" };
    case "apiKey": {
      const { header } = value;
      const obtainUrl = optional(value, "obtainUrl", readString);
      if (
        !isJsonString(header) ||
        !HEADER_TOKEN.test(header) ||
        !obtainUrl.valid
      )
        return undefined;
      return obtainUrl.value === undefined
        ? { type: "apiKey", header }
        : { type: "apiKey", header, obtainUrl: obtainUrl.value };
    }
    default:
      return null;
  }
}

/** Reads `endpoint.auth` (Portal.md, "Sign-in methods"), or undefined when
 * it is malformed. Methods of an unknown type are left out. */
export function parseCardAuth(value: JsonValue): CardAuth | undefined {
  if (!isJsonObject(value)) return undefined;
  const required = readBoolean(value.required ?? null);
  const { methods } = value;
  if (required === undefined || !Array.isArray(methods) || methods.length === 0)
    return undefined;
  const known: CardAuthMethod[] = [];
  for (const item of methods) {
    const method = readAuthMethod(item);
    if (method === undefined) return undefined;
    if (method !== null) known.push(method);
  }
  return { required, methods: known };
}

/** Reads the deprecated flat `auth` `{ required, resourceMetadata }`, or
 * undefined when it is malformed. */
export function parseLegacyCardAuth(
  value: JsonValue,
): LegacyCardAuth | undefined {
  if (!isJsonObject(value)) return undefined;
  const { required, resourceMetadata } = value;
  if (
    readBoolean(required ?? null) === undefined ||
    !isJsonString(resourceMetadata)
  )
    return undefined;
  if (!isResourceMetadataUrl(resourceMetadata)) return undefined;
  return { required: required === true, resourceMetadata };
}

/** Reads `endpoint.files`, or undefined when it is malformed. */
export function parseCardFiles(value: JsonValue): CardFiles | undefined {
  if (!isJsonObject(value)) return undefined;
  const maxFileBytes = optional(value, "maxFileBytes", readPositiveInteger);
  if (!maxFileBytes.valid) return undefined;
  return maxFileBytes.value === undefined
    ? {}
    : { maxFileBytes: maxFileBytes.value };
}

/** Reads the deprecated flat `files`: two positive safe integers. */
export function parseLegacyCardFiles(
  value: JsonValue,
): LegacyCardFiles | undefined {
  if (!isJsonObject(value)) return undefined;
  const maxFileBytes = readPositiveInteger(value.maxFileBytes ?? null);
  const maxTotalBytes = readPositiveInteger(value.maxTotalBytes ?? null);
  if (maxFileBytes === undefined || maxTotalBytes === undefined)
    return undefined;
  return { maxFileBytes, maxTotalBytes };
}

/** Reads `endpoint.sessions`. */
function readSessions(value: JsonValue): CardSessions | undefined {
  if (!isJsonObject(value)) return undefined;
  const hydration = readHydration(value.hydration);
  const timeOrderedIds = optional(value, "timeOrderedIds", readBoolean);
  const cutSeeds = optional(value, "cutSeeds", readBoolean);
  if (hydration === undefined || !allValid(timeOrderedIds, cutSeeds))
    return undefined;
  const sessions: CardSessions = { hydration };
  if (timeOrderedIds.value !== undefined)
    sessions.timeOrderedIds = timeOrderedIds.value;
  if (cutSeeds.value !== undefined) sessions.cutSeeds = cutSeeds.value;
  return sessions;
}

/** Reads `endpoint.publisher`. */
function readPublisher(value: JsonValue): CardPublisher | undefined {
  if (!isJsonObject(value)) return undefined;
  const { name, url } = value;
  return isJsonString(name) && isJsonString(url) ? { name, url } : undefined;
}

/** Reads the `endpoint` block, or undefined when it is malformed. */
export function parseCardEndpoint(value: JsonValue): CardEndpoint | undefined {
  if (!isJsonObject(value)) return undefined;
  const sessions =
    value.sessions === undefined ? undefined : readSessions(value.sessions);
  const identifier = optional(value, "identifier", readString);
  const publisher = optional(value, "publisher", readPublisher);
  const files = optional(value, "files", parseCardFiles);
  const auth = optional(value, "auth", parseCardAuth);
  if (sessions === undefined || !allValid(identifier, publisher, files, auth))
    return undefined;
  const endpoint: CardEndpoint = { sessions };
  if (identifier.value !== undefined) endpoint.identifier = identifier.value;
  if (publisher.value !== undefined) endpoint.publisher = publisher.value;
  if (files.value !== undefined) endpoint.files = files.value;
  if (auth.value !== undefined) endpoint.auth = auth.value;
  return endpoint;
}

/** Reads the `endpoint` block from the flat members (`hydration`,
 * `timeOrderedIds`, `cutSeeds`, `files`, `auth`). */
function flatEndpoint(value: JsonObject): CardEndpoint | undefined {
  const sessions = readSessions(value);
  const files = optional(value, "files", parseLegacyCardFiles);
  const auth = optional(value, "auth", parseLegacyCardAuth);
  if (sessions === undefined || !allValid(files, auth)) return undefined;
  const endpoint: CardEndpoint = { sessions };
  if (files.value !== undefined)
    endpoint.files = { maxFileBytes: files.value.maxFileBytes };
  if (auth.value !== undefined) {
    endpoint.auth = {
      required: auth.value.required,
      methods: [
        { type: "oauth", resourceMetadata: auth.value.resourceMetadata },
      ],
    };
  }
  return endpoint;
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

/** Reads one `otherInterfaces` entry. */
function readOtherInterface(value: JsonValue): OtherInterface | undefined {
  if (
    !isJsonObject(value) ||
    !isJsonString(value.protocol) ||
    !isJsonString(value.url)
  )
    return undefined;
  const version = optional(value, "version", readString);
  if (!version.valid) return undefined;
  const other: OtherInterface = { protocol: value.protocol, url: value.url };
  if (version.value !== undefined) other.version = version.value;
  return other;
}

/** Reads a bundle link. The deprecated flat `bundle` may also carry
 * `version`, which the block shape moved to `agent.version`: when `flat` is
 * true it must be a string, and it is not kept. In `links.bundle` a
 * `version` is an unknown member, so it is dropped whatever its value. */
function readBundle(value: JsonValue, flat: boolean): BundleLink | undefined {
  if (!isJsonObject(value) || !isJsonString(value.url)) return undefined;
  const sha256 = optional(value, "sha256", readString);
  const sizeBytes = optional(value, "sizeBytes", readNonNegativeInteger);
  const version = flat
    ? optional(value, "version", readString)
    : { valid: true };
  if (!allValid(sha256, sizeBytes, version)) return undefined;
  const bundle: BundleLink = { url: value.url };
  if (sha256.value !== undefined) bundle.sha256 = sha256.value;
  if (sizeBytes.value !== undefined) bundle.sizeBytes = sizeBytes.value;
  return bundle;
}

/** Reads the pointers that both shapes share: `otherInterfaces` and
 * `bundle`. `flat` is true when `value` is the flat card, not `links`. */
function readPointers(value: JsonObject, flat: boolean): CardLinks | undefined {
  const otherInterfaces = optional(value, "otherInterfaces", (v) =>
    readArray(v, readOtherInterface),
  );
  const bundle = optional(value, "bundle", (v) => readBundle(v, flat));
  if (!allValid(otherInterfaces, bundle)) return undefined;
  const links: CardLinks = {};
  if (bundle.value !== undefined) links.bundle = bundle.value;
  if (otherInterfaces.value !== undefined)
    links.otherInterfaces = otherInterfaces.value;
  return links;
}

/** Reads the `links` object, or undefined when it is malformed. */
export function parseCardLinks(value: JsonValue): CardLinks | undefined {
  if (!isJsonObject(value)) return undefined;
  const repo = optional(value, "repo", readString);
  const documentation = optional(value, "documentation", readString);
  const icon = optional(value, "icon", readString);
  const pointers = readPointers(value, false);
  if (pointers === undefined || !allValid(repo, documentation, icon))
    return undefined;
  const links: CardLinks = {};
  if (repo.value !== undefined) links.repo = repo.value;
  if (documentation.value !== undefined)
    links.documentation = documentation.value;
  if (icon.value !== undefined) links.icon = icon.value;
  return { ...links, ...pointers };
}

// ---------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------

/**
 * Reads an agent card (Portal.md, "Agent card"), or undefined when it is
 * malformed. Each block is read from its own member when that member is
 * present, and then the flat members that it replaces are ignored, even
 * malformed ones. A block that is absent is read from the deprecated flat
 * members. Unknown members are dropped.
 */
export function parseAgentCard(value: JsonValue): AgentCard | undefined {
  if (
    !isJsonObject(value) ||
    (value.protocol !== PROTOCOL_NAME &&
      value.protocol !== LEGACY_PROTOCOL_NAME)
  )
    return undefined;
  const agent =
    value.agent === undefined ? flatAgent(value) : parseCardAgent(value.agent);
  const endpoint =
    value.endpoint === undefined
      ? flatEndpoint(value)
      : parseCardEndpoint(value.endpoint);
  const links =
    value.links === undefined
      ? readPointers(value, true)
      : parseCardLinks(value.links);
  if (agent === undefined || endpoint === undefined || links === undefined)
    return undefined;
  const card: AgentCard = { protocol: value.protocol, agent, endpoint };
  if (Object.keys(links).length > 0) card.links = links;
  return card;
}

/** What `legacyCardFields` needs that the blocks do not hold. */
export interface LegacyCardOptions {
  /** The session quota, for the flat `files`. Without it the flat card has
   * no `files`, because an older reader needs both numbers. */
  maxTotalBytes?: number;
}

/**
 * The deprecated flat members of a card, with values that agree with its
 * blocks (Portal.md, "The flat card (deprecated)"). A server writes them
 * beside the blocks during the deprecation window, so that an older client
 * can still read the card.
 */
export function legacyCardFields(
  card: AgentCard,
  options: LegacyCardOptions = {},
): LegacyCardFields {
  const { agent, endpoint, links } = card;
  const flat: LegacyCardFields = {
    name: agent.name,
    hydration: endpoint.sessions.hydration,
  };
  if (agent.description !== undefined) flat.description = agent.description;
  if (agent.features !== undefined) flat.capabilities = [...agent.features];
  if (endpoint.sessions.timeOrderedIds !== undefined)
    flat.timeOrderedIds = endpoint.sessions.timeOrderedIds;
  if (endpoint.sessions.cutSeeds !== undefined)
    flat.cutSeeds = endpoint.sessions.cutSeeds;
  const maxFileBytes = endpoint.files?.maxFileBytes;
  if (maxFileBytes !== undefined && options.maxTotalBytes !== undefined)
    flat.files = { maxFileBytes, maxTotalBytes: options.maxTotalBytes };
  const methods = endpoint.auth?.methods ?? [];
  const oauth = methods.find((method) => method.type === "oauth");
  if (endpoint.auth !== undefined && oauth !== undefined)
    flat.auth = {
      required: endpoint.auth.required,
      resourceMetadata: oauth.resourceMetadata,
    };
  if (methods.some((method) => method.type === "bearer"))
    flat.securitySchemes = { bearer: { type: "http", scheme: "bearer" } };
  if (links?.otherInterfaces !== undefined)
    flat.otherInterfaces = links.otherInterfaces.map((entry) => ({ ...entry }));
  if (links?.bundle !== undefined) {
    flat.bundle = { ...links.bundle };
    if (agent.version !== undefined) flat.bundle.version = agent.version;
  }
  return flat;
}

/** The card as a server writes it during the deprecation window: the
 * blocks first, then the flat members. */
export function withLegacyCardFields(
  card: AgentCard,
  options: LegacyCardOptions = {},
): WireAgentCard {
  return { ...card, ...legacyCardFields(card, options) };
}

/** The links that the agent owns, which an intermediary copies unchanged
 * (Portal.md, "Rules for an intermediary", rule 1). */
const AGENT_OWNED_LINKS = ["repo", "documentation"] as const;

/** The facts an intermediary writes itself (Portal.md, "Rules for an
 * intermediary", rule 3). */
export interface IntermediaryFacts {
  /** The protocol name of the root the intermediary serves. Default
   * `portal.v1`. */
  protocol?: AgentCard["protocol"];
  /** The whole `endpoint` block: nothing of the engine's is kept. */
  endpoint: CardEndpoint;
  /** The endpoint-owned links. The engine's are never kept. */
  links?: Pick<CardLinks, "icon" | "bundle" | "otherInterfaces">;
}

/**
 * Builds an intermediary's card from the engine's card and the
 * intermediary's own facts (Portal.md, "Rules for an intermediary", rules
 * 1 and 3). It copies the engine's `agent` block unchanged, unknown members
 * included, and its `links.repo` and `links.documentation`. It writes
 * `endpoint`, `links.icon`, `links.bundle` and `links.otherInterfaces` only
 * from `own`. Undefined when the engine's card is malformed. The result has
 * no flat members: add them with `withLegacyCardFields`.
 */
export function intermediaryCard(
  engineCard: JsonValue,
  own: IntermediaryFacts,
): AgentCard | undefined {
  const parsed = parseAgentCard(engineCard);
  if (parsed === undefined || !isJsonObject(engineCard)) return undefined;
  // When the engine sends an `agent` block, its raw value is copied, so a
  // member this SDK does not know, at any depth (for example an unknown
  // member of `requires`), passes through unchanged. The parsed block is
  // used only for a flat engine card, which has no block to copy. The
  // parse above has already checked that the raw block is well formed, so
  // its `name` is the parsed one.
  const agent: CardAgent = isJsonObject(engineCard.agent)
    ? { ...structuredClone(engineCard.agent), name: parsed.agent.name }
    : parsed.agent;
  const links: CardLinks = {};
  const engineLinks = isJsonObject(engineCard.links) ? engineCard.links : {};
  for (const key of AGENT_OWNED_LINKS) {
    const value = engineLinks[key];
    if (isJsonString(value)) links[key] = value;
  }
  if (own.links?.icon !== undefined) links.icon = own.links.icon;
  if (own.links?.bundle !== undefined) links.bundle = { ...own.links.bundle };
  if (own.links?.otherInterfaces !== undefined)
    links.otherInterfaces = own.links.otherInterfaces.map((entry) => ({
      ...entry,
    }));
  const card: AgentCard = {
    protocol: own.protocol ?? PROTOCOL_NAME,
    agent,
    endpoint: structuredClone(own.endpoint),
  };
  if (Object.keys(links).length > 0) card.links = links;
  return card;
}

// ---------------------------------------------------------------------------
// The icon route
// ---------------------------------------------------------------------------

/** True when `bytes` start with `prefix` at `offset`. */
function hasBytes(
  bytes: Uint8Array,
  offset: number,
  prefix: readonly number[],
): boolean {
  return prefix.every((byte, index) => bytes[offset + index] === byte);
}

/**
 * The type of an icon image, read from its first bytes, or undefined when
 * it is not a PNG, JPEG or WebP image (Portal.md, "The icon route"). The
 * check uses the bytes, not a file name or a declared type, so an SVG named
 * `icon.png` is refused.
 */
export function iconMediaType(bytes: Uint8Array): IconMediaType | undefined {
  if (hasBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return "image/png";
  if (hasBytes(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  // "RIFF", a 4-byte size, then "WEBP".
  if (
    hasBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    hasBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  )
    return "image/webp";
  return undefined;
}
