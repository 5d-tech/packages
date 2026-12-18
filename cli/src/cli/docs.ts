// `aex docs`: serves the docs site on this machine and opens it in the
// browser, with no network and no sign-in.
//
// The site is the docs app's static export (`docs/out`: mounted at `/docs`,
// each page a folder with an `index.html`). The aex kit ships
// it at `$AEX_HOME/docs/out` (kit/make-kit.ts builds it); in a clone of
// 5d-tech/packages, `bun run build` in `vendor/protocols/docs/` writes it.

import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, extname, join, normalize, sep } from "node:path";
import { findKitRoot } from "./kit";

/** Where the site is mounted, as the export's `basePath` says. */
export const DOCS_BASE = "/docs";

/** The port `aex docs` tries first; it falls back to any free port. */
export const DEFAULT_DOCS_PORT = 4790;

/** The content type of each file extension the export holds. */
const CONTENT_TYPES = new Map<string, string>([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json"],
  [".txt", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".tsp", "text/plain; charset=utf-8"],
  [".py", "text/plain; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".map", "application/json"],
]);

async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isFile() ?? false;
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

/**
 * The docs export to serve: the installed kit's, or, from a clone of
 * 5d-tech/packages, the one `bun run build` in `vendor/protocols/docs/`
 * wrote (beside this CLI's `cli/dist/aex.mjs`). Undefined when there is none.
 */
export async function findDocsDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  entry: string | undefined = process.argv[1],
): Promise<string | undefined> {
  const kit = await findKitRoot(env, entry);
  if (kit && (await isFile(join(kit, "docs", "out", "index.html")))) {
    return join(kit, "docs", "out");
  }
  if (!entry) return undefined;
  let real: string;
  try {
    real = realpathSync(entry);
  } catch {
    return undefined;
  }
  // <repo>/cli/dist/aex.mjs, or <repo>/cli/index.ts run from source.
  for (const repo of [
    dirname(dirname(dirname(real))),
    dirname(dirname(real)),
  ]) {
    const out = join(repo, "vendor", "protocols", "docs", "out");
    if (await isFile(join(out, "index.html"))) return out;
  }
  return undefined;
}

/** What a request path names in the export. */
type Resolved =
  | { kind: "file"; path: string }
  | { kind: "redirect"; location: string }
  | { kind: "missing" };

/**
 * Maps a request path to a file of the export, the way the hosted site
 * serves it: `/docs/x/` is `x/index.html`, `/docs/x` redirects to `/docs/x/`
 * when `x` is a page folder, and a path that leaves the export is missing.
 */
export async function resolveDocsPath(
  root: string,
  pathname: string,
): Promise<Resolved> {
  if (pathname === DOCS_BASE)
    return { kind: "redirect", location: `${DOCS_BASE}/` };
  if (!pathname.startsWith(`${DOCS_BASE}/`)) return { kind: "missing" };
  let rest: string;
  try {
    rest = decodeURIComponent(pathname.slice(DOCS_BASE.length));
  } catch {
    return { kind: "missing" };
  }
  if (rest.includes("\0")) return { kind: "missing" };
  const relative = normalize(rest).replace(/^[/\\]+/u, "");
  if (relative.split(sep).includes("..")) return { kind: "missing" };
  const target = join(root, relative);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    return { kind: "missing" };
  }
  if (rest.endsWith("/")) {
    const index = join(target, "index.html");
    return (await isFile(index))
      ? { kind: "file", path: index }
      : { kind: "missing" };
  }
  if (await isFile(target)) return { kind: "file", path: target };
  if (await isDirectory(target)) {
    return { kind: "redirect", location: `${pathname}/` };
  }
  if (await isFile(`${target}.html`))
    return { kind: "file", path: `${target}.html` };
  return { kind: "missing" };
}

/** A server for the export at `root`. It does not listen yet. */
export function createDocsServer(root: string): Server {
  return createServer((request, response) => {
    void (async () => {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" }).end();
        return;
      }
      const { pathname } = new URL(request.url ?? "/", "http://localhost");
      if (pathname === "/") {
        response.writeHead(302, { Location: `${DOCS_BASE}/` }).end();
        return;
      }
      const resolved = await resolveDocsPath(root, pathname);
      if (resolved.kind === "redirect") {
        response.writeHead(308, { Location: resolved.location }).end();
        return;
      }
      const notFound = join(root, "404.html");
      const path =
        resolved.kind === "file"
          ? resolved.path
          : (await isFile(notFound))
            ? notFound
            : undefined;
      if (path === undefined) {
        response
          .writeHead(404, { "Content-Type": "text/plain" })
          .end("Not found");
        return;
      }
      const body = await readFile(path);
      response.writeHead(resolved.kind === "file" ? 200 : 404, {
        "Content-Type":
          CONTENT_TYPES.get(extname(path)) ?? "application/octet-stream",
        "Content-Length": body.byteLength,
        "Cache-Control": "no-cache",
      });
      response.end(request.method === "HEAD" ? undefined : body);
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500).end();
    });
  });
}

/** Listens on 127.0.0.1:`port`, or on any free port when it is taken. */
export async function listenOnLoopback(
  server: Server,
  port: number,
): Promise<number> {
  const listen = (on: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        // A TCP listener reports an address object; a pipe would be a string.
        resolve(address instanceof Object ? address.port : on);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(on, "127.0.0.1");
    });
  try {
    return await listen(port);
  } catch {
    return listen(0);
  }
}

/** The hosted docs, opened when this machine has no docs build to serve. */
export const HOSTED_DOCS_URL = "https://dev.app.agency/docs";

/** What `runDocs` needs from the machine; tests pass fakes. */
export interface DocsDeps {
  findDocsDir: () => Promise<string | undefined>;
  /** Best-effort: it never reports a failure, so the printed URL is the fallback. */
  openBrowser: (url: string) => void;
  log: (line: string) => void;
}

/**
 * `aex docs`. With a docs build (the kit's, or a clone's) it serves the build
 * on loopback, as before. Without one, as on an npm install, it opens the
 * hosted docs. Either way the URL is printed first, so a machine with no
 * browser still gets it.
 */
export async function runDocs(
  options: { port?: string; open: boolean },
  deps: DocsDeps,
): Promise<void> {
  const root = await deps.findDocsDir();
  if (root === undefined) {
    deps.log(
      options.open
        ? `opening the docs: ${HOSTED_DOCS_URL}`
        : `docs: ${HOSTED_DOCS_URL}`,
    );
    if (options.open) deps.openBrowser(HOSTED_DOCS_URL);
    return;
  }
  const server = createDocsServer(root);
  const port = await listenOnLoopback(
    server,
    Number(options.port ?? DEFAULT_DOCS_PORT),
  );
  const url = `http://127.0.0.1:${port}${DOCS_BASE}/`;
  deps.log(`Docs at ${url}  (Ctrl+C to stop)`);
  if (options.open) deps.openBrowser(url);
}
