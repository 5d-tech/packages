// The host's check of a link a scene asks to open (`openLink`). A scene cannot
// open a tab or navigate the page: its frame has no `allow-popups` or
// `allow-top-navigation`, and the parent's `frame-src` keeps the frame on the
// scene origin. It can ask the host to open a URL. The host checks the URL
// here, asks the user in its own UI, and opens it outside the frame. The
// request proves no click: scene code can reach the port and post it at any
// time, so the user's answer in host UI is the only decision. The one
// exception is a host page request (`sceneHostPath`): a path to one of the
// host's own pages, which the host opens without a question.

/** Longest URL a host reads from `openLink`, in UTF-8 bytes. A link can carry
 * data the scene saw, so the bound also limits what one approved click sends. */
export const SCENE_LINK_URL_MAX_BYTES = 4096;

/** URL schemes a host opens. Everything else is refused before the user is
 * asked: `http:` sends the URL in clear text, and `javascript:`, `data:`,
 * `blob:`, `file:`, and app schemes act on the page or the device rather than
 * open a document. */
export const SCENE_LINK_SCHEMES: readonly string[] = ["https:", "mailto:"];

/** Why a host refused to open a link, before the user was asked. */
export type SceneLinkRefusal =
  | "not-live"
  | "not-visible"
  | "busy"
  | "invalid-url"
  | "blocked"
  | "unsupported-host";

/** What became of one `openLink` request. `declined` is the user's answer;
 * `refused` is the host's, before the user was asked. */
export type SceneLinkStatus = "opened" | "declined" | "refused";

/** The result of `sceneLinkTarget`. */
export type SceneLinkTarget =
  | { ok: true; url: URL }
  | { ok: false; code: "invalid-url" };

const encoder = new TextEncoder();

/**
 * Checks a URL a scene asked to open, and returns it parsed. A host MUST show
 * the user `url.href` or at least `url.hostname` (the WHATWG URL parser gives
 * the ASCII, punycode form, so a look-alike name in another script is visible)
 * and open exactly `url.href`.
 *
 * Refused as `invalid-url`: a URL longer than `SCENE_LINK_URL_MAX_BYTES`, one
 * that does not parse as an absolute URL, a scheme outside
 * `SCENE_LINK_SCHEMES`, an `https:` URL with a user name or password (the
 * text before an `@` can impersonate a host name), and any URL on one of
 * `refusedOrigins`. A host passes its own origins there (the app and the
 * scene origin), so that a scene cannot open a page of the app that acts on a
 * GET with the user's session.
 */
export function sceneLinkTarget(
  raw: string,
  refusedOrigins: readonly string[],
): SceneLinkTarget {
  if (encoder.encode(raw).byteLength > SCENE_LINK_URL_MAX_BYTES)
    return { ok: false, code: "invalid-url" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, code: "invalid-url" };
  }
  if (!SCENE_LINK_SCHEMES.includes(url.protocol))
    return { ok: false, code: "invalid-url" };
  if (url.protocol === "https:") {
    if (url.username !== "" || url.password !== "" || url.hostname === "")
      return { ok: false, code: "invalid-url" };
    if (refusedOrigins.includes(url.origin))
      return { ok: false, code: "invalid-url" };
  }
  return { ok: true, url };
}

/**
 * Reads an `openLink` request as a host page request (Portal.md, "Host
 * pages") and returns its normalized path, or undefined when it is not one.
 * A host page request starts with one `/`, resolves on `appOrigin`, and has
 * no query and no fragment, so it moves the user and carries no data. A
 * string such as `//other.example/`, `/\other.example/`, or
 * `/..//other.example/`, which a URL parser or a router reads as another
 * host, is not one, even when that host is the app's own; neither is a
 * string with a tab or a newline, or an empty `?` or `#`. The host then decides whether
 * the path names one of its pages; anything else is refused as `invalid-url`.
 */
export function sceneHostPath(
  raw: string,
  appOrigin: string,
): string | undefined {
  // A URL parser drops tabs and newlines, and reads `//` or `/\` at the
  // start as a host, so `//app.example/x` would pass as the path `/x`.
  if (
    !raw.startsWith("/") ||
    /^\/[/\\]/.test(raw) ||
    /[\t\n\r]/.test(raw) ||
    encoder.encode(raw).byteLength > SCENE_LINK_URL_MAX_BYTES
  )
    return undefined;
  let url: URL;
  try {
    url = new URL(raw, appOrigin);
  } catch {
    return undefined;
  }
  if (url.origin !== new URL(appOrigin).origin) return undefined;
  // An empty `?` or `#` leaves `search` and `hash` empty; check the text too.
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(raw))
    return undefined;
  // Dot segments can leave `//host/…` (`/..//other.example/`), which a
  // router reads as a protocol-relative URL to another host.
  if (url.pathname.startsWith("//")) return undefined;
  return url.pathname;
}
