// Holds the SDK server's file routes and file commands to the shared vectors
// in portal/specs/file-session-vectors.json:
// uploads and their names, addFile against pending uploads, the quota, reads
// with a query or a Range, the list route, removals, and a forged fileAdded
// in a hydrated log. Each case runs against a fresh agent through its fetch
// handler (testing.ts), once with each store of the SDK.
import { test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vectors from "../../../../vendor/protocols/portal/specs/file-session-vectors.json";
import { MemoryFileStore, type SessionFileStore } from "./file-store.ts";
import { DiskFileStore } from "./node.ts";
import { createAgentServer } from "./server.ts";
import { runFileSessionCase } from "./testing.ts";

/** Makes a fresh store for one case, with its cleanup. */
type StoreFactory = () => Promise<{
  store: SessionFileStore;
  done: () => Promise<void>;
}>;

/** The stores each case runs with. */
const STORES = {
  memory: async () => ({
    store: new MemoryFileStore(),
    done: async () => undefined,
  }),
  disk: async () => {
    const root = await mkdtemp(join(tmpdir(), "portal-files-"));
    return {
      store: new DiskFileStore(root),
      done: () => rm(root, { recursive: true, force: true }),
    };
  },
} satisfies Record<string, StoreFactory>;

for (const [kind, makeStore] of Object.entries(STORES))
  for (const vector of vectors.cases) {
    test(`file session vector (${kind} store): ${vector.name}`, async () => {
      const { store, done } = await makeStore();
      const agent = createAgentServer({
        name: "files",
        hydration: "events",
        runTurn: async () => undefined,
        files: { store, ...vectors.files },
      });
      try {
        await runFileSessionCase(agent, vector);
      } finally {
        await done();
      }
    });
  }
