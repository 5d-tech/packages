// The local listener has one host-owned run and no client credentials.
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { knownRoute } from "./hybrid";
import { serveRuntime } from "./server";
import type { PicSession } from "./session";

const current = "2026-07-28";
const rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).default({}),
});
const waiting = z.object({
  result: z.object({
    resultType: z.literal("input_required"),
    requestState: z.string(),
  }),
});

/** Adapt stateless Streamable HTTP clients that still negotiate an MCP version at initialize. */
async function mcp(run: PicSession, request: Request, headers: Headers) {
  const parsed = rpc.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const { method, params, id } = parsed.data;
  if (id === undefined)
    return new Response(null, {
      status: method.startsWith("notifications/") ? 202 : 400,
    });
  const result = (value: Record<string, z.core.util.JSONType>) =>
    Response.json({ jsonrpc: "2.0", id, result: value });
  if (method === "initialize") {
    const version = z.string().safeParse(params.protocolVersion).data;
    return result({
      protocolVersion:
        version !== undefined &&
        ["2025-03-26", "2025-06-18", "2025-11-25"].includes(version)
          ? version
          : "2025-11-25",
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: "aex-pic", version: "1" },
    });
  }
  if (method === "ping") return result({});
  if (method === "resources/templates/list")
    return result({ resourceTemplates: [] });
  const legacy =
    !request.headers.has("mcp-method") &&
    request.headers.get("mcp-protocol-version") !== current;
  if (legacy) {
    const name = z
      .string()
      .safeParse(method === "tools/call" ? params.name : params.uri).data;
    if (name !== undefined) {
      if (!/^[\x20-\x7e]+$/u.test(name))
        return new Response(null, { status: 400 });
      headers.set("mcp-name", name);
    }
    headers.set("mcp-method", method);
    headers.set("mcp-protocol-version", current);
    params._meta = {
      "io.modelcontextprotocol/protocolVersion": current,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
  }
  headers.set("accept", "application/json, text/event-stream");
  const send = (callId: string | number) =>
    run.endpoint.fetch(
      new Request("http://runtime.invalid/rt/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: callId, method, params }),
        signal: request.signal,
      }),
    );
  const response = await send(id);
  if (
    !legacy ||
    method !== "tools/call" ||
    !response.ok ||
    !response.headers.get("content-type")?.includes("application/json")
  )
    return response;
  let value: unknown = await response.json();
  const deadline = Date.now() + 120000;
  for (;;) {
    const pending = waiting.safeParse(value);
    if (!pending.success)
      return Response.json({
        ...z.record(z.string(), z.unknown()).parse(value),
        id,
      });
    if (Date.now() >= deadline)
      return result({
        isError: true,
        content: [{ type: "text", text: "Owner review timed out." }],
      });
    await delay(1000, undefined, { signal: request.signal });
    params.requestState = pending.data.result.requestState;
    const next = await send(crypto.randomUUID());
    if (!next.ok) return next;
    value = await next.json();
  }
}

/** Accept only the public data routes. Never copy cookies or client authorization into the runtime. */
export function serveLoopback(run: PicSession, port: number) {
  return serveRuntime(
    {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/pic/info" && request.method === "GET")
          return Response.json({
            pairing: false,
            models: "/pic/tokens",
            mcp: "/pic/mcp",
            types: [...new Set(run.models.map((pin) => pin.type))],
          });
        const route =
          path === "/pic/mcp"
            ? "/rt/mcp"
            : path.startsWith("/pic/tokens/")
              ? path.slice(4)
              : "";
        if (!knownRoute(request, route))
          return new Response(null, {
            status: path === "/pic/mcp" ? 405 : 404,
          });
        const headers = new Headers({ authorization: "Bearer " + run.token });
        for (const [name, value] of request.headers) {
          if (
            [
              "accept",
              "content-type",
              "idempotency-key",
              "mcp-method",
              "mcp-name",
              "mcp-protocol-version",
            ].includes(name) ||
            name.startsWith("mcp-param-")
          )
            headers.set(name, value);
        }
        if (request.method === "POST") {
          const type = headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase();
          if (
            type !== "application/json" &&
            !(
              route === "/tokens/images/edits" && type === "multipart/form-data"
            )
          )
            return new Response(null, { status: 415 });
        }
        if (route === "/rt/mcp") return mcp(run, request, headers);
        return run.endpoint.fetch(
          new Request("http://runtime.invalid" + route, {
            method: request.method,
            headers,
            body: request.body ? await request.arrayBuffer() : undefined,
            signal: request.signal,
          }),
        );
      },
    },
    { host: "127.0.0.1", port, loopbackOnly: true },
  );
}
