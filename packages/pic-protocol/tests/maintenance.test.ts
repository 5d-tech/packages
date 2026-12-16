// Compaction journals and safe-boundary validation are tested without real inference.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonRecord } from "../src/contracts";
import { compactionService, maintenanceModel } from "../src/maintenance";
import { fileRuntimeStore } from "../src/state";

const scope = {
  ownerId: "person",
  agentId: "agent",
  conversationId: "chat",
  runId: "run",
};
const request: JsonRecord = {
  version: 1,
  operationId: "operation",
  source: {
    kind: "transcript",
    entries: [
      { entryId: "u", role: "user", content: [{ type: "text", text: "Task" }] },
      {
        entryId: "a",
        role: "assistant",
        content: [{ type: "text", text: "Decision" }],
      },
    ],
  },
};

test("compaction survives restart without repeated inference and refuses conflicting operations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "compaction-"));
  let calls = 0;
  const model = maintenanceModel(
    {
      async catalog() {
        return [];
      },
      async request(_context, _route, body) {
        calls++;
        expect(body.model).toBe("configured-model");
        return Response.json({
          choices: [
            {
              message: { content: "Remember the decision" },
              finish_reason: "stop",
            },
          ],
        });
      },
    },
    "configured-model",
  );
  try {
    const context = { signal: AbortSignal.timeout(5000), requestId: "test" };
    const first = await compactionService(
      fileRuntimeStore(directory),
      model,
      "revision",
    ).tool.execute(context, scope, request);
    expect(first.structuredContent?.coveredThroughEntryId).toBe("a");
    expect(first.structuredContent?.sourceDigest).toMatch(
      /^sha256:[a-f0-9]{64}$/u,
    );
    const restarted = compactionService(
      fileRuntimeStore(directory),
      model,
      "revision",
    );
    expect(await restarted.tool.execute(context, scope, request)).toEqual(
      first,
    );
    expect(calls).toBe(1);
    expect(
      (
        await restarted.tool.execute(context, scope, {
          ...request,
          maxSummaryBytes: 1024,
        })
      ).structuredContent?.code,
    ).toBe("operation_conflict");
    const unsafe: JsonRecord = {
      ...request,
      operationId: "unsafe",
      source: {
        kind: "transcript",
        entries: [
          {
            entryId: "u",
            role: "user",
            content: [{ type: "text", text: "Not answered" }],
          },
        ],
      },
    };
    expect(
      (await restarted.tool.execute(context, scope, unsafe)).structuredContent
        ?.code,
    ).toBe("unsafe_boundary");
    const pending: JsonRecord = {
      ...request,
      operationId: "pending",
      source: {
        kind: "transcript",
        entries: [
          {
            entryId: "a",
            role: "assistant",
            content: [
              { type: "toolCall", callId: "c", name: "pay", input: {} },
            ],
          },
        ],
      },
    };
    expect(
      (await restarted.tool.execute(context, scope, pending)).structuredContent
        ?.code,
    ).toBe("unsafe_boundary");
    const blocked: JsonRecord = {
      ...request,
      operationId: "blocked",
      source: {
        kind: "portal",
        events: [
          { sequence: 0, type: "blocked", blockId: "approval" },
          { sequence: 1, type: "turnEnd" },
        ],
      },
    };
    expect(
      (await restarted.tool.execute(context, scope, blocked)).structuredContent
        ?.code,
    ).toBe("unsafe_boundary");
    expect(calls).toBe(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("memory synthesis rejects invented citations", async () => {
  const model = maintenanceModel(
    {
      async catalog() {
        return [];
      },
      async request() {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answer: "Made up",
                  citations: ["foreign"],
                }),
              },
            },
          ],
        });
      },
    },
    "model",
  );
  await expect(
    model.synthesizer.synthesize(
      { signal: AbortSignal.timeout(5000), requestId: "test" },
      "query",
      [{ id: "own", content: "data", occurredAt: "2026-01-01T00:00:00Z" }],
    ),
  ).rejects.toThrow("citation");
});
