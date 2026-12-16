// Session files in a scene that fail to load are tried again, by default.
//
// A host can tell a scene of a file a moment before it can serve it: a host
// that copies files into its own store can still be copying when the scene
// asks (Portal.md, "Serving a bundle"). So the first request for a
// just-added image can fail while the file is fine. The kit tries an
// `<img>`, `<video>` or `<audio>` whose `src` is a session file
// (`files/<path>`) again after 0.5, 1, 2 and 4 seconds, and at once when the
// host announces that file (`fileAdded`). Anything else that fails, such as
// a web address the scene cannot reach, is left alone.
//
// While it tries, the element has `data-kit-file="retrying"`, and after the
// last try `data-kit-file="failed"`, so a scene can style both (a shimmer, a
// hidden image) and tell the kit's tries from its own.

/** How long the kit waits before each new try. */
export const FILE_RETRY_MS: readonly number[] = [500, 1000, 2000, 4000];

/** The attribute that says where an element's tries are. */
export const FILE_STATE_ATTRIBUTE = "data-kit-file";

/** What the kit needs of the host's bridge. */
export type FileAddedSource = {
  onFileAdded?(fn: (file: { path: string }) => void): void;
};

type Loadable = HTMLImageElement | HTMLMediaElement;

/** The session file path an element's `src` names, or undefined. */
function sessionPath(doc: Document, src: string): string | undefined {
  let url: URL;
  try {
    url = new URL(src, doc.baseURI);
  } catch {
    return undefined;
  }
  if (url.origin !== new URL(doc.baseURI).origin) return undefined;
  const at = url.pathname.indexOf("/files/");
  if (at === -1) return undefined;
  try {
    return decodeURIComponent(url.pathname.slice(at + "/files/".length));
  } catch {
    return undefined;
  }
}

/** Loads an element again from the same `src`. */
function reload(element: Loadable, src: string): void {
  element.removeAttribute("src");
  element.setAttribute("src", src);
  if (element instanceof HTMLMediaElement) element.load();
}

/**
 * Tries the session files in `doc` again when they fail. Returns a function
 * that stops it. `wait` is the timer (tests pass their own).
 */
export function retrySessionFiles(
  doc: Document,
  host: FileAddedSource,
  wait: (fn: () => void, ms: number) => void = (fn, ms) => {
    setTimeout(fn, ms);
  },
): () => void {
  const tries = new WeakMap<Element, number>();
  /** The elements that gave up, by the path they read. */
  const failed = new Map<string, Set<Loadable>>();

  const loadable = (target: EventTarget | null): target is Loadable =>
    target instanceof HTMLImageElement || target instanceof HTMLMediaElement;

  const onError = (event: Event) => {
    const element = event.target;
    if (!loadable(element)) return;
    const src = element.getAttribute("src");
    const path = src === null ? undefined : sessionPath(doc, src);
    if (src === null || path === undefined) return;
    const done = tries.get(element) ?? 0;
    const delay = FILE_RETRY_MS[done];
    if (delay === undefined) {
      element.setAttribute(FILE_STATE_ATTRIBUTE, "failed");
      const waiting = failed.get(path) ?? new Set();
      waiting.add(element);
      failed.set(path, waiting);
      return;
    }
    tries.set(element, done + 1);
    element.setAttribute(FILE_STATE_ATTRIBUTE, "retrying");
    wait(() => {
      // The scene may have removed the element or pointed it elsewhere.
      if (element.isConnected && element.getAttribute("src") === src)
        reload(element, src);
    }, delay);
  };

  const onLoad = (event: Event) => {
    const element = event.target;
    if (!loadable(element) || !element.hasAttribute(FILE_STATE_ATTRIBUTE))
      return;
    element.removeAttribute(FILE_STATE_ATTRIBUTE);
    tries.delete(element);
  };

  // `error` and `load` do not bubble: listen in the capture phase. Media
  // elements fire `loadeddata`, not `load`.
  doc.addEventListener("error", onError, true);
  doc.addEventListener("load", onLoad, true);
  doc.addEventListener("loadeddata", onLoad, true);

  // A file the host announces now: the elements that gave up on it try
  // once more, with a fresh round of tries.
  host.onFileAdded?.((file) => {
    const waiting = failed.get(file.path);
    if (!waiting) return;
    failed.delete(file.path);
    for (const element of waiting) {
      const src = element.getAttribute("src");
      if (!element.isConnected || src === null) continue;
      tries.delete(element);
      element.setAttribute(FILE_STATE_ATTRIBUTE, "retrying");
      reload(element, src);
    }
  });

  return () => {
    doc.removeEventListener("error", onError, true);
    doc.removeEventListener("load", onLoad, true);
    doc.removeEventListener("loadeddata", onLoad, true);
  };
}
