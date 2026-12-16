// Direct remote MCP clients and identity-scoped, approval-gated tool projection.

import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  CallContext,
  CredentialResolver,
  JsonRecord,
  RunIdentity,
  RuntimeTool,
  ToolResult,
} from "./contracts";
import { picMetadata } from "./profile";

const ObjectValue = z.record(z.string(), z.json());
const RemoteTool = z.object({
  name: z.string().min(1).max(256),
  description: z.string().max(32_768).optional(),
  inputSchema: ObjectValue,
});
export interface ConnectorClient {
  list(context: CallContext): Promise<z.infer<typeof RemoteTool>[]>;
  call(
    context: CallContext,
    name: string,
    input: JsonRecord,
  ): Promise<ToolResult>;
}
export interface ConnectorBinding {
  key: string;
  id: string;
  label: string;
  endpoint: string;
  client?: ConnectorClient;
}
export interface ConnectorSource {
  bindings(identity: RunIdentity): readonly ConnectorBinding[];
  tools(
    context: CallContext,
    identity: RunIdentity,
    grants: readonly string[],
  ): Promise<RuntimeTool[]>;
}

/** Normalizes a host-configured endpoint; never accepts URLs selected by an agent tool call. */
export function connectorUrl(value: string): string {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  )
    throw new Error(
      "Connector endpoint must be HTTPS or local HTTP, without credentials, query or fragment",
    );
  return url.href.replace(/\/$/u, "");
}

/** Creates a fresh SDK session per operation, so upstream sessions cannot cross runs or owners. */
export function remoteMcpClient(options: {
  url: string;
  credential?: CredentialResolver;
  fetch?: typeof fetch;
}): ConnectorClient {
  const endpoint = connectorUrl(options.url);
  const request = options.fetch ?? fetch;
  /** Bounds and origin-binds every SDK request, including session setup. No OAuth redirects or call retries. */
  async function connect<T>(
    context: CallContext,
    operation: (
      client: import("@modelcontextprotocol/sdk/client/index.js").Client,
    ) => Promise<T>,
  ): Promise<T> {
    const { Client } = await import(
      "@modelcontextprotocol/sdk/client/index.js"
    );
    const { StreamableHTTPClientTransport } = await import(
      "@modelcontextprotocol/sdk/client/streamableHttp.js"
    );
    const signal = AbortSignal.any([
      context.signal,
      AbortSignal.timeout(30_000),
    ]);
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
      },
      async fetch(input, init) {
        const outgoing = new Request(input.toString(), init);
        if (connectorUrl(outgoing.url) !== endpoint)
          throw new Error("Connector endpoint changed");
        // Listings are refreshed explicitly; never open an unbounded notification stream.
        if (outgoing.method === "GET")
          return new Response(null, { status: 405 });
        const headers = new Headers(outgoing.headers);
        headers.delete("authorization");
        const token = await options.credential?.resolve();
        if (token) headers.set("authorization", `Bearer ${token}`);
        const outgoingBody = outgoing.body ? await outgoing.text() : undefined;
        if (outgoingBody && Buffer.byteLength(outgoingBody) > 2 * 1024 * 1024)
          throw new Error("Connector request exceeds byte limit");
        const requestOptions = {
          method: outgoing.method,
          body: outgoingBody,
          headers,
          redirect: "error" as const,
          signal: AbortSignal.any([signal, outgoing.signal]),
        };
        let response = await request(outgoing.url, requestOptions);
        if (response.status === 401 && token && options.credential?.refresh) {
          await response.body?.cancel();
          headers.set(
            "authorization",
            `Bearer ${await options.credential.refresh(token)}`,
          );
          response = await request(outgoing.url, requestOptions);
        }
        let bytes = 0;
        const body = response.body?.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              bytes += chunk.byteLength;
              if (bytes > 2 * 1024 * 1024)
                throw new Error("Connector response exceeds byte limit");
              controller.enqueue(chunk);
            },
          }),
        );
        return new Response(body, {
          status: response.status,
          headers: response.headers,
        });
      },
    });
    const client = new Client(
      { name: "@pic-protocol/core", version: "0.1.0" },
      { capabilities: {} },
    );
    try {
      await client.connect(transport, { signal, timeout: 30_000 });
      return await operation(client);
    } finally {
      await client.close();
    }
  }
  return {
    async list(context) {
      return connect(context, async (client) => {
        const tools: z.infer<typeof RemoteTool>[] = [];
        const cursors = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < 8; page++) {
          const response = await client.listTools(cursor ? { cursor } : {}, {
            signal: context.signal,
            timeout: 30_000,
          });
          tools.push(...z.array(RemoteTool).max(128).parse(response.tools));
          if (tools.length > 128)
            throw new Error("Connector tool limit exceeded");
          if (!response.nextCursor) return tools;
          if (cursors.has(response.nextCursor))
            throw new Error("Connector pagination cycle");
          cursor = response.nextCursor;
          cursors.add(cursor);
        }
        throw new Error("Connector pagination limit exceeded");
      });
    },
    async call(context, name, input) {
      return connect(context, async (client) => {
        const result = await client.callTool(
          { name, arguments: input },
          undefined,
          { signal: context.signal, timeout: 30_000 },
        );
        const content = z
          .array(
            z.discriminatedUnion("type", [
              z.object({ type: z.literal("text"), text: z.string() }),
              z.object({
                type: z.enum(["image", "audio"]),
                data: z.string(),
                mimeType: z.string(),
              }),
              z.object({
                type: z.literal("resource_link"),
                uri: z.string(),
                name: z.string(),
                description: z.string().optional(),
                mimeType: z.string().optional(),
                size: z.number().nonnegative().optional(),
              }),
              z.object({
                type: z.literal("resource"),
                resource: z.object({
                  uri: z.string(),
                  mimeType: z.string().optional(),
                  text: z.string().optional(),
                  blob: z.string().optional(),
                }),
              }),
            ]),
          )
          .max(128)
          .parse(result.content);
        const outcome: ToolResult = {
          content,
          isError: result.isError === true,
        };
        if (result.structuredContent)
          outcome.structuredContent = ObjectValue.parse(
            result.structuredContent,
          );
        return outcome;
      });
    },
  };
}

