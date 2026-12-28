// A run-scoped PIC facade. Only the host chooses which upstream supplies each interface.
import { timingSafeEqual } from "node:crypto";
import { runtimeResponse } from "@axe-protocol/core/runtime-response";
import { z } from "zod";
import { boundedText } from "./http";
import type { PicSession } from "./session";

export interface PicEndpoint {
  fetch(request: Request): Promise<Response>;
}

export interface UpstreamPic {
  modelsUrl: string;
  runtimeUrl: string;
  token: string;
  provides: "models" | "context";
}

const routes = new Set([
  "/tokens/chat/completions",
  "/tokens/images/generations",
  "/tokens/images/edits",
  "/tokens/audio/speech",
  "/tokens/systemone",
]);
const infoUris = new Set([
  "rt://info",
  "pic://info",
  "pic://info/v3",
  "pic://info?include=schema",
]);

/** Keep the upstream token on the host, including on redirects and error paths. */
export function endpoint(base: string, suffix: string) {
  const url = new URL(base);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  )
    throw new Error("Upstream PIC requires HTTPS or a loopback address");
  url.pathname = url.pathname.replace(/\/$/, "") + suffix;
  return url;
}

/** Send only protocol headers and fixed routes. Never forward client authentication. */
export async function forward(
  upstream: Omit<UpstreamPic, "provides">,
  request: Request,
  path: string,
) {
  const rt = path === "/rt/mcp";
  const url = rt
    ? endpoint(upstream.runtimeUrl, "/mcp")
    : endpoint(upstream.modelsUrl, path.slice("/tokens".length));
  const headers = new Headers({ authorization: `Bearer ${upstream.token}` });
  for (const name of [
    "content-type",
    "accept",
    ...(rt
      ? ["mcp-method", "mcp-name", "mcp-protocol-version"]
      : ["idempotency-key"]),
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (rt) {
    for (const [name, value] of request.headers)
      if (name.startsWith("mcp-param-")) headers.set(name, value);
  }
  const response = await fetch(url, {
    method: request.method,
    headers,
    redirect: "error",
    body: request.body ? await request.arrayBuffer() : undefined,
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
  });
  const output = new Headers();
  for (const name of [
    "content-type",
    "retry-after",
    "cache-control",
    "x-request-id",
  ]) {
    const value = response.headers.get(name);
    if (value !== null) output.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    headers: output,
  });
}

const Fields = z.record(z.string(), z.unknown());
const Envelope = z.looseObject({
  result: z.looseObject({
    contents: z.array(z.looseObject({ uri: z.string(), text: z.string() })),
  }),
});

/** Both generations supply v2. A fixed host request avoids replaying guest metadata or approvals. */
export async function readModelInfo(
  token: string,
  signal: AbortSignal,
  send: (request: Request) => Promise<Response>,
) {
  const id = crypto.randomUUID();
  const version = "2026-07-28";
  const request = new Request("http://runtime.invalid/rt/mcp", {
    method: "POST",
    signal,
    headers: {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "mcp-method": "resources/read",
      "mcp-name": "rt://info",
      "mcp-protocol-version": version,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "resources/read",
      params: {
        uri: "rt://info",
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const response = await send(request);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`PIC context discovery failed (HTTP ${response.status})`);
  }
  return Envelope.parse(await infoReply(response, signal, id));
}

/** Read a single information reply, even if the provider leaves the event stream open. */
async function infoReply(
  response: Response,
  signal: AbortSignal,
  id: string | number,
) {
  const reply = await runtimeResponse(response, signal, 8 * 1024 * 1024);
  if (
    reply?.jsonrpc !== "2.0" ||
    reply.id !== id ||
    "method" in reply ||
    Object.hasOwn(reply, "error") === Object.hasOwn(reply, "result")
  )
    throw new Error("Invalid PIC information reply");
  return reply;
}

/** Replace only model facts. Grants, approvals, identity and storage belong to the context provider. */
async function withModels(
  request: Request,
  readContext: () => Promise<Response>,
  readModels: (signal: AbortSignal) => ReturnType<typeof readModelInfo>,
  extra?: string[],
) {
  const uri = request.headers.get("mcp-name");
  if (
    request.headers.get("mcp-method") !== "resources/read" ||
    !uri ||
    !infoUris.has(uri)
  )
    return readContext();
  const signal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(120_000),
  ]);
  const copy = request.clone();
  const response = await readContext();
  if (!response.ok) {
    void copy.body?.cancel().catch(() => undefined);
    return response;
  }
  // The context provider validates the guest request first. Correlate its
  // reply before asking a second provider for any model facts.
  const guest = await runtimeResponse(
    new Response(copy.body),
    signal,
    2 * 1024 * 1024,
  ).catch(() => undefined);
  const id = z.union([z.number(), z.string()]).safeParse(guest?.id);
  if (!id.success) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("Missing PIC information request id");
  }
  const parsed = await infoReply(response, signal, id.data);
  if (parsed.error) return Response.json(parsed);
  const envelope = Envelope.parse(parsed);
  const entry = envelope.result.contents.find((item) => item.uri === uri);
  if (!entry) throw new Error("Missing PIC information");
  const info = Fields.parse(JSON.parse(entry.text));
  const source = await readModels(signal);
  const facts = source.result.contents.find((item) => item.uri === "rt://info");
  if (!facts) throw new Error("Missing model information");
  const modelInfo = z
    .object({
      version: z.literal(2),
      config: z.object({ model: Fields.optional(), models: Fields.optional() }),
    })
    .parse(JSON.parse(facts.text));
  const { model, models } = modelInfo.config;
  if (!models && !model) throw new Error("Missing model aliases");
  if (extra) {
    const additions = Object.fromEntries(
      extra.map((alias) => {
        if (!models || !Object.hasOwn(models, alias))
          throw new Error("Missing delegated alias");
        return [alias, models[alias]];
      }),
    );
    if (info.schemaVersion === 3)
      info.models = { ...Fields.parse(info.models), ...additions };
    else if (info.version === 2) {
      const config = Fields.parse(info.config);
      info.config = {
        ...config,
        models: { ...Fields.optional().parse(config.models), ...additions },
      };
    } else throw new Error("Unsupported PIC information version");
  } else if (info.schemaVersion === 3) {
    info.models = { ...models };
    if (model)
      info.models = {
        ...models,
        default: {
          type: "llm",
          available: true,
          ...model,
          ...Fields.optional().parse(models?.default),
        },
      };
  } else if (info.version === 2) {
    info.config = { ...Fields.parse(info.config), model, models };
  } else throw new Error("Unsupported PIC information version");
  entry.text = JSON.stringify(info);
  return Response.json(envelope, { headers: { "cache-control": "no-store" } });
}

