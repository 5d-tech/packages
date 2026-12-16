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

/** A private, fixed-origin reverse proxy. No CONNECT, redirects or guest-defined headers. */
export function modelBroker(base: URL, secret: SandboxSpec["authSecret"]) {
  if (
    secret &&
    (base.protocol !== "https:" || !secret.allowedHosts.includes(base.host))
  ) {
    throw new Error(
      "Apple VM refused an untrusted model credential destination.",
    );
  }
  return createServer((req, res) => {
    const route = inferenceRoute(req.method, req.url);
    if (
      !route ||
      (secret && req.headers.authorization !== `Bearer ${secret.placeholder}`)
    ) {
      res.writeHead(403).end();
      return;
    }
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
        headers,
      },
      (reply) => {
        const status = reply.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          reply.destroy();
          res.writeHead(502).end();
          return;
        }
        res.writeHead(status, {
          "content-type": reply.headers["content-type"] ?? "application/json",
        });
        reply.on("error", () => res.destroy());
        reply.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
}