/** Makes a readable bounded name, reserving digest space only when a collision exists. */
function projectedName(label: string, tool: string, suffix = ""): string {
  const clean = (value: string) =>
    value.toLowerCase().replace(/[^a-z0-9]+/gu, "_") || "tool";
  const budget = 64 - "mcp_3p_".length - 1 - suffix.length;
  const name = clean(tool).slice(0, budget - 1);
  return `mcp_3p_${clean(label).slice(0, budget - name.length)}_${name}${suffix}`;
}

/** Aggregates only the current identity's attached bindings; remote failures drop only that server. */
export function connectorSource(
  bindings: (identity: RunIdentity) => readonly ConnectorBinding[],
): ConnectorSource {
  return {
    bindings,
    async tools(context, identity, grants) {
      const attached = bindings(identity).filter((entry) =>
        grants.includes(`connectorRequirement:${entry.key}`),
      );
      if (attached.length > 32) throw new Error("Connector limit exceeded");
      const groups = await Promise.allSettled(
        attached.map(async (binding) => ({
          binding,
          tools: binding.client ? await binding.client.list(context) : [],
        })),
      );
      const rows = groups.flatMap((group) =>
        group.status === "fulfilled"
          ? group.value.tools.map((tool) => ({
              binding: group.value.binding,
              tool,
              name: projectedName(group.value.binding.label, tool.name),
            }))
          : [],
      );
      const counts = new Map<string, number>();
      for (const row of rows)
        counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
      for (const row of rows)
        if ((counts.get(row.name) ?? 0) > 1)
          row.name = projectedName(
            row.binding.label,
            row.tool.name,
            `_${createHash("sha256").update(`${row.binding.id}\0${row.tool.name}`).digest("hex").slice(0, 16)}`,
          );
      counts.clear();
      for (const row of rows)
        counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
      return rows
        .filter((row) => counts.get(row.name) === 1)
        .map(
          ({ binding, tool, name }): RuntimeTool => ({
            name,
            grant: `connectorRequirement:${binding.key}`,
            approval: "always",
            description: `External tool from connector ${binding.label}. Owner approval is required for each call.\n${tool.description ?? ""}`,
            inputSchema: tool.inputSchema,
            metadata: picMetadata({
              connector: binding.id,
              endpoint: binding.endpoint,
              tool: tool.name,
              origin: "external",
              approval: "gated",
            }),
            async execute(call, _identity, input) {
              if (!binding.client) throw new Error("Connector unavailable");
              return binding.client.call(call, tool.name, input);
            },
          }),
        );
    },
  };
}
