// Composable authenticated RT server and model broker; owner control is programmatic only.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  infoResource,
  infoResources,
  picUserUuid,
  requestAction,
} from "@axe-protocol/core/pic-info";
import {
  type HeaderParameter,
  headerParameters,
  headerText,
  parameterValues,
  visitHeaderAnnotations,
} from "@axe-protocol/core/runtime-headers";
import Ajv, { type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { z } from "zod";
import { chatRequestSchema } from "./chat-schema";
import type { ConnectorSource } from "./connectors";
import type {
  CallContext,
  JsonRecord,
  MemoryBackend,
  MemorySynthesizer,
  ModelDescriptor,
  ModelProvider,
  RunIdentity,
  RuntimeResource,
  RuntimeTool,
} from "./contracts";
import type { GenerationStore } from "./generations";
import { boundedBytes, inlineImage } from "./media";
import { memoryTools } from "./memory";
import { picMetadata, resourceKey, resourceUris } from "./profile";
import { boundedText } from "./providers";
import { publicUrl } from "./safe-http";
import type { RuntimeStore, StoredApproval, StoredRun } from "./state";
import {
  brokerReplyForUpstreamError,
  withoutStreamErrorEvents,
} from "./upstream-error";

const REVISION = "2026-07-28";
const JsonObject = z.record(z.string(), z.json());
const Rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(256), z.number()]),
  method: z.string(),
  params: z
    .object({
      _meta: z
        .object({
          "io.modelcontextprotocol/protocolVersion": z.string().optional(),
          "io.modelcontextprotocol/clientCapabilities": JsonObject,
        })
        .passthrough(),
      name: z.string().optional(),
      uri: z.string().optional(),
      arguments: JsonObject.optional(),
      requestState: z.string().max(256).optional(),
    })
    .passthrough(),
});
/** Require exactly the annotated non-null arguments, including on retries. */
function matchesParameters(
  headers: Headers,
  fields: HeaderParameter[],
  args: JsonRecord,
) {
  const expected = parameterValues(fields, args);
  if (!expected) return false;
  for (const [name, header] of headers) {
    if (!name.startsWith("mcp-param-")) continue;
    const value = expected.get(name);
    const text = headerText(header);
    if (value === undefined || text === undefined) return false;
    if (Number.isSafeInteger(value)) {
      if (!/^-?\d+(?:\.0+)?$/u.test(text) || Number(text) !== value)
        return false;
    } else if (text !== String(value)) return false;
    expected.delete(name);
  }
  return expected.size === 0;
}

/** Reports transport errors with the HTTP status and the original RPC id. */
function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: JsonRecord,
) {
  return Response.json(
    { jsonrpc: "2.0", id, error: { code, message, data } },
    { status: code === -32601 ? 404 : 400 },
  );
}

/** Check the mirrored fields before selecting any operation or grant. */
function headerError(
  headers: Headers,
  { id, method, params }: z.infer<typeof Rpc>,
  fields: HeaderParameter[] = [],
) {
  const requested = params._meta["io.modelcontextprotocol/protocolVersion"];
  const name = headerText(headers.get("mcp-name"));
  if (
    !requested ||
    !/^\d{4}-\d{2}-\d{2}$/u.test(requested) ||
    headers.get("mcp-protocol-version") !== requested ||
    !method ||
    headers.get("mcp-method") !== method ||
    (method === "tools/call" && (!name || name !== params.name)) ||
    (method === "resources/read" && (!name || name !== params.uri)) ||
    !matchesParameters(headers, fields, params.arguments ?? {})
  )
    return rpcError(id, -32020, "Header mismatch");
  if (requested !== REVISION)
    return rpcError(id, -32022, "Unsupported protocol version", {
      requested,
      supported: [REVISION],
    });
  return undefined;
}

