// Declared egress for a scene: the origins a `setScene` may name in `csp`, and
// the response policy a host builds from them. Without `csp`, a scene reaches
// only its own installation's files. With it, the host adds the declared
// origins to the scene's policy, shows them in the approval question, and
// enforces nothing else differently. The names follow MCP Apps
// (`connectDomains`, `resourceDomains`) so a host that runs both reads one
// vocabulary.

import { validSceneString } from "./scene-limits.ts";
import type { JsonObject, JsonValue, SceneCsp } from "./types.ts";

/** Most origins in each list. */
export const SCENE_CSP_MAX_DOMAINS = 16;
/** Longest origin, in bytes (origins are ASCII). */
export const SCENE_CSP_DOMAIN_MAX_BYTES = 300;

/** `https://`, an optional `*.`, at least two DNS labels whose last one
 * starts with a letter (so an IPv4 address does not match), and an optional
 * port. Lowercase ASCII only: a name in another script is sent in its
 * punycode form, which is also what the user sees. */
const ORIGIN =
  /^https:\/\/(\*\.)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)(?::([0-9]{1,5}))?$/;

/** Top-level names that resolve inside the user's machine or network, or
 * never resolve. A scene must not use the user's browser to reach them. */
const LOCAL_TOP_LEVEL = new Set([
  "localhost",
  "local",
  "internal",
  "arpa",
  "invalid",
  "test",
]);

/** True for one declared origin: see `ORIGIN` and `LOCAL_TOP_LEVEL`. */
export function validSceneCspOrigin(
  value: JsonValue | undefined,
): value is string {
  if (!validSceneString(value, SCENE_CSP_DOMAIN_MAX_BYTES)) return false;
  const match = ORIGIN.exec(value);
  if (!match) return false;
  const host = match[2] ?? "";
  if (LOCAL_TOP_LEVEL.has(host.slice(host.lastIndexOf(".") + 1))) return false;
  const port = match[3];
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65_535);
}

/** True for a JSON object (not an array, not null). */
function isRecord(value: JsonValue | undefined): value is JsonObject {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

/** One list: an array of at most `SCENE_CSP_MAX_DOMAINS` valid origins. */
function parseOrigins(value: JsonValue | undefined): string[] | undefined {
  if (!Array.isArray(value) || value.length > SCENE_CSP_MAX_DOMAINS)
    return undefined;
  const origins: string[] = [];
  for (const origin of value) {
    if (!validSceneCspOrigin(origin)) return undefined;
    origins.push(origin);
  }
  return origins;
}

/**
 * Reads a `setScene` `csp` value. Returns undefined when it is not an object,
 * or when a known list is malformed: the whole event is then invalid. Keys
 * other than `connectDomains` and `resourceDomains` are dropped, so a field a
 * later version adds grants nothing to a host that does not know it.
 */
export function parseSceneCsp(
  value: JsonValue | undefined,
): SceneCsp | undefined {
  if (!isRecord(value)) return undefined;
  const csp: SceneCsp = {};
  for (const key of ["connectDomains", "resourceDomains"] as const) {
    if (value[key] === undefined) continue;
    const origins = parseOrigins(value[key]);
    if (origins === undefined) return undefined;
    csp[key] = origins;
  }
  return csp;
}

/** True when the declared `origin` (already valid) matches `hostOrigin`: the
 * same https host and port, or a wildcard over a subdomain of it. A host
 * origin that is not https never matches, because a declared origin is. */
function coversOrigin(origin: string, hostOrigin: string): boolean {
  const match = ORIGIN.exec(origin);
  let host: URL;
  try {
    host = new URL(hostOrigin);
  } catch {
    return false;
  }
  if (!match || host.protocol !== "https:") return false;
  if (Number(match[3] ?? 443) !== Number(host.port || 443)) return false;
  const name = match[2] ?? "";
  return match[1] === undefined
    ? host.hostname === name
    : host.hostname.endsWith(`.${name}`);
}

/**
 * The declared origins without those that reach one of the host's own
 * origins: an exact match, or a wildcard that covers one. A host passes the
 * app and the scene origin, as for `sceneLinkTarget`, then both shows and
 * enforces only the result. The browser would send the app no cookies (the
 * request is cross-site from an opaque origin) and the app's API needs a
 * CORS preflight that `Origin: null` fails, so this is a narrowing that the
 * spec allows, not a fix: a scene has no reason to call its own host.
 */
export function withoutHostOrigins(
  csp: SceneCsp | undefined,
  hostOrigins: readonly string[],
): SceneCsp | undefined {
  if (csp === undefined) return undefined;
  const keep = (origin: string) =>
    !hostOrigins.some((hostOrigin) => coversOrigin(origin, hostOrigin));
  const narrowed: SceneCsp = {};
  if (csp.connectDomains !== undefined)
    narrowed.connectDomains = csp.connectDomains.filter(keep);
  if (csp.resourceDomains !== undefined)
    narrowed.resourceDomains = csp.resourceDomains.filter(keep);
  return narrowed;
}

/** The declared origins of an installation, each once, sorted: what a host
 * shows in the approval question. */
export function sceneCspOrigins(csp: SceneCsp | undefined): string[] {
  return [
    ...new Set([
      ...(csp?.connectDomains ?? []),
      ...(csp?.resourceDomains ?? []),
    ]),
  ].sort();
}

/**
 * The response policy of a scene document and of every file of its bundle.
 * Without `csp` it is exactly `SCENE_DOCUMENT_CSP`. With it, each
 * `connectDomains` origin is added to `connect-src`, and each
 * `resourceDomains` origin to `script-src`, `style-src`, `img-src`,
 * `font-src`, and `media-src`, after the sources already there. Nothing else
 * changes. Worker entry scripts still require a blob URL.
 */
export function sceneDocumentCsp(csp?: SceneCsp): string {
  const connect = (csp?.connectDomains ?? [])
    .map((origin) => ` ${origin}`)
    .join("");
  const resource = (csp?.resourceDomains ?? [])
    .map((origin) => ` ${origin}`)
    .join("");
  return [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${resource}`,
    `style-src 'self' 'unsafe-inline'${resource}`,
    `connect-src 'self'${connect}`,
    `img-src 'self' data: blob:${resource}`,
    `font-src 'self' data:${resource}`,
    `media-src 'self' data: blob:${resource}`,
    "frame-src 'none'",
    "worker-src blob:",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "sandbox allow-scripts",
  ].join("; ");
}