/** Compare the exact per-run bearer before dispatching any guest request. */
export function authorized(request: Request, token: string) {
  const expected = Buffer.from(`Bearer ${token}`);
  const supplied = Buffer.from(request.headers.get("authorization") ?? "");
  return (
    Boolean(token) &&
    supplied.length === expected.length &&
    timingSafeEqual(supplied, expected)
  );
}

/** Restrict the relay to the two public PIC interfaces. */
export function knownRoute(request: Request, path: string) {
  return (
    (request.method === "POST" && (path === "/rt/mcp" || routes.has(path))) ||
    (request.method === "GET" && path === "/tokens/models")
  );
}

/** Compose one local run and one upstream session, keeping a single guest credential. */
export function composePic(
  local: PicEndpoint,
  token: string,
  upstream: UpstreamPic,
): PicEndpoint {
  if (!token || !upstream.token)
    throw new Error("Both PIC sessions require credentials");
  endpoint(upstream.runtimeUrl, "/mcp");
  if (upstream.provides === "models") endpoint(upstream.modelsUrl, "/models");
  return {
    async fetch(request) {
      if (!authorized(request, token))
        return new Response(null, { status: 401 });
      const path = new URL(request.url).pathname;
      const rt = path === "/rt/mcp";
      if (!knownRoute(request, path))
        return new Response(null, { status: 404 });
      const remote = rt === (upstream.provides === "context");
      try {
        if (remote) {
          // A matching token can still have expired or been revoked.
          const check = await local.fetch(
            new Request("http://runtime.invalid/tokens/models", {
              headers: { authorization: `Bearer ${token}` },
              signal: request.signal,
            }),
          );
          if (!check.ok) return check;
          await check.body?.cancel();
        }
        const read = () =>
          remote ? forward(upstream, request, path) : local.fetch(request);
        if (!rt) return await read();
        return await withModels(request, read, (signal) =>
          readModelInfo(token, signal, (query) =>
            remote ? local.fetch(query) : forward(upstream, query, path),
          ),
        );
      } catch {
        return Response.json(
          { error: "PIC provider unavailable" },
          { status: 502 },
        );
      }
    },
  };
}