const Text = z.string().min(1).max(256);
const Launch = z.object({
  ownerId: Text,
  agentId: Text,
  conversationId: Text,
  grants: z.array(Text).max(128),
  requestable: z.array(Text).max(128),
  internet: z.boolean(),
  interactive: z.boolean(),
  ttlMs: z.int().min(1000).max(86_400_000).default(3_600_000),
});
export interface ModelPin {
  provider: string;
  model?: ModelDescriptor;
  type: ModelDescriptor["type"];
  requiredCapabilities?: string[];
}
export interface RuntimeOptions {
  runtimeVersion: string;
  store: RuntimeStore;
  models?: ReadonlyMap<string, ModelProvider>;
  memory?: MemoryBackend;
  synthesizer?: MemorySynthesizer;
  compaction?: JsonRecord;
  generations?: GenerationStore;
  connectors?: ConnectorSource;
  tools?: readonly RuntimeTool[];
  resources?: readonly RuntimeResource[];
}
/** Resumes share authority only within the same owner, agent and conversation. */
function sameConversation(
  left: Pick<RunIdentity, "ownerId" | "agentId" | "conversationId">,
  right: RunIdentity,
): boolean {
  return (
    left.ownerId === right.ownerId &&
    left.agentId === right.agentId &&
    left.conversationId === right.conversationId
  );
}
/** Hashes credentials and immutable approval definitions without storing bearer tokens. */
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
/** Serializes a protocol tool outcome without provider error details. */
function failure(): JsonRecord {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: "Operation unavailable, refused, or invalid. Check host configuration and grants.",
      },
    ],
  };
}
/** Builds an OpenAI-shaped error without echoing request data. */
function brokerError(status: number, type: string, param?: string): Response {
  return Response.json(
    { error: { type, message: type.replaceAll("_", " "), param } },
    { status },
  );
}
/** Canonicalizes already-validated JSON for value-based idempotency comparisons. */
function canonicalJson(value: import("./contracts").Json): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (
    value !== null &&
    Object.prototype.toString.call(value) === "[object Object]"
  ) {
    const object = JsonObject.parse(value);
    return `{${Object.keys(object)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${canonicalJson(object[key] ?? null)}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
/** Pins public schemas to alias names while preserving provider-specific validation. */
function bindSchemas(
  schemas: Record<string, JsonRecord>,
  alias: string,
): Record<string, JsonRecord> {
  return Object.fromEntries(
    Object.entries(schemas).map(([route, schema]) => [
      route,
      {
        ...schema,
        properties: {
          ...JsonObject.parse(schema.properties),
          model: { type: "string", enum: [alias] },
        },
      },
    ]),
  );
}
/** Assembles handlers without binding a socket, loading credentials or starting workers. */
export function createRuntime(options: RuntimeOptions) {
  if (!z.iso.date().safeParse(options.runtimeVersion).success)
    throw new Error("Runtime compatibility date is required");
  const validators = new Ajv({ strict: false, allErrors: false });
  addFormats(validators);
  const validationCache = new Map<string, ValidateFunction>();
  let activeMedia = 0;
  /** Keeps schema compilation bounded even when run snapshots are deserialized per call. */
  function validate(schema: JsonRecord): ValidateFunction {
    const key = JSON.stringify(schema);
    const cached = validationCache.get(key);
    if (cached) return cached;
    const check = validators.compile(schema);
    validators.removeSchema(schema);
    if (validationCache.size >= 128) validationCache.clear();
    validationCache.set(key, check);
    return check;
  }
  const extraTools = [...(options.tools ?? [])];
  const resources = (options.resources ?? []).map((resource) => ({
    ...resource,
    uri: resourceKey(resource.uri) ?? resource.uri,
    read: resource.read.bind(resource),
  }));
  if (
    !!options.compaction !==
    extraTools.some((tool) => tool.name === "compact_context")
  )
    throw new Error("Compaction tool and limits must be configured together");
  const ownedMemoryTools = options.memory
    ? memoryTools(options.memory, false, options.synthesizer)
    : [];
  const sharedMemoryTools = options.memory
    ? memoryTools(options.memory, true, options.synthesizer)
    : [];
  if (extraTools.length > 128 || resources.length > 128)
    throw new Error("Runtime component limit exceeded");
  const names = new Set<string>(
    options.memory ? ["memory_search", "memory_capture", "memory_list"] : [],
  );
  for (const tool of extraTools) {
    if (
      names.has(tool.name) ||
      (!tool.grant?.trim() &&
        !(tool.name === "compact_context" && tool.grant === null)) ||
      tool.name === "request_connector" ||
      tool.name.startsWith("mcp_3p_")
    )
      throw new Error("Duplicate or ungated runtime tool");
    names.add(tool.name);
  }
  const parameters = new Map<RuntimeTool, HeaderParameter[]>();
  for (const tool of [
    ...ownedMemoryTools,
    ...sharedMemoryTools,
    ...extraTools,
  ]) {
    parameters.set(tool, headerParameters(tool.inputSchema));
    validate(tool.inputSchema);
  }
  const uris = new Set(infoResources.keys());
  for (const resource of resources) {
    if (uris.has(resource.uri) || !resource.grant?.trim())
      throw new Error("Duplicate or ungated resource");
    uris.add(resource.uri);
  }
  const owned = [...ownedMemoryTools, ...extraTools];
  const shared = [...sharedMemoryTools, ...extraTools];
  /** Check local headers without consulting connectors before validation. */
  function localTools(run: StoredRun) {
    return run.grants.includes("memory:shared") ? shared : owned;
  }
  /** Current registration is derived from the same grants used by execution. */
  function tools(run: StoredRun): RuntimeTool[] {
    return [...localTools(run), ...connectorRequests(run)];
  }
  /** Discovery exposes the manifest keys without disclosing which accounts exist. */
  function connectorRequests(run: StoredRun, key?: string): RuntimeTool[] {
    const keys = (options.connectors?.bindings(run) ?? [])
      .map((entry) => entry.key)
      .filter((entry) =>
        run.requestable.includes(`connectorRequirement:${entry}`),
      );
    if (!keys.length || (key !== undefined && !keys.includes(key))) return [];
    return [
      {
        name: "request_connector",
        grant: key === undefined ? null : `connectorRequirement:${key}`,
        description:
          "Ask the owner to attach a declared remote MCP server for this run.",
        metadata:
          key === undefined
            ? {}
            : picMetadata({
                connector:
                  options.connectors
                    ?.bindings(run)
                    .find((entry) => entry.key === key)?.id ?? "",
                endpoint:
                  options.connectors
                    ?.bindings(run)
                    .find((entry) => entry.key === key)?.endpoint ?? "",
              }),
        inputSchema: {
          type: "object",
          properties: { key: { type: "string", enum: keys } },
          required: ["key"],
          additionalProperties: false,
        },
        async execute() {
          return {
            content: [
              {
                type: "text",
                text: "The owner connected the server. Its tools are available from the next tools/list.",
              },
            ],
          };
        },
      },
    ];
  }
  /** Lists remote tools only for attached connectors; credentials never enter discovery results. */
  async function externalTools(
    run: StoredRun,
    signal: AbortSignal,
  ): Promise<RuntimeTool[]> {
    return (
      options.connectors?.tools(
        { signal, requestId: randomUUID() },
        run,
        run.grants,
      ) ?? []
    );
  }
  /** A connector cannot opt arguments into headers on the agent-facing hop.
   * Keep the original schema for validation and the approval definition hash. */
  function advertisedConnector(tool: RuntimeTool) {
    const inputSchema = structuredClone(tool.inputSchema);
    visitHeaderAnnotations(inputSchema, (node) => {
      delete node["x-mcp-header"];
    });
    return { ...tool, inputSchema };
  }
  /** Shared memory includes owned access but no write authority over other agents. */
  function granted(run: StoredRun, grant: string | null): boolean {
    return (
      grant === null ||
      run.grants.includes(grant) ||
      (grant === "memory:owned" && run.grants.includes("memory:shared"))
    );
  }
  /** Registration never advertises absent providers. */
  function visible(run: StoredRun, grant: string | null): boolean {
    return (
      granted(run, grant) || (grant !== null && run.requestable.includes(grant))
    );
  }
  /** Reports host fetch only while it is registered for this run. */
  function networkInfo(run: StoredRun) {
    const fetch = tools(run).some(
      (tool) => tool.name === "web_fetch" && visible(run, tool.grant),
    );
    return { internet: run.internet, fetch: fetch ? "web_fetch" : undefined };
  }
  /** Keep the local owner pseudonym stable across conversations and provider restarts. */
  function userIdFor(run: StoredRun) {
    return options.store.transaction((state) => {
      state.userIdKey ??= randomBytes(32).toString("hex");
      const digest = createHmac("sha256", state.userIdKey)
        .update(JSON.stringify([run.ownerId, run.agentId]))
        .digest("hex");
      return picUserUuid(digest);
    });
  }
  /** Produces one snapshot of run information for the current request. */
  function info(run: StoredRun) {
    const models: Record<string, JsonRecord> = {};
    for (const [alias, pin] of Object.entries(run.aliases)) {
      const model: JsonRecord = {
        type: pin.type,
        available: !!pin.model,
        capabilities: pin.capabilities,
      };
      if (pin.model) model.id = pin.model;
      if (pin.contextWindow) model.contextWindow = pin.contextWindow;
      if (pin.languages) model.languages = pin.languages;
      if (pin.voices) model.voices = pin.voices;
      if (pin.requestSchemas) model.requestSchemas = pin.requestSchemas;
      models[alias] = model;
    }
    const config = {
      models,
      model: models.default,
      compaction: options.compaction,
      budgets: {},
      tools: {
        bash: { timeoutMs: 30_000, outputCapBytes: 1_048_576 },
        files: { enabled: true, outputCapBytes: 1_048_576 },
      },
    };
    return {
      version: 2,
      runtimeVersion: options.runtimeVersion,
      run: { runtimeSessionId: run.runId, agentId: run.agentId },
      config,
      grants: {
        connectors: (options.connectors?.bindings(run) ?? [])
          .filter(
            (entry) =>
              entry.client &&
              run.grants.includes(`connectorRequirement:${entry.key}`),
          )
          .map((entry) => ({
            id: entry.id,
            name: entry.label,
            approval: "gated",
          })),
        memory: {
          tier: granted(run, "memory:shared")
            ? "shared"
            : granted(run, "memory:owned")
              ? "owned"
              : "none",
        },
        web: {
          search: granted(run, "web:search"),
          fetch: granted(run, "web:fetch"),
        },
        userSummary: { read: granted(run, "userSummary:read") },
        pay: { spend: granted(run, "pay:spend") },
        schedule: { resume: granted(run, "schedule:resume") },
      },
      requestable: run.requestable,
      network: networkInfo(run),
    };
  }
  /** Finds only a live run; credentials identify the run, never its grants. */
  async function authenticate(
    request: Request,
  ): Promise<StoredRun | undefined> {
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ") || header.length > 512) return undefined;
    const hash = digest(header.slice(7));
    return options.store.transaction((state) =>
      structuredClone(
        state.runs.find(
          (run) => run.tokenHash === hash && run.expiresAt > Date.now(),
        ),
      ),
    );
  }
  /** Executes a gated request, redeeming the stored call at most once. */
  async function invoke(
    run: StoredRun,
    request: z.infer<typeof Rpc>,
    signal: AbortSignal,
  ): Promise<JsonRecord> {
    const method =
      request.method === "tools/call" ? "tools/call" : "resources/read";
    const name =
      method === "tools/call"
        ? request.params.name
        : resourceKey(request.params.uri);
    let connectorKey: string | undefined;
    if (name === "request_connector") {
      const args = request.params.requestState
        ? await options.store.transaction(
            (state) =>
              state.approvals.find(
                (entry) =>
                  entry.id === request.params.requestState &&
                  entry.runId === run.runId,
              )?.arguments,
          )
        : request.params.arguments;
      connectorKey = z.string().parse(args?.key);
    }
    const available =
      name === "request_connector"
        ? connectorRequests(run, connectorKey)
        : name?.startsWith("mcp_3p_")
          ? await externalTools(run, signal)
          : tools(run);
    const component =
      method === "tools/call"
        ? available.find((tool) => tool.name === name)
        : resources.find((resource) => resource.uri === name);
    if (!component || !visible(run, component.grant))
      throw new Error("Unknown runtime operation");
    const hash = digest(
      JSON.stringify(
        "inputSchema" in component
          ? {
              name: component.name,
              description: component.description,
              schema: component.inputSchema,
              metadata: component.metadata ?? {},
            }
          : { uri: name },
      ),
    );
    const input = request.params.arguments ?? {};
    if (
      !request.params.requestState &&
      "inputSchema" in component &&
      component.name !== "compact_context" &&
      !validate(component.inputSchema)(input)
    )
      throw new Error("Invalid tool arguments");
    if (
      connectorKey !== undefined &&
      !options.connectors
        ?.bindings(run)
        .some((entry) => entry.key === connectorKey && entry.client)
    )
      return failure();
    let preparation: { state: JsonRecord; facts: JsonRecord } | undefined;
    let fetchHost: string | undefined;
    if (
      !request.params.requestState &&
      "approval" in component &&
      component.approval === "fetch-host"
    ) {
      try {
        fetchHost = publicUrl(z.string().parse(input.url)).hostname;
      } catch {
        return failure();
      }
    }
    if (
      !request.params.requestState &&
      "prepare" in component &&
      component.prepare
    ) {
      if (!run.interactive) return failure();
      try {
        const prepared = await component.prepare(
          { signal, requestId: String(request.id) },
          run,
          input,
        );
        if ("outcome" in prepared) return JsonObject.parse(prepared.outcome);
        preparation = prepared;
      } catch {
        return failure();
      }
    }
    const execution = await options.store.transaction((state) => {
      const current = state.runs.find(
        (candidate) =>
          candidate.runId === run.runId && candidate.expiresAt > Date.now(),
      );
      if (!current || !visible(current, component.grant))
        return { kind: "refused" as const };
      if (request.params.requestState) {
        const approval = state.approvals.find(
          (candidate) =>
            candidate.id === request.params.requestState &&
            candidate.runId === run.runId &&
            candidate.method === method &&
            candidate.name === name &&
            candidate.definitionHash === hash &&
            candidate.expiresAt > Date.now(),
        );
        if (
          !approval ||
          approval.status === "denied" ||
          approval.status === "consumed"
        )
          return { kind: "refused" as const };
        if (approval.status === "pending")
          return { kind: "pending" as const, id: approval.id };
        if (approval.grantOnRedemption) {
          if (!current.requestable.includes(approval.grant))
            return { kind: "refused" as const };
          if (!current.grants.includes(approval.grant))
            current.grants.push(approval.grant);
          current.requestable = current.requestable.filter(
            (entry) => entry !== approval.grant,
          );
        } else if (!granted(current, approval.grant))
          return { kind: "refused" as const };
        approval.status = "consumed";
        return {
          kind: "execute" as const,
          prepared: approval.prepared,
          arguments: structuredClone(approval.arguments),
          run: structuredClone(current),
        };
      }
      if (
        (granted(current, component.grant) ||
          ("allowWhileRequestable" in component &&
            component.allowWhileRequestable)) &&
        !("approval" in component && component.approval === "always") &&
        !(
          "approval" in component &&
          component.approval === "fetch-host" &&
          !state.conversations.some(
            (entry) =>
              sameConversation(entry, current) &&
              (entry.fetchAll ||
                (fetchHost !== undefined &&
                  entry.fetchHosts.includes(fetchHost))),
          )
        )
      )
        return {
          kind: "execute" as const,
          arguments: input,
          run: structuredClone(current),
        };
      if (!current.interactive) return { kind: "refused" as const };
      state.approvals = state.approvals.filter(
        (approval) => approval.expiresAt > Date.now(),
      );
      if (
        state.approvals.filter(
          (approval) =>
            approval.runId === run.runId && approval.status === "pending",
        ).length >= 16
      )
        return { kind: "refused" as const };
      const id = randomUUID();
      if (!name || component.grant === null)
        return { kind: "refused" as const };
      state.approvals.push({
        id,
        runId: run.runId,
        method,
        name,
        arguments: structuredClone(input),
        definitionHash: hash,
        fetchHost,
        prepared: preparation?.state,
        facts: preparation?.facts,
        grant: component.grant,
        grantOnRedemption: name === "request_connector",
        status: "pending",
        expiresAt: Date.now() + 600_000,
      });
      return { kind: "pending" as const, id };
    });
    if (execution.kind === "refused") return failure();
    if (execution.kind === "pending")
      return {
        resultType: "input_required",
        requestState: execution.id,
        inputRequests: {},
      };
    const context: CallContext = {
      signal,
      requestId: String(request.id),
      approvedState: "prepared" in execution ? execution.prepared : undefined,
      async allowFetchHost(host) {
        return options.store.transaction((state) => {
          const current = state.runs.find(
            (entry) =>
              entry.runId === run.runId && entry.expiresAt > Date.now(),
          );
          return (
            !!current &&
            granted(current, "web:fetch") &&
            state.conversations.some(
              (entry) =>
                sameConversation(entry, current) &&
                (entry.fetchAll || entry.fetchHosts.includes(host)),
            )
          );
        });
      },
    };
    try {
      if ("execute" in component) {
        // Refresh memory tier after the transaction, so an old listing grants nothing.
        const target =
          name === "request_connector" || name?.startsWith("mcp_3p_")
            ? component
            : tools(execution.run).find((tool) => tool.name === name);
        if (!target) return failure();
        return JsonObject.parse(
          await target.execute(context, execution.run, execution.arguments),
        );
      }
      const value = await component.read(context, execution.run);
      return {
        contents: [
          {
            uri: request.params.uri ?? "",
            mimeType: "application/json",
            text: JSON.stringify(value),
          },
        ],
        ttlMs: 0,
        cacheScope: "private",
      };
    } catch {
      return failure();
    }
  }
  /** Validates the stateless MCP envelope and binds HTTP names to JSON-RPC names. */
  async function mcp(request: Request, run: StoredRun): Promise<Response> {
    let id: string | number | null = null;
    try {
      const parsed = Rpc.parse(
        JSON.parse(
          await boundedText(new Response(request.body), 2 * 1024 * 1024),
        ),
      );
      id = parsed.id;
      const tool =
        parsed.method === "tools/call"
          ? localTools(run).find(
              (entry) =>
                entry.name === parsed.params.name && visible(run, entry.grant),
            )
          : undefined;
      const error = headerError(
        request.headers,
        parsed,
        tool && parameters.get(tool),
      );
      if (error) return error;
      let result: JsonRecord;
      switch (parsed.method) {
        case "server/discover":
          result = {
            supportedVersions: [REVISION],
            capabilities: { tools: {}, resources: {} },
            _meta: {
              "io.modelcontextprotocol/serverInfo": {
                name: "@pic-protocol/core",
                version: "0.1.0",
              },
            },
          };
          break;
        case "tools/list":
          result = {
            tools: [
              ...tools(run),
              ...(await externalTools(run, request.signal)).map(
                advertisedConnector,
              ),
            ]
              .filter((tool) => visible(run, tool.grant))
              .map((tool) => {
                const entry: JsonRecord = {
                  name: tool.name,
                  description: granted(run, tool.grant)
                    ? tool.description
                    : `Owner approval is required before first use. ${tool.description}`,
                  inputSchema: tool.inputSchema,
                  _meta: {
                    ...tool.metadata,
                    ...picMetadata({
                      grant: granted(run, tool.grant)
                        ? "granted"
                        : "requestable",
                    }),
                  },
                };
                if (tool.outputSchema) entry.outputSchema = tool.outputSchema;
                return entry;
              }),
          };
          break;
        case "resources/list":
          result = {
            resources: [
              ...Array.from(infoResources, ([uri, name]) => ({
                uri,
                name,
                mimeType: "application/json",
              })),
              ...resources
                .filter((resource) => visible(run, resource.grant))
                .flatMap((resource) =>
                  resourceUris(resource.uri).map((uri) => ({
                    uri,
                    name: resource.name,
                    description: granted(run, resource.grant)
                      ? resource.description
                      : `Owner approval is required before first use. ${resource.description}`,
                    mimeType: "application/json",
                    _meta: picMetadata({
                      grant: granted(run, resource.grant)
                        ? "granted"
                        : "requestable",
                    }),
                  })),
                ),
            ],
          };
          break;
        case "resources/read":
          result =
            parsed.params.uri && infoResources.has(parsed.params.uri)
              ? {
                  contents: [
                    {
                      uri: parsed.params.uri,
                      mimeType: "application/json",
                      text: JSON.stringify(
                        await infoResource(parsed.params.uri, () => info(run), {
                          userId: () => userIdFor(run),
                          action: (key) => {
                            const action = requestAction(key);
                            if (!action || !("name" in action)) return action;
                            const target = tools(run).find(
                              (tool) => tool.name === action.name,
                            );
                            if (
                              !target ||
                              (target.grant !== key &&
                                target.name !== "request_connector")
                            )
                              return undefined;
                            return action;
                          },
                        }),
                      ),
                    },
                  ],
                  ttlMs: 0,
                  cacheScope: "private",
                }
              : await invoke(run, parsed, request.signal);
          break;
        case "tools/call":
          result = await invoke(run, parsed, request.signal);
          break;
        default:
          return rpcError(id, -32601, "Method not found");
      }
      return Response.json({ jsonrpc: "2.0", id, result });
    } catch {
      return rpcError(id, -32602, "Invalid or unavailable runtime request");
    }
  }
  /** Resolves aliases before forwarding; arbitrary model ids never widen access. */
  async function broker(
    request: Request,
    run: StoredRun,
    route: string,
  ): Promise<Response> {
    if (route === "models" && request.method === "GET")
      return Response.json({
        object: "list",
        data: Object.entries(run.aliases).map(([id, pin]) => ({
          id,
          object: "model",
          type: pin.type,
          owned_by: "session",
          pinned: pin.model ?? null,
          available: !!pin.model,
          capabilities: pin.capabilities,
        })),
      });
    const routeType =
      route === "chat/completions"
        ? "llm"
        : ["images/generations", "images/edits"].includes(route)
          ? "image"
          : route === "audio/speech"
            ? "speech"
            : route === "systemone"
              ? "systemone"
              : undefined;
    if (request.method !== "POST" || !routeType)
      return brokerError(404, "invalid_request_error");
    let body: JsonRecord;
    try {
      if (
        route === "images/edits" &&
        request.headers.get("content-type")?.startsWith("multipart/form-data")
      ) {
        const bytes = await boundedBytes(
          new Response(request.body),
          2 * 1024 * 1024,
        );
        const form = await new Response(Uint8Array.from(bytes), {
          headers: {
            "content-type": request.headers.get("content-type") ?? "",
          },
        }).formData();
        body = {};
        const images: JsonRecord[] = [];
        for (const [name, value] of form.entries()) {
          const file = z.instanceof(Blob).safeParse(value);
          if (file.success) {
            if (!["image", "image[]"].includes(name))
              throw new Error("Unexpected image file field");
            images.push({
              image_url: `data:${file.data.type};base64,${Buffer.from(await file.data.arrayBuffer()).toString("base64")}`,
            });
          } else {
            if (
              Object.hasOwn(body, name) ||
              ["images", "__proto__"].includes(name)
            )
              throw new Error("Duplicate multipart field");
            const text = z.string().parse(value);
            body[name] =
              name === "n" && /^[0-9]+$/u.test(text) ? Number(text) : text;
          }
        }
        body.images = images;
      } else
        body = JsonObject.parse(
          JSON.parse(
            await boundedText(new Response(request.body), 2 * 1024 * 1024),
          ),
        );
    } catch {
      return brokerError(400, "invalid_request_error");
    }
    const model = z.string().safeParse(body.model);
    if (!model.success)
      return brokerError(400, "invalid_request_error", "model");
    const typed = Object.values(run.aliases).filter(
      (pin) => pin.type === routeType,
    );
    const pin =
      (Object.hasOwn(run.aliases, model.data)
        ? run.aliases[model.data]
        : undefined) ??
      (routeType === "llm" && typed.length === 1
        ? typed[0]
        : !run.switched
          ? typed.find((candidate) => candidate.model === model.data)
          : undefined);
    if (!pin) return brokerError(400, "unknown_model_alias", "model");
    if (pin.type !== routeType)
      return brokerError(400, "model_type_mismatch", "model");
    if (!pin.model) return brokerError(404, "model_alias_unavailable", "model");
    const provider = options.models?.get(pin.provider);
    if (!provider) return brokerError(503, "provider_unavailable");
    const schema = pin.requestSchemas?.[route];
    if (routeType !== "llm" && !schema)
      return brokerError(400, "invalid_request_error");
    if (schema) {
      const check = validate(schema);
      if (
        !check({
          ...body,
          model:
            Object.entries(run.aliases).find(
              ([, value]) => value === pin,
            )?.[0] ?? model.data,
        })
      ) {
        const error = check.errors?.[0];
        const missing = z.string().safeParse(error?.params.missingProperty);
        const field =
          error?.instancePath.split("/")[1] ||
          (missing.success ? missing.data : undefined);
        return brokerError(400, "invalid_request_error", field);
      }
    }
    const original = structuredClone(body);
    if (routeType !== "llm" && schema) {
      const properties = JsonObject.parse(schema.properties);
      for (const [name, definition] of Object.entries(properties)) {
        const property = JsonObject.parse(definition);
        if (!Object.hasOwn(body, name) && property.default !== undefined)
          body[name] = property.default;
      }
    }
    if (route === "images/edits") {
      try {
        for (const item of z
          .array(z.object({ image_url: z.string() }))
          .parse(body.images))
          inlineImage(item.image_url);
      } catch {
        return brokerError(400, "invalid_request_error", "images");
      }
    }
    if (
      routeType === "image" &&
      body.background === "transparent" &&
      !["png", "webp"].includes(String(body.output_format ?? "png"))
    )
      return brokerError(400, "invalid_request_error", "background");
    if (routeType !== "llm" && activeMedia >= 4)
      return brokerError(429, "rate_limit_exceeded");
    if (routeType !== "llm") activeMedia++;
    try {
      const key =
        routeType === "image" ? request.headers.get("Idempotency-Key") : null;
      if (key !== null && !/^[\x21-\x7e]{1,255}$/u.test(key))
        return brokerError(400, "invalid_request_error", "Idempotency-Key");
      const requestDigest = digest(canonicalJson({ route, body: original }));
      if (key !== null) {
        if (!options.generations)
          return brokerError(503, "provider_unavailable");
        const claim = await options.generations.claim(
          run.runId,
          key,
          requestDigest,
        );
        if (claim.kind === "complete")
          return new Response(claim.body, {
            status: claim.status,
            headers: { "content-type": "application/json" },
          });
        if (claim.kind === "conflict")
          return brokerError(422, "idempotency_key_reused");
        if (claim.kind === "expired")
          return brokerError(410, "generation_expired");
        if (claim.kind === "pending") {
          const response = brokerError(409, "generation_in_progress");
          response.headers.set("Retry-After", "2");
          return response;
        }
      }
      let response: Response;
      try {
        response = await provider.request(
          {
            signal:
              key !== null ? AbortSignal.timeout(240_000) : request.signal,
            requestId: randomUUID(),
          },
          route,
          { ...body, model: pin.model },
        );
      } catch (error) {
        response =
          error instanceof Error && error.name === "TimeoutError"
            ? brokerError(504, "upstream_timeout")
            : brokerError(502, "upstream_error");
      }
      // The chat and SystemOne providers return the upstream's own answer;
      // its body and headers never reach the agent (ModelBroker.md, "Errors").
      if (!response.ok && (routeType === "llm" || routeType === "systemone"))
        response = await brokerReplyForUpstreamError(response);
      // An upstream that fails mid-stream sends its error as an event under a 200.
      if (routeType === "llm") response = withoutStreamErrorEvents(response);
      if (key !== null && options.generations) {
        let serialized: string;
        try {
          serialized = await boundedText(response, 32 * 1024 * 1024);
        } catch {
          response = brokerError(502, "upstream_error");
          serialized = await response.text();
        }
        await options.generations.finish(run.runId, key, requestDigest, {
          status: response.status,
          body: serialized,
        });
        return new Response(serialized, {
          status: response.status,
          headers: { "content-type": "application/json" },
        });
      }
      return response;
    } finally {
      if (routeType !== "llm") activeMedia--;
    }
  }
  return {
    /** Data plane only: no HTTP route can mint tokens or approve requests. */
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      // Direct embeddings have no browser allowlist. serveRuntime checks it at the socket.
      if (path === "/rt/mcp" && request.headers.has("origin"))
        return new Response(null, { status: 403 });
      const run = await authenticate(request);
      if (!run && path.startsWith("/tokens/"))
        return brokerError(401, "invalid_request_error");
      if (!run)
        return Response.json(
          {
            error: "invalid_token",
            error_description: "Invalid or expired runtime token",
          },
          {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer error="invalid_token", error_description="Invalid or expired runtime token"',
            },
          },
        );
      if (path === "/rt/mcp" && request.method === "POST")
        return mcp(request, run);
      if (path.startsWith("/tokens/"))
        return broker(request, run, path.slice(8));
      return new Response("Not found", { status: 404 });
    },
    control: {
      /** Called by trusted host code after owner authorization, never by the guest. */
      async launch(
        input: Omit<RunIdentity, "runId"> & {
          grants: string[];
          requestable?: string[];
          internet?: boolean;
          interactive?: boolean;
          ttlMs?: number;
          inheritGrants?: boolean;
          aliases?: { [alias: string]: ModelPin };
        },
      ) {
        const parsed = Launch.parse({
          ...input,
          requestable:
            input.interactive === false ? [] : (input.requestable ?? []),
          internet: input.internet ?? false,
          interactive: input.interactive ?? !!input.requestable?.length,
        });
        const aliases: StoredRun["aliases"] = {};
        for (const [name, pin] of Object.entries(input.aliases ?? {})) {
          if (pin.model && pin.type === "image" && !options.generations)
            throw new Error(
              "Model route requires an implementation and durable generation storage",
            );
          if (
            pin.model &&
            pin.type !== "llm" &&
            !pin.model.requestSchemas?.[
              pin.type === "image"
                ? "images/generations"
                : pin.type === "systemone"
                  ? "systemone"
                  : "audio/speech"
            ]
          )
            throw new Error("Media model requires request schemas");
          if (
            !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(name) ||
            !options.models?.has(pin.provider) ||
            (pin.model &&
              (pin.model.type !== pin.type ||
                pin.requiredCapabilities?.some(
                  (capability) => !pin.model?.capabilities.includes(capability),
                )))
          )
            throw new Error("Invalid model pin");
          aliases[name] = {
            provider: pin.provider,
            model: pin.model?.id,
            type: pin.type,
            capabilities: pin.model?.capabilities ?? [],
            requiredCapabilities: pin.requiredCapabilities ?? [],
            contextWindow: pin.model?.contextWindow,
            languages: pin.model?.languages,
            voices: pin.model?.voices,
            requestSchemas:
              (pin.model?.requestSchemas
                ? bindSchemas(pin.model.requestSchemas, name)
                : undefined) ??
              (pin.model?.type === "llm"
                ? {
                    "chat/completions": chatRequestSchema(
                      name,
                      pin.model.capabilities,
                    ),
                  }
                : undefined),
          };
        }
        if (Object.keys(aliases).length > 32)
          throw new Error("Model alias limit exceeded");
        const token = randomBytes(32).toString("base64url");
        const run: StoredRun = {
          ...parsed,
          runId: randomUUID(),
          tokenHash: digest(token),
          expiresAt: Date.now() + parsed.ttlMs,
          aliases,
          switched: false,
        };
        const offered = new Set([
          ...tools(run)
            .map((tool) => tool.grant)
            .filter((grant) => grant !== null),
          ...resources.map((resource) => resource.grant),
        ]);
        if (options.memory) offered.add("memory:shared");
        for (const binding of options.connectors?.bindings(run) ?? [])
          offered.add(`connectorRequirement:${binding.key}`);
        if (
          [...run.grants, ...run.requestable].some(
            (grant) => !offered.has(grant),
          )
        )
          throw new Error("Requested capability has no configured component");
        await options.store.transaction((state) => {
          state.runs = state.runs.filter(
            (entry) => entry.expiresAt > Date.now(),
          );
          const saved = state.conversations.find((entry) =>
            sameConversation(entry, run),
          );
          if (input.inheritGrants !== false && saved) {
            run.grants = [
              ...new Set([
                ...run.grants,
                ...saved.grants.filter(
                  (grant) =>
                    offered.has(grant) &&
                    !grant.startsWith("connectorRequirement:"),
                ),
              ]),
            ];
            run.requestable = run.requestable.filter(
              (grant) => !run.grants.includes(grant),
            );
          }
          if (saved) saved.grants = [...run.grants];
          else
            state.conversations.push({
              ownerId: run.ownerId,
              agentId: run.agentId,
              conversationId: run.conversationId,
              grants: [...run.grants],
              fetchHosts: [],
              fetchAll: false,
            });
          state.operations = state.operations.filter((entry) =>
            state.runs.some((live) => live.runId === entry.runId),
          );
          state.runs.push(run);
        });
        return {
          runId: run.runId,
          token,
          expiresAt: run.expiresAt,
          grants: [...run.grants],
        };
      },
      /** Switches one LLM alias after host authorization, preserving its manifest requirements. */
      async switchModel(
        ownerId: string,
        runId: string,
        alias: string,
        provider: string,
        model: ModelDescriptor,
      ) {
        if (model.type !== "llm" || !options.models?.has(provider))
          throw new Error("Invalid model switch");
        await options.store.transaction((state) => {
          const run = state.runs.find(
            (entry) =>
              entry.ownerId === ownerId &&
              entry.runId === runId &&
              entry.expiresAt > Date.now(),
          );
          const pin =
            run && Object.hasOwn(run.aliases, alias)
              ? run.aliases[alias]
              : undefined;
          if (
            !run ||
            !pin ||
            pin.type !== "llm" ||
            pin.requiredCapabilities.some(
              (capability) => !model.capabilities.includes(capability),
            )
          )
            throw new Error("Model does not satisfy alias requirements");
          run.aliases[alias] = {
            provider,
            model: model.id,
            type: "llm",
            capabilities: model.capabilities,
            requiredCapabilities: pin.requiredCapabilities,
            contextWindow: model.contextWindow,
            requestSchemas: model.requestSchemas
              ? bindSchemas(model.requestSchemas, alias)
              : {
                  "chat/completions": chatRequestSchema(
                    alias,
                    model.capabilities,
                  ),
                },
          };
          run.switched = true;
        });
      },
      /** Extends only an existing, live credential; revoked runs cannot be revived. */
      async touch(ownerId: string, runId: string) {
        await options.store.transaction((state) => {
          const run = state.runs.find(
            (entry) =>
              entry.ownerId === ownerId &&
              entry.runId === runId &&
              entry.expiresAt > Date.now(),
          );
          if (!run) throw new Error("Run unavailable");
          run.expiresAt = Math.max(run.expiresAt, Date.now() + 3_600_000);
        });
      },
      /** Revokes the entire run immediately; its token can no longer reach either API. */
      async revoke(ownerId: string, runId: string) {
        await options.store.transaction((state) => {
          state.runs = state.runs.filter(
            (run) => run.ownerId !== ownerId || run.runId !== runId,
          );
          state.operations = state.operations.filter((entry) =>
            state.runs.some((live) => live.runId === entry.runId),
          );
          state.approvals = state.approvals.filter((approval) =>
            state.runs.some((run) => run.runId === approval.runId),
          );
        });
      },
      /** Changes held grants while preserving credential identity and registration freshness. */
      async revokeGrant(ownerId: string, runId: string, grant: string) {
        await options.store.transaction((state) => {
          const run = state.runs.find(
            (entry) => entry.ownerId === ownerId && entry.runId === runId,
          );
          if (!run) throw new Error("Run not found");
          const saved = state.conversations.find((entry) =>
            sameConversation(entry, run),
          );
          if (saved)
            saved.grants = saved.grants.filter((entry) => entry !== grant);
          for (const related of state.runs.filter((entry) =>
            sameConversation(entry, run),
          )) {
            related.grants = related.grants.filter((entry) => entry !== grant);
            related.requestable = related.requestable.filter(
              (entry) => entry !== grant,
            );
          }
        });
      },
      /** Changes an owner-approved conversation host rule; removing it takes effect on the next hop. */
      async setFetchRule(
        ownerId: string,
        runId: string,
        host: string,
        allowed: boolean,
      ) {
        const hostname =
          host === "*" ? "*" : publicUrl(`https://${host}`).hostname;
        if (host !== "*" && hostname !== host)
          throw new Error("Use a canonical hostname");
        await options.store.transaction((state) => {
          const run = state.runs.find(
            (entry) =>
              entry.ownerId === ownerId &&
              entry.runId === runId &&
              entry.expiresAt > Date.now(),
          );
          if (!run) throw new Error("Run unavailable");
          const conversation = state.conversations.find((entry) =>
            sameConversation(entry, run),
          );
          if (!conversation) throw new Error("Conversation unavailable");
          if (hostname === "*") conversation.fetchAll = allowed;
          else if (allowed && !conversation.fetchHosts.includes(hostname))
            conversation.fetchHosts.push(hostname);
          else if (!allowed)
            conversation.fetchHosts = conversation.fetchHosts.filter(
              (entry) => entry !== hostname,
            );
        });
      },
      /** Lists only pending decisions belonging to the authenticated owner. */
      async approvals(ownerId: string): Promise<StoredApproval[]> {
        return options.store.transaction((state) =>
          structuredClone(
            state.approvals.filter(
              (approval) =>
                approval.status === "pending" &&
                approval.expiresAt > Date.now() &&
                state.runs.some(
                  (run) =>
                    run.runId === approval.runId &&
                    run.ownerId === ownerId &&
                    run.expiresAt > Date.now(),
                ),
            ),
          ),
        );
      },
      /** Resolves one request once; capability grants survive resumes of this conversation. */
      async resolve(
        ownerId: string,
        approvalId: string,
        approved: boolean,
        decision?: { fetchScope?: "host" | "all" },
      ) {
        await options.store.transaction((state) => {
          const approval = state.approvals.find(
            (entry) =>
              entry.id === approvalId &&
              entry.status === "pending" &&
              entry.expiresAt > Date.now(),
          );
          const run = state.runs.find(
            (entry) =>
              entry.runId === approval?.runId &&
              entry.ownerId === ownerId &&
              entry.expiresAt > Date.now(),
          );
          if (
            !approval ||
            !run ||
            (!run.requestable.includes(approval.grant) &&
              !granted(run, approval.grant))
          )
            throw new Error("Approval unavailable");
          approval.status = approved ? "approved" : "denied";
          if (approval.grantOnRedemption) return;
          if (approved && !run.grants.includes(approval.grant))
            run.grants.push(approval.grant);
          run.requestable = run.requestable.filter(
            (grant) => grant !== approval.grant,
          );
          if (approved && !approval.grant.startsWith("connectorRequirement:")) {
            let saved = state.conversations.find((entry) =>
              sameConversation(entry, run),
            );
            if (!saved) {
              saved = {
                ownerId: run.ownerId,
                agentId: run.agentId,
                conversationId: run.conversationId,
                grants: [...run.grants],
                fetchHosts: [],
                fetchAll: false,
              };
              state.conversations.push(saved);
            }
            if (approval.fetchHost) {
              if (decision?.fetchScope === "all") saved.fetchAll = true;
              else if (!saved.fetchHosts.includes(approval.fetchHost))
                saved.fetchHosts.push(approval.fetchHost);
            }
            if (!saved.grants.includes(approval.grant))
              saved.grants.push(approval.grant);
          }
        });
      },
    },
  };
}
