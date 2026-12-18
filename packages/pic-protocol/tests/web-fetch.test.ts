// SSRF boundaries, inert extraction and conversation host authorization for direct fetching.
import { expect, test } from "bun:test";
import { createServer, request as httpRequest } from "node:http";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import { createRuntime } from "../src/runtime";
import {
  createPublicHttp,
  isPublicAddress,
  publicHttp,
  publicUrl,
} from "../src/safe-http";
import { ephemeralRuntimeStore } from "../src/state";
import {
  extractMarkdown,
  sniffMedia,
  webFetchComponent,
} from "../src/web-fetch";
import { identity, rtRequest } from "./adapter-support";

test("public transport refuses private, alternate IP spellings and transition-address bypasses", async () => {
  for (const address of [
    "0.1.2.3",
    "127.0.0.1",
    "10.1.2.3",
    "172.31.1.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.100.100.200",
    "224.1.2.3",
    "240.0.0.1",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "64:ff9b::a00:1",
    "64:ff9b:1::a00:1",
    "2002:7f00:1::",
    "2001:db8::1",
  ])
    expect(isPublicAddress(address)).toBe(false);
  expect(isPublicAddress("8.8.8.8")).toBe(true);
  expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
  for (const url of [
    "http://127.1",
    "http://2130706433",
    "http://0x7f000001",
    "http://[::ffff:127.0.0.1]",
    "http://localhost",
  ])
    await expect(
      publicHttp(url, { signal: AbortSignal.timeout(5000) }),
    ).rejects.toThrow();
  for (const url of [
    "file:///etc/passwd",
    "http://user:password@example.com",
    "http://example.com:1234",
    "http://[fe80::1%25eth0]",
    "https://example.com/\nInjected",
  ])
    expect(() => publicUrl(url)).toThrow();
});