/** Add disjoint, launch-pinned aliases. The primary session owns all context and approvals. */
export function withModelAliases(
  primary: PicSession,
  extra: PicSession,
): PicSession {
  const models = [...primary.models, ...extra.models];
  const delegated = new Set(extra.models.map((pin) => pin.alias));
  if (
    delegated.has("default") ||
    new Set(models.map((pin) => pin.alias)).size !== models.length
  )
    throw new Error(
      "Additional aliases must be distinct and cannot include default",
    );
  let closed = false;
  return {
    ...primary,
    models,
    async dispose() {
      if (closed) return;
      closed = true;
      try {
        await extra.dispose();
      } finally {
        await primary.dispose();
      }
    },
    endpoint: {
      async fetch(request) {
        if (closed || !authorized(request, primary.token))
          return new Response(null, { status: 401 });
        const path = new URL(request.url).pathname;
        if (!knownRoute(request, path))
          return new Response(null, { status: 404 });
        try {
          if (path === "/rt/mcp") {
            return await withModels(
              request,
              () => primary.endpoint.fetch(request),
              (signal) =>
                readModelInfo(extra.token, signal, (query) =>
                  extra.endpoint.fetch(query),
                ),
              [...delegated],
            );
          }
          if (path === "/tokens/models") {
            const response = await primary.endpoint.fetch(request);
            if (!response.ok) return response;
            const catalog = z
              .looseObject({ data: z.array(Fields) })
              .parse(JSON.parse(await boundedText(response, 8 * 1024 * 1024)));
            const available = catalog.data.filter(
              (entry) => entry.owned_by !== "session",
            );
            const aliases = catalog.data.filter(
              (entry) => entry.owned_by === "session",
            );
            return Response.json({
              ...catalog,
              data: [
                ...aliases,
                ...extra.models.map((pin) => ({
                  id: pin.alias,
                  object: "model",
                  owned_by: "session",
                  type: pin.type,
                  pinned: pin.model ?? null,
                  available: !!pin.model,
                })),
                ...available,
              ],
            });
          }
          const multipart =
            path === "/tokens/images/edits" &&
            request.headers
              .get("content-type")
              ?.startsWith("multipart/form-data");
          const rawName = multipart
            ? await request
                .clone()
                .formData()
                .then((form) => form.get("model"))
                .catch(() => null)
            : Fields.safeParse(
                await request
                  .clone()
                  .json()
                  .catch(() => null),
              ).data?.model;
          const name = z.string().safeParse(rawName).data;
          if (name === undefined)
            return Response.json(
              { error: { type: "invalid_request_error" } },
              { status: 400 },
            );
          const type = path.startsWith("/tokens/images/")
            ? "image"
            : path === "/tokens/audio/speech"
              ? "speech"
              : path === "/tokens/systemone"
                ? "systemone"
                : "llm";
          const candidates = models.filter((pin) => pin.type === type);
          const pin =
            models.find((pin) => pin.alias === name) ??
            (type === "llm" && candidates.length === 1
              ? candidates[0]
              : candidates.find((pin) => pin.model === name));
          if (!pin || pin.type !== type)
            return Response.json(
              {
                error: {
                  type: pin ? "model_type_mismatch" : "unknown_model_alias",
                },
              },
              { status: 400 },
            );
          if (!pin.model)
            return Response.json(
              { error: { type: "model_alias_unavailable" } },
              { status: 404 },
            );
          const owner = delegated.has(pin.alias) ? extra : primary;
          if (owner === extra) {
            const check = await primary.endpoint.fetch(
              new Request("http://runtime.invalid/tokens/models", {
                headers: { authorization: `Bearer ${primary.token}` },
                signal: request.signal,
              }),
            );
            if (!check.ok) return check;
            await check.body?.cancel();
          }
          const headers = new Headers(request.headers);
          headers.set("authorization", `Bearer ${owner.token}`);
          headers.delete("content-length");
          return await owner.endpoint.fetch(
            new Request(request.url, {
              method: "POST",
              headers,
              body: await request.arrayBuffer(),
              signal: request.signal,
            }),
          );
        } catch {
          return Response.json(
            { error: "PIC provider unavailable" },
            { status: 502 },
          );
        }
      },
    },
  };
}
