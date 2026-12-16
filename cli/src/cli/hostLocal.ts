// Whether a URL names this machine (loopback or the `0.0.0.0` wildcard).
// Shared by `aex run` (a guest cannot reach it), by `aex upgrade` (the only
// plain-http platform it sends a login token to), and by the update notice
// (the only plain-http platform it asks).

/**
 * True when `apiUrl`'s host is a host-local address — loopback (`localhost`,
 * `127.0.0.1`, `::1`) or the `0.0.0.0` wildcard. None of these reach the
 * developer's machine from inside the microsandbox guest (whose own network is
 * the VM), so they're used to warn the developer. `0.0.0.0` is a wildcard bind
 * address, not a loopback, but it's included because it's equally unreachable
 * as a destination from the guest.
 */
export function isHostLocalUrl(apiUrl: string): boolean {
  let host: string;
  try {
    host = new URL(apiUrl).hostname;
  } catch {
    return false;
  }
  // URL() keeps IPv6 hosts in brackets; normalize for comparison.
  const normalized = host.replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "0.0.0.0"
  );
}

/**
 * True when aex may send an `aex login` token to `platformUrl`: an https
 * URL, or plain http on this machine. `URL.protocol` is lowercase, so
 * `HTTPS://` passes; a URL that does not parse fails.
 */
export function isTokenSafePlatformUrl(platformUrl: string): boolean {
  const protocol = URL.canParse(platformUrl)
    ? new URL(platformUrl).protocol
    : "";
  return (
    protocol === "https:" ||
    (protocol === "http:" && isHostLocalUrl(platformUrl))
  );
}
