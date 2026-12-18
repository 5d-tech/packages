// Shared resource registry and wire projection for hosted and local PIC providers.
import schema from "./pic-info-v3.schema.json" with { type: "json" };

const pinned = "pic://info/v3";
const directory = {
  latest: pinned,
  versions: {
    v2: { uri: "rt://info", released: null, deprecated: null, sunset: null },
    v3: { uri: pinned, released: null, deprecated: null, sunset: null },
  },
};

export const infoResources: ReadonlyMap<string, string> = new Map([
  ["rt://info", "Legacy run information (v2)"],
  ["pic://info", "Latest PIC session information"],
  [pinned, "PIC session information (v3)"],
  ["pic://info/schema", "Latest PIC information schema"],
  [schema.$id, "PIC information schema (v3)"],
  [
    "pic://info?include=schema",
    "Latest PIC session information with its schema",
  ],
  ["pic://info/versions", "PIC information versions and lifecycle dates"],
]);

/** The subset of a provider's resolved v2 facts needed for the new view. */
interface Snapshot {
  runtimeVersion: string;
  run: { runtimeSessionId: string; agentId?: string; timeZone?: string };
  config: {
    models?: Record<string, { type?: string; available?: boolean }>;
    model?: { reasoning?: object };
    budgets: { pay?: object };
    compaction?: object;
    files?: {
      state: object;
      quotas: { artifactBytes: number; artifactFileBytes: number };
    };
  };
  grants: object;
  network?: { internet: boolean };
  requestable: readonly string[];
}

/** Tool discovery supplies the remaining arguments, not this descriptor. */
function tool(
  name: string,
  description: string,
  fixed?: { across_agents: true } | { key: string },
) {
  return { method: "tools/call", name, description, arguments: fixed };
}

/** Only operations the host can actually register belong in this map. */
export function requestAction(key: string) {
  switch (key) {
    case "memory:shared":
      return tool(
        "memory_search",
        "Search the person's memories across agents.",
        { across_agents: true },
      );
    case "web:search":
      return tool("web_search", "Search the web.");
    case "web:fetch":
      return tool("web_fetch", "Retrieve a public URL through the host.");
    case "pay:spend":
      return tool("pay", "Ask to spend on a paid service.");
    case "schedule:resume":
      return tool("schedule_resume", "Schedule a future resume.");
    case "userSummary:read":
      return {
        method: "resources/read",
        uri: "pic://user-summary",
        description: "Read the person's private profile as background data.",
      };
    default: {
      const prefix = "connectorRequirement:";
      if (key.startsWith(prefix) && key.length > prefix.length)
        return tool(
          "request_connector",
          "Ask to attach this optional connector.",
          { key: key.slice(prefix.length) },
        );
      return undefined;
    }
  }
}

/** Format a provider-keyed SHA-256 digest as an opaque RFC 9562 UUIDv8. */
export function picUserUuid(digest: string): string {
  if (!/^[0-9a-f]{64}$/u.test(digest))
    throw new Error("Expected a SHA-256 digest");
  const variant = (
    (Number.parseInt(digest.slice(16, 17), 16) & 3) |
    8
  ).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

/** Optional provider policies, evaluated only for a v3 data read. */
interface InfoOptions {
  userId?: () => string | undefined | Promise<string | undefined>;
  action?: typeof requestAction;
}

/** Resolve each dynamic read once. Static metadata must not touch session data. */
export async function infoResource(
  uri: string,
  read: () => Snapshot | Promise<Snapshot>,
  { userId, action = requestAction }: InfoOptions = {},
) {
  if (!infoResources.has(uri)) throw new Error("Unknown PIC info resource");
  if (uri === "pic://info/versions") return directory;
  if (uri.endsWith("/schema")) return schema;
  const snapshot = await read();
  if (uri === "rt://info") return snapshot;
  const { run, config, network } = snapshot;
  const models = { ...config.models };
  if (config.model) {
    models.default = {
      type: "llm",
      available: true,
      ...config.model,
      ...models.default,
    };
  }
  const requestable = Object.fromEntries(
    snapshot.requestable.flatMap((key) => {
      const descriptor = action(key);
      return descriptor ? [[key, descriptor]] : [];
    }),
  );
  const storage = config.files;
  const {
    artifactBytes: _total,
    artifactFileBytes: _file,
    ...quotas
  } = storage?.quotas ?? {};
  return {
    schemaVersion: 3,
    runtimeVersion: snapshot.runtimeVersion,
    session: {
      id: run.runtimeSessionId,
      userId: await userId?.(),
      agentId: run.agentId,
      userTimeZone: run.timeZone,
    },
    models,
    capabilities: { pay: config.budgets.pay, compaction: config.compaction },
    storage: storage
      ? { enabled: true, schemaVersion: 3, state: storage.state, quotas }
      : { enabled: false },
    grants: snapshot.grants,
    requestable,
    network: network && { internet: network.internet },
    schema: uri === "pic://info?include=schema" ? schema : undefined,
  };
}
