// The host opens one session per launch. Only the endpoint and its run credential cross into guest transport.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { boundedText } from "./http";
import {
  authorized,
  endpoint,
  forward,
  knownRoute,
  type PicEndpoint,
  readModelInfo,
} from "./hybrid";
import type { createRuntime } from "./runtime";
import type { StoredApproval } from "./state";

export interface PicModel {
  alias: string;
  type: string;
  model?: string;
  unavailableReason?: string;
}

export interface PicSession {
  endpoint: PicEndpoint;
  token: string;
  models: PicModel[];
  grants: string[];
  connectors?: { id: string; name: string }[];
  expiresAt?: Date;
  approvals?: {
    pending(): Promise<StoredApproval[]>;
    resolve(
      id: string,
      approved: boolean,
      options: { fetchScope: "host" | "all" },
    ): Promise<void>;
  };
  /** Stop renewal, revoke the run and release any resources owned by this session. */
  dispose(): Promise<void>;
}

export interface PicLaunch<
  Manifest extends object = { name: string; version: string },
> {
  agentId: string;
  conversationId: string;
  runtimeVersion: string;
  manifest: Readonly<Manifest>;
  internet: boolean;
  interactive: boolean;
  grants?: string;
  mcp?: string;
  model?: string;
  modelAliases: Record<string, string>;
  /** The host owns the signed-in session and releases it even if module initialization fails. */
  openProfile(
    name: string,
    options?: { exceptModels?: string[] },
  ): Promise<PicSession>;
}

export type PicLauncher<
  Manifest extends object = { name: string; version: string },
> = (input: PicLaunch<Manifest>) => Promise<PicSession>;

type Runtime = ReturnType<typeof createRuntime>;

/** Launch a runtime with automatic renewal and approval controls scoped to this run. */
export async function launchPic(
  runtime: Runtime,
  input: Parameters<Runtime["control"]["launch"]>[0],
): Promise<PicSession> {
  const { ownerId } = input;
  const run = await runtime.control.launch(input);
  const timer = setInterval(
    () => {
      void runtime.control.touch(ownerId, run.runId).catch(() => {});
    },
    Math.min(600_000, Math.floor((input.ttlMs ?? 3_600_000) / 2)),
  );
  timer.unref();
  let closed = false;
  const pending = async () =>
    (await runtime.control.approvals(ownerId)).filter(
      (a) => a.runId === run.runId,
    );
  return {
    endpoint: runtime,
    token: run.token,
    models: Object.entries(input.aliases ?? {}).map(([alias, pin]) => ({
      alias,
      type: pin.type,
      model: pin.model?.id,
    })),
    grants: run.grants,
    expiresAt: new Date(run.expiresAt),
    approvals: {
      pending,
      async resolve(id, approved, options) {
        if (!(await pending()).some((a) => a.id === id))
          throw new Error("Approval unavailable");
        await runtime.control.resolve(ownerId, id, approved, options);
      },
    },
    async dispose() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      await runtime.control.revoke(ownerId, run.runId);
    },
  };
}

const Catalog = z.object({
  data: z.array(
    z.object({
      owned_by: z.string(),
      id: z.string().min(1),
      type: z.string().min(1),
      pinned: z.string().nullish(),
      available: z.boolean().optional(),
    }),
  ),
});

const Access = z.object({
  memory: z.object({ tier: z.string() }).optional(),
  web: z.object({ search: z.boolean(), fetch: z.boolean() }).optional(),
  userSummary: z.object({ read: z.boolean() }).optional(),
  pay: z.object({ spend: z.boolean() }).optional(),
  connectors: z
    .array(z.object({ id: z.string(), name: z.string() }))
    .default([]),
});

/** Verify the MCP side of a pre-authorized HTTP session and report its existing grants. */
async function discoverAccess(
  upstream: Parameters<typeof forward>[0],
  token: string,
) {
  const info = await readModelInfo(
    token,
    AbortSignal.timeout(30_000),
    (query) => forward(upstream, query, "/rt/mcp"),
  );
  const entry = info.result.contents.find((item) => item.uri === "rt://info");
  if (!entry) throw new Error("Missing PIC session information");
  const { grants } = z.object({ grants: Access }).parse(JSON.parse(entry.text));
  return {
    connectors: grants.connectors,
    grants: [
      ...(grants.memory?.tier === "shared" || grants.memory?.tier === "owned"
        ? [`memory:${grants.memory.tier}`]
        : []),
      ...(grants.web?.search ? ["web:search"] : []),
      ...(grants.web?.fetch ? ["web:fetch"] : []),
      ...(grants.userSummary?.read ? ["userSummary:read"] : []),
      ...(grants.pay?.spend ? ["pay:spend"] : []),
    ],
  };
}

/** Attach to an existing PIC session. Its owner remains responsible for upstream renewal and release. */
export async function connectPic(options: {
  modelsUrl: string;
  runtimeUrl: string;
  token: string;
  models?: PicModel[];
}): Promise<PicSession> {
  if (!options.token.trim()) throw new Error("Missing upstream PIC credential");
  endpoint(options.modelsUrl, "/models");
  endpoint(options.runtimeUrl, "/mcp");
  const token = randomBytes(32).toString("hex");
  const upstream = {
    modelsUrl: options.modelsUrl,
    runtimeUrl: options.runtimeUrl,
    get token() {
      return options.token;
    },
  };
  let models = options.models;
  let access: Pick<PicSession, "grants" | "connectors"> = { grants: [] };
  if (!models) {
    const response = await forward(
      upstream,
      new Request("http://runtime.invalid/tokens/models"),
      "/tokens/models",
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`PIC model discovery failed (HTTP ${response.status})`);
    }
    const catalog = Catalog.parse(
      JSON.parse(await boundedText(response, 2 * 1024 * 1024)),
    );
    access = await discoverAccess(upstream, token);
    models = catalog.data
      .filter((entry) => entry.owned_by === "session")
      .map((entry) => ({
        alias: entry.id,
        type: entry.type,
        model:
          entry.available === false ? undefined : (entry.pinned ?? undefined),
      }));
  }
  let closed = false;
  return {
    token,
    models,
    ...access,
    endpoint: {
      async fetch(request) {
        if (closed || !authorized(request, token))
          return new Response(null, { status: 401 });
        const path = new URL(request.url).pathname;
        if (!knownRoute(request, path))
          return new Response(null, { status: 404 });
        try {
          return await forward(upstream, request, path);
        } catch {
          return Response.json(
            { error: "PIC provider unavailable" },
            { status: 502 },
          );
        }
      },
    },
    async dispose() {
      closed = true;
    },
  };
}
