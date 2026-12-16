// `aex docs`: the static docs export served on loopback, the way the hosted
// site serves it (trailing slashes, page folders, a 404 page), and never a
// file outside the export.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDocsServer,
  findDocsDir,
  listenOnLoopback,
  resolveDocsPath,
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

test("the kit's docs export is found from $AEX_HOME", async () => {
  const kit = await mkdtemp(join(tmpdir(), "aex-docs-kit-"));
  await mkdir(join(kit, "aex"), { recursive: true });
  await mkdir(join(kit, "docs", "out"), { recursive: true });
  await writeFile(join(kit, "docs", "out", "index.html"), "");
  expect(await findDocsDir({ AEX_HOME: kit }, undefined)).toBe(
    join(kit, "docs", "out"),
  );
  await rm(kit, { recursive: true, force: true });
});
