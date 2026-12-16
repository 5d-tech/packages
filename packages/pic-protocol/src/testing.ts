// Reusable backend contract checks for external implementations; no test runner dependency.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { MemoryBackend } from "./contracts";

/** Exercises isolation, idempotency, capture visibility and stable pagination on a fresh backend. */
export async function assertMemoryContract(
  backend: MemoryBackend,
): Promise<void> {
  const ownerId = randomUUID();
  const context = {
    signal: AbortSignal.timeout(10_000),
    requestId: randomUUID(),
  };
  const scope = { ownerId, agentId: "a", visibility: "owned" as const };
  const first = {
    id: "a",
    content: "violet house",
    occurredAt: "2026-01-01T00:00:00.000Z",
  };
  const record = await backend.capture(context, scope, first);
  assert.equal(record.sourceAgentId, "a");
  assert.deepEqual(await backend.capture(context, scope, first), record);
  await assert.rejects(
    backend.capture(context, scope, { ...first, content: "conflicting" }),
  );
  await backend.capture(
    context,
    { ownerId, agentId: "b" },
    { ...first, id: "b" },
  );
  await backend.capture(context, scope, { ...first, id: "c" });
  assert.equal(
    (await backend.search(context, scope, { query: "violet", limit: 10 }))
      .memories.length,
    2,
  );
  assert.equal(
    (
      await backend.search(
        context,
        { ...scope, ownerId: randomUUID() },
        { query: "violet", limit: 10 },
      )
    ).memories.length,
    0,
  );
  const page = await backend.list(
    context,
    { ownerId, visibility: "shared" },
    { order: "oldest_first", limit: 1 },
  );
  assert.equal(page.memories[0]?.id, "a");
  assert.ok(page.nextCursor);
  const next = await backend.list(context, scope, {
    order: "oldest_first",
    limit: 1,
    cursor: page.nextCursor,
  });
  assert.deepEqual(
    next.memories.map((entry) => entry.id),
    ["c"],
  );
  assert.equal(next.nextCursor, undefined);
  await assert.rejects(
    backend.list(context, scope, {
      order: "newest_first",
      limit: 1,
      cursor: page.nextCursor,
    }),
  );
  const filtered = await backend.list(context, scope, {
    order: "oldest_first",
    limit: 10,
    since: "2026-01-01T00:00:00Z",
    until: "2026-01-02T00:00:00Z",
  });
  assert.equal(filtered.memories.length, 2);
  const abort = AbortSignal.abort();
  await assert.rejects(
    backend.capture({ ...context, signal: abort }, scope, {
      ...first,
      id: "cancelled",
    }),
  );
}
