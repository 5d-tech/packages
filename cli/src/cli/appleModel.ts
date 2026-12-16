// The isolated VM can request inference over vsock. Only this host process
// knows the provider URL and token. Guest headers never select a destination.
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { SandboxSpec } from "./run";

/** The CLI supplies the base URL. Never resolve a guest path against it. */
export function modelBase(raw: string): URL {
  const url = new URL(raw);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search
  ) {
    throw new Error(
      "Apple VM needs a plain HTTP(S) model base URL without credentials, query or fragment.",
    );
  }
  return url;
}

/** Reject arbitrary paths, even on the chosen model server. */
export function inferenceRoute(
  method: string | undefined,
  path: string | undefined,
) {
  if (method !== "POST") return;
  if (path === "/v1/chat/completions") return "/chat/completions";
  if (path === "/v1/responses") return "/responses";
  return;
}

// Bound host work even when the guest bypasses its loopback proxy. The idle
// deadline restarts on upstream data so a long active stream can finish.
const defaults = {
  concurrent: 4,
  bodyBytes: 8 * 1024 * 1024,
  uploadMs: 30_000,
  idleMs: 120_000,
};

/** A private reverse proxy with one fixed origin and one budget per VM. */
export function modelBroker(
  base: URL,
  secret: SandboxSpec["authSecret"],
  overrides: Partial<typeof defaults> = {},
) {
  if (
    secret &&
    (base.protocol !== "https:" || !secret.allowedHosts.includes(base.host))
  ) {
    throw new Error(
      "Apple VM refused an untrusted model credential destination.",
    );
  }
  const limits = { ...defaults, ...overrides };
  const active = new Set<AbortController>();
  const server = createServer((req, res) => {
    // One exchange per channel. A refused upload must not occupy a keep-alive slot.
    res.setHeader("connection", "close");
    const route = inferenceRoute(req.method, req.url);
    if (
      !route ||
      (secret && req.headers.authorization !== `Bearer ${secret.placeholder}`)
    ) {
      res.writeHead(403).end();
      return;
    }
    const declared = Number(req.headers["content-length"] ?? limits.bodyBytes);
    if (
      !Number.isSafeInteger(declared) ||
      declared < 0 ||
      declared > limits.bodyBytes
    ) {
      res.writeHead(413).end();
      return;
    }
    if (active.size >= limits.concurrent) {
      res.writeHead(429).end();
      return;
    }
    const controller = new AbortController();
    active.add(controller);
    let timer = setTimeout(() => fail(408), limits.uploadMs);
    /** Cancel the upstream on a timeout, disconnect or completed reply. */
    function release() {
      if (!active.delete(controller)) return;
      clearTimeout(timer);
      controller.abort();
    }
    /** A partial stream cannot carry another HTTP status. */
    function fail(status: number) {
      if (controller.signal.aborted) return;
      release();
      if (res.headersSent) res.destroy();
      else res.writeHead(status).end();
    }
    res.once("close", release);
    res.once("finish", release);
    req.once("error", release);
    // Check chunked uploads too. Do not send a partial request to a billed API.
    // A single bounded buffer also caps overhead for many small chunks.
    const body = Buffer.alloc(declared);
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      if (controller.signal.aborted) return;
      if (size + chunk.length > declared) {
        fail(413);
        return;
      }
      body.set(chunk, size);
      size += chunk.length;
    });
    req.once("end", () => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      timer = setTimeout(() => fail(504), limits.idleMs);
      const url = new URL(base.href);
      url.pathname = url.pathname.replace(/\/$/u, "") + route;
      const request = base.protocol === "https:" ? httpsRequest : httpRequest;
      const headers = secret
        ? {
            "content-type": "application/json",
            authorization: `Bearer ${secret.value}`,
          }
        : { "content-type": "application/json" };
      const upstream = request(
        url,
        {
          method: "POST",
          signal: controller.signal,
          headers,
        },
        (reply) => {
          const status = reply.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            reply.destroy();
            fail(502);
            return;
          }
          res.writeHead(status, {
            "content-type": reply.headers["content-type"] ?? "application/json",
          });
          reply.on("data", () => {
            if (!controller.signal.aborted) timer.refresh();
          });
          reply.on("error", () => fail(502));
          reply.pipe(res);
        },
      );
      upstream.on("error", () => fail(502));
      upstream.end(body.subarray(0, size));
    });
  });
  server.maxConnections = 8;
  server.headersTimeout = limits.uploadMs;
  server.requestTimeout = limits.uploadMs;
  server.setTimeout(Math.max(limits.uploadMs, limits.idleMs) + 1000);
  return server;
}
