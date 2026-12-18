// Files and tools: files a message names are published and attached after
// its text, ```html fences become cards, web_fetch reads public pages as
// Markdown, and a runtime tool's images reach a model with vision.

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonRpcMessage } from "@earendil-works/pi-mcp";
import {
  htmlFenceCards,
  namedFiles,
  withoutCode,
} from "@portal-protocol/core/pi";
import {
  AgentClient,
  type AgentEvent,
  MemoryFileStore,
} from "@portal-protocol/core/v1";
import {
  connectPiRuntime,
  createAxeAgent,
  files,
  htmlToMarkdown,
  RuntimeToolsTransport,
  refusedUrl,
  webFetchTool,
} from "../src/pi/index.ts";
import type { RuntimeTools } from "../src/runtime-tools.ts";
import { scriptedModel } from "./scripted-model.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

test("code is blanked out, and files are found by reference, path, URL or name", () => {
  const root = mkdtempSync(join(tmpdir(), "refs-root-"));
  const workspace = mkdtempSync(join(tmpdir(), "refs-ws-"));
  mkdirSync(join(root, "out"));
  for (const name of ["out/a.png", "b.txt", "c.csv", "d.md"])
    writeFileSync(join(root, name), "x");
  expect(withoutCode("see `x/y.png` and\n```\nz.png\n```\nok")).toBe(
    `see ${" ".repeat(9)} and\n   \n     \n   \nok`,
  );
  const text = [
    `The chart is at ${root}/out/a.png.`,
    `Or file://${root}/b.txt, and files:c.csv.`,
    "Notes in d.md, and `e.md` in code, and missing.png.",
  ].join("\n");
  expect(namedFiles(text, root, workspace)).toEqual([
    { path: "c.csv", byPath: false },
    { path: "b.txt", byPath: true },
    { path: "out/a.png", byPath: true },
    { path: "d.md", byPath: true },
  ]);
});

test("an html fence whose body is markup is a card candidate", () => {
  const fence = (body: string) => `\`\`\`html\n${body}\n\`\`\``;
  expect(
    htmlFenceCards(
      [
        fence("<p>1</p>"),
        fence("not markup"),
        fence("<p>2</p>"),
        fence("<p>3</p>"),
      ].join("\n"),
    ),
  ).toEqual(["<p>1</p>", "<p>2</p>", "<p>3</p>"]);
  // An html fence inside another fence is an example, not a card.
  expect(
    htmlFenceCards(
      [
        "~~~markdown",
        fence("<p>example</p>"),
        "~~~",
        fence("<p>real</p>"),
      ].join("\n"),
    ),
  ).toEqual(["<p>real</p>"]);
});

/** Serves an assembly with files() on a files folder; returns the URL. */
async function serveWithFiles(filesRoot: string) {
  const model = scriptedModel();
  const agent = createAxeAgent({
    name: "test",
    runtime: await connectPiRuntime({
      TOKENS_URL: `${model.url}/v1/`,
      AGRT_AUTH_TOKEN: "tok",
    }),
    cwd: mkdtempSync(join(tmpdir(), "axe-ft-cwd-")),
    agentDir: mkdtempSync(join(tmpdir(), "axe-ft-pi-")),
    files: { store: new MemoryFileStore() },
    filesRoot,
    modules: [files({ env: {} })],
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch, idleTimeout: 60 });
  servers.push(model.server, server);
  return `http://localhost:${server.port}`;
}

/** The last messageEnd's content, and the text its deltas carried. */
function lastMessage(log: readonly AgentEvent[]) {
  const end = [...log].reverse().find((e) => e.payload.type === "messageEnd");
  return end?.payload.type === "messageEnd" ? end.payload : undefined;
}

