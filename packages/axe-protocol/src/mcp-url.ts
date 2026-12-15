// Browser-safe MCP URL helpers shared by manifest parsing, backend connector
// lookup, and the web create/launch preview. Keep this file free of Node-only
// dependencies so frontends can import the package subpath directly.

/**
 * Normalizes an HTTP MCP URL into the canonical identity stored in packed
 * manifests and used for connector lookup. Query and hash are intentionally
 * dropped so `/mcp` and `/mcp/` style endpoint variants do not split identity.
 */
export function normalizeMcpHttpUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("MCP URL must use http or https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("MCP URL must not embed credentials");
  }
  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase();
  stripDefaultPort(url);
  url.search = "";
  url.hash = "";
  url.pathname = normalizePathname(url.pathname);
  return url.toString();
}

/**
 * Removes protocol-default ports so equivalent endpoint URLs share identity.
 */
function stripDefaultPort(url: URL): void {
  if (
    (url.protocol === "https:" && url.port === "443") ||
    (url.protocol === "http:" && url.port === "80")
  ) {
    url.port = "";
  }
}

/**
 * Removes trailing slashes except for the root path.
 */
function normalizePathname(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/u, "") || "/" : pathname;
}
