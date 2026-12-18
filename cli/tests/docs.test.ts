// `aex docs`: the static docs export served on loopback, the way the hosted
// site serves it (trailing slashes, page folders, a 404 page), and never a
// file outside the export. `runDocs` is tested with fakes for the build lookup,
// the browser opener and the log: with no build (an npm install) it prints
// `opening the docs: https://dev.app.agency/docs` and opens that URL; with a
// build it serves it on loopback and opens the local URL.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDocsServer,
  findDocsDir,
  HOSTED_DOCS_URL,
  listenOnLoopback,
  resolveDocsPath,
  runDocs,
} from "../src/cli/docs";

let root: string;
let outside: string;
let server: Server;
let base: string;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "aex-docs-"));
  root = join(dir, "out");
  outside = join(dir, "secret.txt");
  await mkdir(join(root, "portal", "client"), { recursive: true });
  await writeFile(join(root, "index.html"), "<h1>home</h1>");
  await writeFile(join(root, "index.md"), "# Home\n");
  await writeFile(join(root, "404.html"), "<h1>missing</h1>");
  await writeFile(
    join(root, "portal", "client", "index.html"),
    "<h1>client</h1>",
  );
  await writeFile(join(root, "portal", "client", "index.txt"), "rsc");
  await writeFile(outside, "do not serve");
  server = createDocsServer(root);
  const port = await listenOnLoopback(server, 0);
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  server.close();
  await rm(join(root, ".."), { recursive: true, force: true });
});

test("the site is under /docs, with trailing slashes", async () => {
  expect(await (await fetch(`${base}/docs/`)).text()).toBe("<h1>home</h1>");
  const page = await fetch(`${base}/docs/portal/client/`);
  expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(await page.text()).toBe("<h1>client</h1>");
  const rsc = await fetch(`${base}/docs/portal/client/index.txt`);
  expect(rsc.headers.get("content-type")).toBe("text/plain; charset=utf-8");
});

test("Markdown pages are served as text/markdown", async () => {
  const response = await fetch(`${base}/docs/index.md`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(
    "text/markdown; charset=utf-8",
  );
  expect(await response.text()).toBe("# Home\n");
});

test("a page folder without its slash, /docs and / redirect", async () => {
  for (const [from, to, status] of [
    ["/docs/portal/client", "/docs/portal/client/", 308],
    ["/docs", "/docs/", 308],
    ["/", "/docs/", 302],
  ] as const) {
    const response = await fetch(`${base}${from}`, { redirect: "manual" });
    expect(response.status).toBe(status);
    expect(response.headers.get("location")).toBe(to);
  }
});

test("a missing page gets the 404 page, and nothing outside the export is served", async () => {
  const missing = await fetch(`${base}/docs/nope/`);
  expect(missing.status).toBe(404);
  expect(await missing.text()).toBe("<h1>missing</h1>");
  for (const path of [
    "/docs/../secret.txt",
    "/docs/%2e%2e/secret.txt",
    "/docs/..%2fsecret.txt",
  ]) {
    expect((await resolveDocsPath(root, path)).kind).toBe("missing");
    expect(await (await fetch(`${base}${path}`)).text()).not.toContain(
      "do not serve",
    );
  }
  expect((await fetch(`${base}/docs/`, { method: "POST" })).status).toBe(405);
});

test("the kit's docs export is found from the running kit, not AEX_HOME", async () => {
  const kit = await realpath(await mkdtemp(join(tmpdir(), "aex-docs-kit-")));
  await mkdir(join(kit, "aex"), { recursive: true });
  await writeFile(join(kit, "aex", "aex.mjs"), "");
  await mkdir(join(kit, "docs", "out"), { recursive: true });
  await writeFile(join(kit, "docs", "out", "index.html"), "");
  const npm = await realpath(await mkdtemp(join(tmpdir(), "aex-docs-npm-")));
  await mkdir(join(npm, "dist"), { recursive: true });
  await writeFile(join(npm, "dist", "aex.mjs"), "");
  const previous = process.env.AEX_HOME;
  try {
    delete process.env.AEX_HOME;
    expect(await findDocsDir(join(kit, "aex", "aex.mjs"))).toBe(
      join(kit, "docs", "out"),
    );
    process.env.AEX_HOME = join(npm, "elsewhere");
    expect(await findDocsDir(join(kit, "aex", "aex.mjs"))).toBe(
      join(kit, "docs", "out"),
    );
    // An npm aex with AEX_HOME at a kit does not serve that kit's docs.
    process.env.AEX_HOME = kit;
    expect(await findDocsDir(join(npm, "dist", "aex.mjs"))).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env.AEX_HOME;
    else process.env.AEX_HOME = previous;
    await rm(kit, { recursive: true, force: true });
    await rm(npm, { recursive: true, force: true });
  }
});

/** Fakes for `runDocs` that record what it printed and opened. */
function fakeDocsDeps(dir: string | undefined) {
  const logged: string[] = [];
  const opened: string[] = [];
  return {
    logged,
    opened,
    deps: {
      findDocsDir: async () => dir,
      openBrowser: (url: string) => void opened.push(url),
      log: (line: string) => void logged.push(line),
    },
  };
}

test("with no docs build it prints the line and opens the hosted docs", async () => {
  const fake = fakeDocsDeps(undefined);
  await runDocs({ open: true }, fake.deps);
  expect(fake.logged).toEqual([
    "opening the docs: https://dev.app.agency/docs",
  ]);
  expect(fake.opened).toEqual(["https://dev.app.agency/docs"]);
  expect(HOSTED_DOCS_URL).toBe("https://dev.app.agency/docs");
});

test("with no docs build, --no-open only prints the hosted URL", async () => {
  const fake = fakeDocsDeps(undefined);
  await runDocs({ open: false }, fake.deps);
  expect(fake.logged).toEqual(["docs: https://dev.app.agency/docs"]);
  expect(fake.opened).toEqual([]);
});

test("with a docs build it serves the build and never opens the hosted docs", async () => {
  const fake = fakeDocsDeps(root);
  await runDocs({ port: "0", open: true }, fake.deps);
  expect(fake.logged).toHaveLength(1);
  const match =
    /^Docs at (http:\/\/127\.0\.0\.1:\d+\/docs\/) {2}\(Ctrl\+C to stop\)$/.exec(
      fake.logged[0] ?? "",
    );
  expect(match).not.toBeNull();
  const url = match?.[1] ?? "";
  expect(fake.opened).toEqual([url]);
  expect(await (await fetch(url)).text()).toBe("<h1>home</h1>");
});