test("HTML extraction never executes scripts or loads resources and binary classification uses bytes", () => {
  const extracted = extractMarkdown(
    '<h1>Title</h1><script>fetch("https://bad")</script><style>secret</style><p>Hello &amp; goodbye <a href="/more">link</a></p><iframe src="http://localhost">hidden</iframe><img src="http://localhost/private">',
    "https://example.com/page",
  );
  expect(extracted).toContain("# Title");
  expect(extracted).toContain("Hello & goodbye");
  expect(extracted).toContain("https://example.com/more");
  expect(extracted).not.toContain("fetch(");
  expect(extracted).not.toContain("secret");
  expect(extracted).not.toContain("localhost");
  expect(sniffMedia(Buffer.from("%PDF-1.7\nbody"))).toBe("application/pdf");
  expect(sniffMedia(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(
    "image/png",
  );
  expect(sniffMedia(Buffer.from("not a PNG"))).toBeUndefined();
});

test("transport pins DNS, checks the connected peer, bounds decompression and rechecks redirects", async () => {
  let received = 0;
  let mode = "text";
  let receivedContentType: string | undefined;
  const server = createServer((incoming, response) => {
    receivedContentType = incoming.headers["content-type"];
    received++;
    if (mode === "gzip") {
      response.writeHead(200, { "content-encoding": "gzip" });
      response.end(gzipSync(Buffer.from("a".repeat(2000))));
    } else if (mode === "redirect") {
      response.writeHead(302, { location: "http://127.0.0.1/private" });
      response.end();
    } else response.end("public fixture");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = z.object({ port: z.number() }).parse(server.address()).port;
  let syntheticPublicPeer = false;
  let resolutions = 0;
  const request = createPublicHttp({
    async resolve() {
      resolutions++;
      return [{ address: "8.8.8.8", family: 4 }];
    },
    dial(options) {
      expect(options.hostname).toBe("8.8.8.8");
      expect(options.agent).toBe(false);
      expect(options.rejectUnauthorized).toBe(true);
      const connection = httpRequest({
        ...options,
        hostname: "127.0.0.1",
        port,
      });
      // The positive fixture simulates a public peer; the negative path uses the actual socket address.
      if (syntheticPublicPeer)
        connection.once("socket", (socket) =>
          Object.defineProperty(socket, "remoteAddress", { value: "8.8.8.8" }),
        );
      return connection;
    },
  });
  try {
    const options = { signal: AbortSignal.timeout(10_000) };
    await expect(
      request("http://public.example/page", options),
    ).rejects.toThrow("connected address");
    expect(received).toBe(0);
    expect(resolutions).toBe(1);
    syntheticPublicPeer = true;
    expect(
      (await request("http://public.example/page", options)).body.toString(),
    ).toBe("public fixture");
    expect(resolutions).toBe(2);
    const formResponse = await request("http://public.example/token", {
      ...options,
      method: "POST",
      body: "grant_type=refresh_token&refresh_token=fixture",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "MCP-Protocol-Version": "2025-11-25",
        accept: "application/json",
      },
      maxRedirects: 0,
    });
    expect(formResponse.status).toBe(200);
    expect(receivedContentType).toBe("application/x-www-form-urlencoded");
    mode = "gzip";
    await expect(
      request("http://public.example/page", { ...options, maxBytes: 1000 }),
    ).rejects.toThrow("exceeds");
    mode = "redirect";
    await expect(
      request("http://public.example/page", options),
    ).rejects.toThrow("Refused network address");
    const before = received;
    await expect(
      request("http://public.example/page", {
        ...options,
        allowHost: async (host) => host === "public.example",
      }),
    ).rejects.toThrow("Host approval required for 127.0.0.1");
    expect(received).toBe(before + 1);
    const mixed = createPublicHttp({
      async resolve() {
        return [
          { address: "8.8.8.8", family: 4 },
          { address: "10.0.0.1", family: 4 },
        ];
      },
      dial() {
        throw new Error("Must not dial mixed DNS answers");
      },
    });
    await expect(mixed("http://public.example", options)).rejects.toThrow(
      "DNS address set",
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("fetch asks once per exact host, persists rules on resume, and revocation blocks execution", async () => {
  const fetched: string[] = [];
  const component = webFetchComponent(async (url, options) => {
    if (!(await options.allowHost?.(new URL(url).hostname)))
      throw new Error("Refused host");
    fetched.push(url);
    return {
      url,
      status: 200,
      headers: new Headers({ "content-type": "text/html" }),
      body: Buffer.from("<h1>Safe data</h1>"),
    };
  });
  const runtime = createRuntime({
    runtimeVersion: "2026-12-11",
    store: ephemeralRuntimeStore(),
    tools: component.tools,
  });
  const run = await runtime.control.launch({
    ...identity,
    grants: ["web:fetch"],
    interactive: true,
  });
  const pending = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "web_fetch",
        arguments: { url: "https://example.com/a" },
      }),
    )
  ).json();
  const state = z.string().parse(pending.result.requestState);
  expect(fetched).toEqual([]);
  expect((await runtime.control.approvals("person"))[0]?.fetchHost).toBe(
    "example.com",
  );
  await runtime.control.resolve("person", state, true);
  const first = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "web_fetch",
        arguments: { url: "https://other.test/stolen" },
        requestState: state,
      }),
    )
  ).json();
  expect(first.result.content[0].text).toContain("Safe data");
  expect(fetched).toEqual(["https://example.com/a"]);
  const resumed = await runtime.control.launch({ ...identity, grants: [] });
  const next = await (
    await runtime.fetch(
      rtRequest(resumed.token, "tools/call", {
        name: "web_fetch",
        arguments: { url: "https://example.com/b" },
      }),
    )
  ).json();
  expect(next.result.isError).not.toBe(true);
  const subdomain = await (
    await runtime.fetch(
      rtRequest(run.token, "tools/call", {
        name: "web_fetch",
        arguments: { url: "https://sub.example.com" },
      }),
    )
  ).json();
  expect(subdomain.result.resultType).toBe("input_required");
  await runtime.control.revokeGrant("person", resumed.runId, "web:fetch");
  await runtime.fetch(
    rtRequest(run.token, "tools/call", {
      name: "web_fetch",
      arguments: { url: "https://example.com/c" },
    }),
  );
  expect(fetched).toHaveLength(2);
});

test("fetch detects MIME mismatches, truncates text and returns binary as MCP content", async () => {
  let body = Buffer.from("%PDF-1.7\nbody");
  let mime = "image/png";
  const tool = webFetchComponent(async (url) => ({
    url,
    status: 200,
    body,
    headers: new Headers({ "content-type": mime }),
  })).tools?.[0];
  if (!tool) throw new Error("Missing tool");
  const context = {
    signal: AbortSignal.timeout(5000),
    requestId: "test",
    async allowFetchHost() {
      return true;
    },
  };
  const scope = { ...identity, runId: "run" };
  expect(
    (await tool.execute(context, scope, { url: "https://example.com" }))
      .isError,
  ).toBe(true);
  mime = "application/pdf";
  expect(
    (await tool.execute(context, scope, { url: "https://example.com" }))
      .content[1]?.type,
  ).toBe("resource");
  mime = "text/plain";
  body = Buffer.from("a".repeat(300_000));
  expect(
    JSON.stringify(
      await tool.execute(context, scope, { url: "https://example.com" }),
    ),
  ).toContain("truncated");
});

test("WebM sniffing rejects a video track even when it contains an audio codec", () => {
  // Minimal bounded EBML header, Segment, Tracks and TrackEntry.
  const audio = Buffer.from(
    "1a45dfa3874282847765626d18538067941654ae6b8fae8d8381028688415f564f52424953",
    "hex",
  );
  expect(sniffMedia(audio)).toBe("audio/webm");
  const video = Buffer.from(audio);
  const type = video.indexOf(Buffer.from("838102", "hex"));
  expect(type).toBeGreaterThan(0);
  video[type + 2] = 1;
  expect(sniffMedia(video)).toBeUndefined();
});