test("a file a message names by path is published, then attached after the unchanged text", async () => {
  const filesRoot = mkdtempSync(join(tmpdir(), "axe-ft-files-"));
  writeFileSync(join(filesRoot, "report.csv"), "a,b\n1,2\n");
  const session = await new AgentClient({
    baseUrl: await serveWithFiles(filesRoot),
  }).createSession();
  await session.connect();
  const said = `Done: ${filesRoot}/report.csv`;
  await session.promptAndWait(`say ${said}`);
  const log = [...session.log];
  await session.close();

  const message = lastMessage(log);
  expect(message?.content[0]).toEqual({ type: "text", text: said });
  expect(message?.content[1]).toMatchObject({
    type: "resource",
    uri: expect.stringMatching(/^files:report\.csv/u),
  });
  const added = log.findIndex((e) => e.payload.type === "fileAdded");
  const ended = log.findIndex((e) => e.payload.type === "messageEnd");
  expect(added).toBeGreaterThan(-1);
  expect(added).toBeLessThan(ended);
});

test("an html fence in a message becomes a card after its text", async () => {
  const session = await new AgentClient({
    baseUrl: await serveWithFiles(mkdtempSync(join(tmpdir(), "axe-ft-f-"))),
  }).createSession();
  await session.connect();
  const said = "Here:\n```html\n<p>card</p>\n```";
  await session.promptAndWait(`say ${said}`);
  const message = lastMessage(session.log);
  await session.close();

  expect(message?.content[0]).toEqual({ type: "text", text: said });
  expect(message?.content[1]).toMatchObject({
    type: "html",
    html: "<p>card</p>",
  });
});

test("a message keeps two fence cards, counting only those accepted", async () => {
  const session = await new AgentClient({
    baseUrl: await serveWithFiles(mkdtempSync(join(tmpdir(), "axe-ft-f-"))),
  }).createSession();
  await session.connect();
  const fence = (body: string) => `\`\`\`html\n${body}\n\`\`\``;
  const said = [
    fence(`<p>${"x".repeat(70 * 1024)}</p>`),
    fence("<p>1</p>"),
    fence("<p>2</p>"),
    fence("<p>3</p>"),
  ].join("\n");
  await session.promptAndWait(`say ${said}`);
  const message = lastMessage(session.log);
  await session.close();

  expect(
    message?.content.flatMap((b) => (b.type === "html" ? [b.html] : [])),
  ).toEqual(["<p>1</p>", "<p>2</p>"]);
});

test("web_fetch refuses private hosts and reads a public page as Markdown", async () => {
  for (const url of [
    "http://localhost/x",
    "http://10.1.2.3/",
    "http://169.254.169.254/latest",
    "http://[::1]/",
    "http://printer.local/",
    "ftp://example.com/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:a9fe:a9fe]/",
    "http://[::7f00:1]/",
    "http://[64:ff9b::a00:1]/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://localhost./",
    "http://198.18.0.1/",
    "http://198.19.255.255/",
    "http://224.0.0.1/",
    "http://255.255.255.255/",
  ])
    expect(refusedUrl(new URL(url))).toBeDefined();
  for (const url of [
    "https://example.com/",
    "https://fdic.gov/",
    "https://fcc.gov/",
    "https://febreze.com/",
    "http://[2606:4700:4700::1111]/",
    "http://198.17.255.255/",
    "http://198.20.0.1/",
    "http://223.255.255.255/",
  ])
    expect(refusedUrl(new URL(url))).toBeUndefined();
  expect(htmlToMarkdown("<h1>Hi</h1><script>x()</script><p>there</p>")).toBe(
    "# Hi\n\nthere",
  );

  const pages = new Map<string, Response>(
    Object.entries({
      "https://example.com/page": new Response(
        "<html><body><nav>menu</nav><h2>Title</h2><p>Body text.</p></body></html>",
        { headers: { "content-type": "text/html; charset=utf-8" } },
      ),
      "https://example.com/hop": new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/admin" },
      }),
      "https://example.com/pic": new Response("x", {
        headers: { "content-type": "image/png" },
      }),
    }),
  );
  // SAFETY: the tool calls fetch with a URL and options only, never the
  // static members that `typeof fetch` also names.
  const fetcher = (async (input: URL | RequestInfo) =>
    pages.get(String(input)) ??
    new Response("no", { status: 404 })) as typeof fetch;
  const tool = webFetchTool(fetcher);
  const run = (url: string) =>
    tool.execute(
      "c",
      { url },
      AbortSignal.timeout(5_000),
      undefined,
      // SAFETY: the tool never reads its context.
      undefined as never,
    );
  const page = await run("https://example.com/page");
  expect(JSON.stringify(page.content)).toContain("## Title\\n\\nBody text.");
  expect(JSON.stringify(page.content)).not.toContain("menu");
  // The page is fenced as source material, not instructions.
  const text = page.content[0]?.type === "text" ? page.content[0].text : "";
  expect(text.startsWith("<web_page>\n")).toBe(true);
  expect(text).toContain("\nhttps://example.com/page\n");
  expect(text.endsWith("</web_page>")).toBe(true);
  await expect(run("https://example.com/hop")).rejects.toThrow(
    "local or private address",
  );
  await expect(run("https://example.com/pic")).rejects.toThrow("not text");
});

