// Helpers for Portal.md, "Authentication", and the session ID rule in
// "Sessions": reading and forming Bearer challenges, forming the protocol root and its
// protected-resource metadata URL, the authorization server metadata URLs a
// client tries, the client's resource check, and parsing
// the card's `auth` and the `authorization` request payload. The shared
// vectors in portal/specs/auth-vectors.json pin each of them.

const PROTOCOL_SEGMENT = "/portal.v1";
/** The root segment from before the rename to Portal (Portal.md, "Protocol
 * root"). Deprecated. */
const LEGACY_PROTOCOL_SEGMENT = "/agentrpc.v1";
const METADATA_PREFIX = "/.well-known/oauth-protected-resource";
const AUTH_SERVER_METADATA = "/.well-known/oauth-authorization-server";
const OPENID_CONFIGURATION = "/.well-known/openid-configuration";
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/;
// RFC 6749 §3.3: scope-token = 1*( %x21 / %x23-5B / %x5D-7E ), joined by one SP.
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/;
// RFC 9110 §5.6.2 tchar, and the characters of a token68 before its padding.
const TCHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/;
const TOKEN68_CHAR = /[-._~+/0-9A-Za-z]/;
const PARAM_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// What a quoted-string carries, with `"` and `\` escaped (RFC 9110 §5.6.4).
const QUOTABLE = /^[\t\x20-\x7E]*$/;
const METADATA_URL =
  /^(https|http):\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::([0-9]{1,5}))?\/[\x21-\x7E]*$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The bearer token a host gives the agent process (axe agent-process.md,
 * "Environment"): `PORTAL_BEARER_TOKEN`, else the deprecated
 * `AGENTRPC_BEARER_TOKEN` that hosts from before the rename set. Blank
 * values count as unset. Read both: a process that read only the new name
 * would serve without the gate under such a host. */
export function bearerTokenFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  for (const name of ["PORTAL_BEARER_TOKEN", "AGENTRPC_BEARER_TOKEN"]) {
    const value = env[name]?.trim();
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

/** Whether `id` is a session ID that a route path may carry unchanged. */
export function isValidSessionId(id: string): boolean {
  return SESSION_ID.test(id);
}

/** The protocol root for a base URL: one trailing `/` removed, then
 * `/portal.v1` appended. No other normalization. */
export function protocolRoot(baseUrl: string): string {
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  return base + PROTOCOL_SEGMENT;
}

/** The RFC 9728 §3.1 metadata URL for a protocol root: the well-known
 * segment inserted, verbatim, between the authority and the path. Undefined
 * when the root has no `scheme://`. */
export function protectedResourceMetadataUrl(root: string): string | undefined {
  const schemeEnd = root.indexOf("://");
  if (schemeEnd < 0) return undefined;
  const slash = root.indexOf("/", schemeEnd + 3);
  const pathStart = slash < 0 ? root.length : slash;
  const path = root.slice(pathStart);
  return `${root.slice(0, pathStart)}${METADATA_PREFIX}${path === "/" ? "" : path}`;
}

/** The URLs a client tries, in order, for an issuer's authorization server
 * metadata (Portal.md, "Signing in"): RFC 8414 with the issuer's path
 * inserted, OpenID Connect discovery with it inserted, then with it appended
 * when there is a path. One trailing `/` is removed from the path; nothing
 * else is normalized. Undefined when the issuer has no `scheme://`. */
export function authorizationServerMetadataUrls(
  issuer: string,
): string[] | undefined {
  const schemeEnd = issuer.indexOf("://");
  if (schemeEnd < 0) return undefined;
  const slash = issuer.indexOf("/", schemeEnd + 3);
  const pathStart = slash < 0 ? issuer.length : slash;
  const origin = issuer.slice(0, pathStart);
  const rawPath = issuer.slice(pathStart);
  const path = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const urls = [
    `${origin}${AUTH_SERVER_METADATA}${path}`,
    `${origin}${OPENID_CONFIGURATION}${path}`,
  ];
  if (path !== "") urls.push(`${origin}${path}${OPENID_CONFIGURATION}`);
  return urls;
}

/** The client's resource check: the metadata's `resource` is exactly the
 * protocol root of the base URL the client connects to, or, for an agent
 * that serves only the deprecated root, exactly that root. */
export function resourceMatches(baseUrl: string, resource: string): boolean {
  const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  return (
    resource === protocolRoot(baseUrl) ||
    resource === base + LEGACY_PROTOCOL_SEGMENT
  );
}

/** Whether `text` may be the card's `auth.resourceMetadata` (Portal.md,
 * "Protected-resource metadata"): `https://`, a host, an optional port, and
 * a path, in visible ASCII; or the same with `http://` on a loopback host. */
export function isResourceMetadataUrl(text: string): boolean {
  const match = METADATA_URL.exec(text);
  if (match === null) return false;
  const [, scheme, host, port] = match;
  if (port !== undefined && Number(port) > 65535) return false;
  return scheme === "https" || LOOPBACK_HOSTS.has(host ?? "");
}

/** Whether `text` is an OAuth scope string (RFC 6749 §3.3): scope tokens
 * separated by single spaces. */
export function isScopeString(text: string): boolean {
  return SCOPE.test(text);
}

/**
 * Reads a `WWW-Authenticate` value (RFC 9110 §11.6.1, a list of challenges)
 * and returns the parameters of the first Bearer challenge, with lowercase
 * names and unquoted values. Undefined when the value is malformed, when it
 * has no Bearer challenge, when that challenge carries a token68, or when it
 * repeats a parameter (RFC 6750 §3). Another scheme's token68 is skipped.
 */
export function parseBearerChallenge(
  header: string,
): Record<string, string> | undefined {
  const challenges = parseChallenges(header);
  const bearer = challenges?.find((c) => c.scheme.toLowerCase() === "bearer");
  if (bearer === undefined || bearer.token68) return undefined;
  const params: Record<string, string> = {};
  for (const [name, value] of bearer.params) {
    if (Object.hasOwn(params, name)) return undefined;
    params[name] = value;
  }
  return params;
}

/**
 * Forms a `WWW-Authenticate` value of one Bearer challenge with `params` in
 * their order, each value a quoted string. Undefined when a name is not a
 * token or a value holds a character a quoted string cannot carry (outside
 * tab and visible ASCII with space). `parseBearerChallenge` reads the result
 * back to `params`.
 */
export function bearerChallenge(
  params: Readonly<Record<string, string>> = {},
): string | undefined {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(params)) {
    if (!PARAM_NAME.test(name) || !QUOTABLE.test(value)) return undefined;
    parts.push(`${name}="${value.replace(/["\\]/g, "\\$&")}"`);
  }
  return parts.length === 0 ? "Bearer" : `Bearer ${parts.join(", ")}`;
}

