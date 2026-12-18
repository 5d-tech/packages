// FilesRootStore (src/files-store.ts) against the shared file vectors
// (portal/specs/file-session-vectors.json), through the SDK's server.
//
// The store holds one session's files folder, so it serves one session
// (axe/specs/agent-process.md, "The agent folders"): the two cases that use one
// agent for two sessions, and expect bytes not to cross between them, do
// not apply to it and are skipped. A short wait stands in for the host's
// fetch of an upload that never comes.

import { test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentServer } from "@portal-protocol/core/v1";
import { runFileSessionCase } from "@portal-protocol/core/v1/testing";
import vectors from "../../../vendor/protocols/portal/specs/file-session-vectors.json";
import { FilesRootStore } from "../src/index.ts";

/** The cases that need two sessions in one store. */
const TWO_SESSIONS = new Set([
  "addFile with an upload of another session",
  "a forged fileAdded in a hydrated log reads nothing",
]);

for (const vector of vectors.cases)
  test.skipIf(TWO_SESSIONS.has(vector.name))(
    `file session vector (files folder): ${vector.name}`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "files-root-"));
      const agent = createAgentServer({
        name: "files",
        hydration: "events",
        runTurn: async () => undefined,
        files: {
          store: new FilesRootStore(root, { waitMs: 50 }),
          ...vectors.files,
        },
      });
      try {
        await runFileSessionCase(agent, vector);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