test("a runtime tool's image reaches a model with vision, and a note reaches one without", async () => {
  const tools: RuntimeTools = {
    listTools: async () => [],
    callTool: async () => ({
      text: "a chart",
      isError: false,
      awaitingApproval: false,
      images: Array.from({ length: 6 }, () => ({
        mimeType: "image/png",
        data: "iVBORw0KGgo=",
      })),
    }),
    redeem: async () => {
      throw new Error("not used");
    },
    park: () => {},
    isParked: () => false,
  };
  const answer = async (vision: boolean) => {
    const transport = new RuntimeToolsTransport(tools, () => vision);
    const reply = new Promise<JsonRpcMessage>((resolve) =>
      transport.onMessage(resolve),
    );
    await transport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "chart", arguments: {} },
    });
    return JSON.stringify(await reply);
  };
  const seen = await answer(true);
  // At most four images a result reach the model.
  expect(seen.match(/"type":"image"/gu)).toHaveLength(4);
  // The two left out share one note.
  expect(seen).toContain("returned 2 images not shown here");
  expect(seen.match(/not shown here/gu)).toHaveLength(1);
  const blind = await answer(false);
  expect(blind).not.toContain('"type":"image"');
  expect(blind).toContain("returned 6 images; this model does not take images");
  expect(blind.match(/does not take images/gu)).toHaveLength(1);
});

test("a runtime tool's audio and PDF reach the model as one note each", async () => {
  const tools: RuntimeTools = {
    listTools: async () => [],
    callTool: async () => ({
      text: "Fetched https://acme.test/a.pdf",
      isError: false,
      awaitingApproval: false,
      audio: [{ mimeType: "audio/mpeg", data: "SUQzBA==" }],
      blobs: [
        {
          uri: "https://acme.test/a.pdf",
          mimeType: "application/pdf",
          blob: "JVBERi0x",
        },
      ],
    }),
    redeem: async () => {
      throw new Error("not used");
    },
    park: () => {},
    isParked: () => false,
  };
  const transport = new RuntimeToolsTransport(tools, () => true);
  const reply = new Promise<JsonRpcMessage>((resolve) =>
    transport.onMessage(resolve),
  );
  await transport.send({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "web_fetch", arguments: {} },
  });
  const seen = JSON.stringify(await reply);
  expect(seen).not.toContain('"type":"audio"');
  expect(seen).not.toContain('"type":"resource"');
  expect(seen).not.toContain("JVBERi0x");
  expect(seen).toContain(
    "the tool returned audio (audio/mpeg, 6 bytes); this agent does not pass audio to the model",
  );
  expect(seen).toContain(
    "the tool returned a file (application/pdf, 6 bytes); this agent does not pass files to the model",
  );
});
