// The Portal card's facts that an agent's own `agent.json` holds: the
// `agent` block (name, display name, description, version, `requires`), the
// agent-owned links (`repo`, `documentation`) and the icon. With them, an
// agent served by `createAxeAgent` has a correct card with no code from its
// author (Portal.md, "Agent card"; axe/specs/RuntimeMCP.md, "Card
// requirements").
//
// The manifest is read as untrusted JSON, like everything else in the kit: a
// field that is missing or of the wrong type is left out, and the card is
// still served. `requires` alone is read through @axe-protocol/core's manifest
// parser, which knows the legacy shapes. The reading needs no network, no
// credentials and no session, so a host can start the agent only to read
// its card (axe/specs/agent-process.md, "Reading the card").

import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";
import {
  type AgentManifest,
  AgentManifestSchema,
} from "@axe-protocol/core/manifest";
import type {
  CardConnector,
  CardLinks,
  CardRequires,
  JsonValue,
} from "@portal-protocol/core/v1";
import { ICON_MAX_BYTES, parseJsonText } from "@portal-protocol/core/v1";
import { isRecord, readString } from "./json.ts";

/** The runtime profile that `requires` names (RuntimeMCP.md, "Card
 * requirements"). */
export const PIC_PROFILE = "pic/v1";
/** Continue writing this spelling for deployed Portal readers. */
export const AGRT_PROFILE = "agrt/v1";

/** Both identifiers describe the same requirements on a Portal card. */
export function isPicProfile(profile: string): boolean {
  return profile === PIC_PROFILE || profile === AGRT_PROFILE;
}

/** The card facts that come from `agent.json`. Each is absent when the
 * manifest does not give it. */
export type ManifestCard = {
  /** `agent.name`, from the manifest's `name`. */
  name?: string;
  /** `agent.displayName`, from `displayName`. */
  displayName?: string;
  /** `agent.description`, from `about.summary`. */
  description?: string;
  /** `agent.version`, from `version`. */
  version?: string;
  /** `agent.requires`, from `runtime`. */
  requires?: CardRequires;
  /** `links.repo` and `links.documentation`, and `links.icon` for a
   * `visuals.icon` that is a URL. */
  links?: Pick<CardLinks, "repo" | "documentation" | "icon">;
  /** The bytes of a local `visuals.icon`, for the icon route. The server
   * serves them only when they are a PNG, JPEG or WebP image. */
  icon?: Uint8Array;
};

/** The grant verbs of each runtime key other than `memory`. */
const GRANT_VERBS = ["web", "userSummary", "pay", "schedule"] as const;

/** An https URL as written, or undefined. The scheme is case-insensitive
 * (`HTTPS://` is https), so the URL is parsed, not matched as text. */
function httpsUrl(value: JsonValue | undefined): string | undefined {
  const text = readString(value);
  if (text === undefined || !URL.canParse(text)) return undefined;
  return new URL(text).protocol === "https:" ? text : undefined;
}

/** The parsed manifest's `runtime`. */
type Runtime = NonNullable<AgentManifest["runtime"]>;

/** The connectors of `runtime.mcp`: each entry with an http `url`. A stdio
 * entry has no URL, so it is not on the card. */
function connectors(mcp: Runtime["mcp"]): CardConnector[] {
  return Object.entries(mcp).flatMap(([key, entry]) =>
    entry.type === "http"
      ? [{ key, url: entry.url, required: entry.required }]
      : [],
  );
}

/** The runtime grants that the manifest asks for, in the grant names of
 * RuntimeMCP.md (`memory:owned`, `web:search`, ...). */
function grants(runtime: Runtime): string[] {
  const names = new Set<string>();
  for (const grant of runtime.memory) names.add(`memory:${grant}`);
  for (const key of GRANT_VERBS)
    for (const verb of runtime[key] ?? []) names.add(`${key}:${verb}`);
  return [...names];
}

/**
 * `agent.requires` from the manifest's `runtime`, or undefined when it asks
 * for nothing. The runtime is read through the manifest parser of
 * @axe-protocol/core, which maps the legacy shapes (a `runtime.capabilities`
 * block, the old memory words) onto the current one. A manifest that does
 * not parse gives no `requires`: like a malformed `requires` on a card, it
 * is left out, and the rest of the card is still served.
 */