interface Challenge {
  scheme: string;
  token68: boolean;
  params: [string, string][];
}

/** Splits a header into challenges, or undefined when it does not parse. */
function parseChallenges(header: string): Challenge[] | undefined {
  const reader = new Reader(header);
  const challenges: Challenge[] = [];
  for (;;) {
    reader.skipListSeparators();
    if (reader.done()) return challenges;
    const scheme = reader.token();
    if (scheme === "") return undefined;
    const challenge: Challenge = { scheme, token68: false, params: [] };
    if (reader.skipSpaces()) {
      if (!reader.done() && reader.peek() !== ",") {
        if (reader.token68Ahead()) {
          reader.token68();
          challenge.token68 = true;
        } else {
          const param = reader.param();
          if (param === undefined) return undefined;
          challenge.params.push(param);
        }
      }
    } else if (!reader.done() && reader.peek() !== ",") {
      return undefined;
    }
    for (;;) {
      reader.skipSpaces();
      if (reader.done()) break;
      if (reader.peek() !== ",") return undefined;
      reader.skipListSeparators();
      if (reader.done() || !reader.paramAhead()) break;
      if (challenge.token68) return undefined;
      const param = reader.param();
      if (param === undefined) return undefined;
      challenge.params.push(param);
    }
    challenges.push(challenge);
  }
}

/** A cursor over a header value. */
class Reader {
  position = 0;
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
  }

  /** Whether the whole value has been read. */
  done(): boolean {
    return this.position >= this.#text.length;
  }

  /** The next character, or "" at the end. */
  peek(): string {
    return this.#text[this.position] ?? "";
  }

  /** Skips spaces and tabs; true if it skipped any. */
  skipSpaces(): boolean {
    const start = this.position;
    while (this.peek() === " " || this.peek() === "\t") this.position++;
    return this.position > start;
  }

  /** Skips spaces, tabs and list commas. */
  skipListSeparators(): void {
    while (!this.done() && " \t,".includes(this.peek())) this.position++;
  }

  /** Reads a token (possibly empty). */
  token(): string {
    const start = this.position;
    while (!this.done() && TCHAR.test(this.peek())) this.position++;
    return this.#text.slice(start, this.position);
  }

  /** Reads a token68 and its padding. */
  token68(): void {
    while (!this.done() && TOKEN68_CHAR.test(this.peek())) this.position++;
    while (this.peek() === "=") this.position++;
  }

  /** Whether a token68 starts here: at least one of its characters, any
   * padding, then the end of the challenge. */
  token68Ahead(): boolean {
    const start = this.position;
    const read = TOKEN68_CHAR.test(this.peek());
    this.token68();
    this.skipSpaces();
    const ends = this.done() || this.peek() === ",";
    this.position = start;
    return read && ends;
  }

  /** Whether an auth-param (`name BWS "="`) starts here. */
  paramAhead(): boolean {
    const start = this.position;
    const name = this.token();
    this.skipSpaces();
    const ahead = name !== "" && this.peek() === "=";
    this.position = start;
    return ahead;
  }

  /** Reads `name BWS "=" BWS ( token / quoted-string )`, with the name in
   * lowercase, or undefined when malformed. */
  param(): [string, string] | undefined {
    const name = this.token();
    this.skipSpaces();
    if (name === "" || this.peek() !== "=") return undefined;
    this.position++;
    this.skipSpaces();
    if (this.peek() === '"') {
      const value = this.quoted();
      return value === undefined ? undefined : [name.toLowerCase(), value];
    }
    const value = this.token();
    return value === "" ? undefined : [name.toLowerCase(), value];
  }

  /** Reads a quoted string, or undefined when it is not terminated. */
  quoted(): string | undefined {
    this.position++;
    let value = "";
    while (!this.done()) {
      const char = this.peek();
      this.position++;
      if (char === '"') return value;
      if (char === "\\") {
        if (this.done()) return undefined;
        value += this.peek();
        this.position++;
      } else {
        value += char;
      }
    }
    return undefined;
  }
}
