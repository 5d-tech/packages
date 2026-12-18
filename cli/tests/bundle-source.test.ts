// Tests for loading a bundle argument from either a local path or a remote URL,
// and that `check`/`inspect` accept a remote URL. The "remote" is a local
// Bun.serve instance so no network access is needed.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRemoteUrl, loadBundleBytes } from "../src/cli/bundleSource";
import { runCheck } from "../src/cli/check";
import { runInspect } from "../src/cli/inspect";
import { runPack } from "../src/cli/pack";

let workDir: string;
let sourceDir: string;
let bundlePath: string;

beforeEach(async () => {
  // fallow-ignore-next-line code-duplication
  workDir = await mkdtemp(join(tmpdir(), "aex-src-"));
  sourceDir = join(workDir, "src");
  await mkdir(sourceDir);
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"remote-agent","version":"0.2.0","manifestVersion":1,"entrypoint":"bun agent.js"}\n`,
  );
  await writeFile(join(sourceDir, "SOUL.md"), "the soul\n");
  bundlePath = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: bundlePath });
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

test("isRemoteUrl distinguishes URLs from paths", () => {
  expect(isRemoteUrl("https://example.com/a.axe?sig=x")).toBe(true);
  expect(isRemoteUrl("http://localhost:3000/a.axe")).toBe(true);
  expect(isRemoteUrl("./agent.axe")).toBe(false);
  expect(isRemoteUrl("/abs/path/agent.axe")).toBe(false);
  expect(isRemoteUrl("agent.axe")).toBe(false);
});

test("loadBundleBytes reads a local path", async () => {
  const bytes = await loadBundleBytes(bundlePath);
  expect(bytes.byteLength).toBeGreaterThan(0);
});

test("check and inspect accept a remote URL", async () => {
  const bytes = await loadBundleBytes(bundlePath);
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(bytes, {
        headers: { "content-type": "application/octet-stream" },
      }),
  });
  try {
    const url = `http://localhost:${server.port}/agent.axe`;

    const info = await runInspect(url);
    expect(info.lockfile.bundle.name).toBe("remote-agent");
    expect(info.lockfile.bundle.version).toBe("0.2.0");

    const checked = await runCheck({ bundlePath: url });
    expect(checked.bundleName).toBe("remote-agent");
    expect(checked.fileCount).toBe(2);
  } finally {
    server.stop(true);
  }
});

test("loadBundleBytes throws on a non-2xx remote response", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response("nope", { status: 404 }),
  });
  try {
    const url = `http://localhost:${server.port}/missing.axe`;
    await expect(loadBundleBytes(url)).rejects.toThrow(/404/);
  } finally {
    server.stop(true);
  }
});

test("loadBundleBytes stops a decoded body that passes the cap", async () => {
  // A gzip body that inflates to 4 MiB of zeros: the cap counts the decoded
  // bytes that fetch hands back, not the bytes on the wire.
  const decoded = new Uint8Array(4 * 1024 * 1024);
  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(Bun.gzipSync(decoded), {
        headers: { "content-encoding": "gzip" },
      }),
  });
  try {
    const url = `http://localhost:${server.port}/bomb.axe`;
    await expect(loadBundleBytes(url, 1024 * 1024)).rejects.toThrow(
      "bundle download exceeds the 1048576-byte cap",
    );
    expect((await loadBundleBytes(url, decoded.byteLength)).byteLength).toBe(
      decoded.byteLength,
    );
  } finally {
    server.stop(true);
  }
});