function requiresOf(manifest: JsonValue): CardRequires | undefined {
  const parsed = AgentManifestSchema.safeParse(manifest);
  const runtime = parsed.success ? parsed.data.runtime : undefined;
  if (runtime === undefined) return undefined;
  const wanted = connectors(runtime.mcp);
  const granted = grants(runtime);
  if (wanted.length === 0 && granted.length === 0) return undefined;
  const requires: CardRequires = { profile: AGRT_PROFILE };
  if (wanted.length > 0) requires.connectors = wanted;
  if (granted.length > 0) requires.grants = granted;
  return requires;
}

/** The bytes of a local icon inside the bundle root, or undefined. A path
 * that leaves the bundle root, a file that cannot be read, a path that is
 * not a regular file, or a file over `ICON_MAX_BYTES` (which the icon route
 * would not serve) gives none. */
function localIcon(path: string, bundleRoot: string): Uint8Array | undefined {
  const relative = normalize(path.replace(/^\.\//, ""));
  if (
    isAbsolute(relative) ||
    relative === ".." ||
    relative.startsWith(`..${sep}`)
  )
    return undefined;
  try {
    // The path check above reads only the text of the path. A symbolic link
    // inside the root can still point outside it, and the icon route serves
    // the bytes to anyone. So resolve both real paths and keep the file only
    // when it is under the real root.
    const root = realpathSync(bundleRoot);
    const file = realpathSync(join(root, relative));
    if (!file.startsWith(`${root}${sep}`)) return undefined;
    // Stat first: read only a regular file that the icon route can serve. A
    // larger file is never read, and a FIFO or a device cannot block the
    // read.
    const info = statSync(file);
    if (!info.isFile() || info.size > ICON_MAX_BYTES) return undefined;
    return new Uint8Array(readFileSync(file));
  } catch {
    return undefined;
  }
}

/**
 * The card facts of a manifest. `bundleRoot` is where a local `visuals.icon`
 * is read from; without it, a local icon is left out.
 */
export function cardFromManifest(
  manifest: JsonValue | undefined,
  bundleRoot?: string,
): ManifestCard {
  if (!isRecord(manifest)) return {};
  const card: ManifestCard = {};
  const name = readString(manifest.name);
  if (name !== undefined) card.name = name;
  const displayName = readString(manifest.displayName);
  if (displayName !== undefined) card.displayName = displayName;
  const summary = isRecord(manifest.about)
    ? readString(manifest.about.summary)
    : undefined;
  if (summary !== undefined) card.description = summary;
  const version = readString(manifest.version);
  if (version !== undefined) card.version = version;
  const requires = requiresOf(manifest);
  if (requires !== undefined) card.requires = requires;
  const links: NonNullable<ManifestCard["links"]> = {};
  const repo = httpsUrl(manifest.repo);
  if (repo !== undefined) links.repo = repo;
  const documentation = httpsUrl(manifest.documentation);
  if (documentation !== undefined) links.documentation = documentation;
  const icon = isRecord(manifest.visuals)
    ? readString(manifest.visuals.icon)
    : undefined;
  // URL schemes are case-insensitive: HTTPS://… is a URL, not a local path.
  if (icon !== undefined && /^https?:\/\//i.test(icon)) links.icon = icon;
  else if (icon !== undefined && bundleRoot !== undefined) {
    const bytes = localIcon(icon, bundleRoot);
    if (bytes !== undefined) card.icon = bytes;
  }
  if (Object.keys(links).length > 0) card.links = links;
  return card;
}

/**
 * The card facts of the `agent.json` in `bundleRoot`, or none when there is
 * no readable manifest. Synchronous, so a server can be built at once.
 */
export function readManifestCard(bundleRoot: string): ManifestCard {
  let text: string;
  try {
    text = readFileSync(join(bundleRoot, "agent.json"), "utf8");
  } catch {
    return {};
  }
  return cardFromManifest(parseJsonText(text), bundleRoot);
}
