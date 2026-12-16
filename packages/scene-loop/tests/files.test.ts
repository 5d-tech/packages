// A scene-loop agent's session files: the shared file vectors
// (portal/specs/file-session-vectors.json) run against the agent that
// serveApp builds, not only against the SDK's bare server, and a prompt's
// attached files reach the model.

import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textBlock } from "@portal-protocol/core/v1";
import { runFileSessionCase } from "@portal-protocol/core/v1/testing";
import vectors from "../../../vendor/protocols/portal/specs/file-session-vectors.json";
import { sceneApp } from "../src/app.ts";
import { promptWithFiles, serveApp } from "../src/serve.ts";

const app = () =>
  sceneApp({
    title: "files",
    html: "<!doctype html><html><head></head><body></body></html>",
    state: { app: { load: () => ({ files: true }) } },
    events: () => ({}),
    turns: { model: "default", system: "" },
  });

for (const vector of vectors.cases)
  test(`file session vector: ${vector.name}`, async () => {
    const { server } = await serveApp(app(), {
      env: {},
      fileLimits: vectors.files,
    });
    await runFileSessionCase(server, vector);
  });

test("a prompt's attached files are listed for the model", () => {
  const sha256 = "a".repeat(64);
  const text = promptWithFiles({
    prompt: [
      textBlock("What is in this?"),
      {
        type: "resource",
        uri: "files:uploads/report%202026.pdf",
        mimeType: "application/pdf",
      },
      // Not a session file: not listed.
      { type: "resource", uri: "https://example.com/x" },
    ],
    history: [
      {
        sessionId: "s",
        sequence: 3,
        payload: {
          type: "fileAdded",
          path: "uploads/report 2026.pdf",
          sha256,
          size: 48_000,
          mimeType: "application/pdf",
        },
      },
    ],
  });
  expect(text).toBe(
    "What is in this?\n\nThe person attached these files:\n- uploads/report 2026.pdf (application/pdf, 47 KB)",
  );
});

test("a prompt without files is its text", () => {
  expect(promptWithFiles({ prompt: [textBlock("Hello")], history: [] })).toBe(
    "Hello",
  );
});

test("a local agent publishes scene assets directly from its mounted files folder", async () => {
  const root = await mkdtemp(join(tmpdir(), "scene-loop-files-"));
  try {
    const { server } = await serveApp(app(), { env: { FILES_ROOT: root } });
    const url = "http://localhost/portal.v1/sessions/local";
    const opened = await server.fetch(
      new Request(url, {
        method: "PUT",
        body: JSON.stringify({ events: [], suppressOpening: true }),
        headers: { "content-type": "application/json" },
      }),
    );
    expect(opened.ok).toBe(true);
    const path = "lib/editor.js",
      content = "window.ready=true";
    await server.publishFile(
      "local",
      path,
      new TextEncoder().encode(content),
      "text/javascript",
    );
    expect(await readFile(join(root, path), "utf8")).toBe(content);
    const asset = await server.fetch(new Request(`${url}/files/${path}`));
    expect(await asset.text()).toBe(content);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
