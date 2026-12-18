// Person profiles persist only merged values, remain scoped by owner and require consent.
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime } from "../src/runtime";
import { ephemeralRuntimeStore } from "../src/state";
import { fileUserSummary, userSummaryComponent } from "../src/user-summary";

test("person profiles are durable and owner-scoped behind runtime grants", async () => {
  const directory = await mkdtemp(join(tmpdir(), "person-profiles-"));
  try {
    await fileUserSummary(directory).write("owner", {
      version: 1,
      summary: "A gardener",
      aspects: { interests: "Plants" },
    });
    const provider = fileUserSummary(directory);
    expect(
      (await provider.read({ signal: AbortSignal.timeout(5000) }, "other"))
        .summary,
    ).toBeNull();
    const runtime = createRuntime({
      runtimeVersion: "2026-12-11",
      store: ephemeralRuntimeStore(),
      resources: userSummaryComponent(provider).resources,
    });
    const run = await runtime.control.launch({
      ownerId: "owner",
      agentId: "agent",
      conversationId: "chat",
      grants: ["userSummary:read"],
    });
    const response = await runtime.fetch(
      new Request("http://localhost/rt/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${run.token}`,
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "resources/read",
          "Mcp-Name": "rt://user-summary",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: {
            uri: "rt://user-summary",
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    );
    const body = await response.json();
    expect(body.result.ttlMs).toBe(0);
    expect(body.result.cacheScope).toBe("private");
    expect(JSON.parse(body.result.contents[0].text)).toEqual({
      version: 1,
      summary: "A gardener",
      aspects: { interests: "Plants" },
    });
    await expect(
      provider.write("owner", {
        version: 1,
        summary: "x".repeat(65_537),
        aspects: {},
      }),
    ).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
