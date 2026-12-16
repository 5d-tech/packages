// Durable run and approval state with one transaction boundary, independent of memory providers.
import { join } from "node:path";
import { isPromise } from "node:util/types";
import { z } from "zod";
import { readPrivate, withFileLock, writePrivate } from "./storage";

const Alias = z.object({
  provider: z.string(),
  model: z.string().optional(),
  type: z.enum(["llm", "image", "speech", "systemone"]),
  capabilities: z.array(z.string()),
  requiredCapabilities: z.array(z.string()).default([]),
  languages: z.array(z.string()).optional(),
  voices: z
    .array(
      z.object({
        id: z.string(),
        name: z.string().optional(),
        languages: z.array(z.string()).optional(),
      }),
    )
    .max(256)
    .optional(),
  contextWindow: z.number().optional(),
  requestSchemas: z
    .record(z.string(), z.record(z.string(), z.json()))
    .optional(),
});
const Run = z.object({
  runId: z.string(),
  ownerId: z.string(),
  agentId: z.string(),
  conversationId: z.string(),
  tokenHash: z.string(),
  expiresAt: z.number(),
  grants: z.array(z.string()),
  requestable: z.array(z.string()),
  internet: z.boolean(),
  interactive: z.boolean().default(false),
  aliases: z.record(z.string(), Alias),
  switched: z.boolean(),
});
const Approval = z.object({
  id: z.string(),
  runId: z.string(),
  method: z.enum(["tools/call", "resources/read"]),
  name: z.string(),
  arguments: z.record(z.string(), z.json()),
  definitionHash: z.string(),
  prepared: z.record(z.string(), z.json()).optional(),
  facts: z.record(z.string(), z.json()).optional(),
  fetchHost: z.string().optional(),
  grantOnRedemption: z.boolean().optional(),
  grant: z.string(),
  status: z.enum(["pending", "approved", "denied", "consumed"]),
  expiresAt: z.number(),
});
const Conversation = z.object({
  ownerId: z.string(),
  agentId: z.string(),
  conversationId: z.string(),
  grants: z.array(z.string()).max(128),
  fetchHosts: z.array(z.string()).max(256).default([]),
  fetchAll: z.boolean().default(false),
});
const State = z.object({
  // Private to this provider. Old stores acquire a key on the first v3 read.
  userIdKey: z.string().optional(),
  version: z.literal(1),
  runs: z.array(Run).max(1024),
  approvals: z.array(Approval).max(4096),
  conversations: z.array(Conversation).max(4096).default([]),
  operations: z
    .array(
      z.object({
        runId: z.string(),
        id: z.string(),
        digest: z.string(),
        startedAt: z.number(),
        result: z.record(z.string(), z.json()).optional(),
      }),
    )
    .max(64)
    .default([]),
});
export type RuntimeState = z.infer<typeof State>;
export type StoredRun = z.infer<typeof Run>;
export type StoredApproval = z.infer<typeof Approval>;
/** Only synchronous callbacks can finish mutating a snapshot before it is committed. */
function applyTransaction<T>(
  state: RuntimeState,
  operation: (state: RuntimeState) => T,
): T {
  const result = operation(state);
  if (isPromise(result)) {
    // The callback has already started. Discard this snapshot and observe any later rejection.
    void result.catch(() => {});
    throw new Error("Runtime transactions require a synchronous callback");
  }
  return result;
}

/** Transactions serialize state changes and invoke a synchronous callback exactly once. */
export interface RuntimeStore {
  transaction<T>(operation: (state: RuntimeState) => T): Promise<T>;
}
/** File store for one host, with bounded snapshots and explicit crashed-writer recovery. */
export function fileRuntimeStore(directory: string): RuntimeStore {
  return {
    async transaction(operation) {
      return withFileLock(directory, async () => {
        const path = join(directory, "state.json");
        const text = await readPrivate(path, 8 * 1024 * 1024);
        const state =
          text === undefined
            ? State.parse({ version: 1, runs: [], approvals: [] })
            : State.parse(JSON.parse(text));
        const result = applyTransaction(state, operation);
        const serialized = JSON.stringify(State.parse(state));
        if (Buffer.byteLength(serialized) > 8 * 1024 * 1024)
          throw new Error("Runtime state byte limit reached");
        if (serialized !== text) await writePrivate(path, serialized);
        return result;
      });
    },
  };
}
/** Ephemeral store for embedding and tests; failed transactions never publish mutations. */
export function ephemeralRuntimeStore(): RuntimeStore {
  let state: RuntimeState = State.parse({
    version: 1,
    runs: [],
    approvals: [],
  });
  return {
    async transaction(operation) {
      const next = structuredClone(state);
      const result = applyTransaction(next, operation);
      state = State.parse(next);
      return result;
    },
  };
}
