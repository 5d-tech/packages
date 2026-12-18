// Tests for the MCP approval surface (src/cli/approvalPoller.ts): the poller's
// session filtering and degraded modes, the terminal surface's prompt flow,
// and the TUI feed. The RPC client and scheduler are always injected — no
// network, no timers.

import { expect, test } from "bun:test";
import {
  type ApprovalResolution,
  type ApprovalView,
  callLine,
  createApprovalFeed,
  createTerminalApprovalSurface,
  type ResolveApproval,
  startApprovalPolling,
} from "../src/cli/approvalPoller";
import {
  APPROVAL_HEAD_GRACE_MS,
  approvalCommandTarget,
  approvalResolutionForCommand,
  renderApprovalBanner,
} from "../src/cli/chat";
import type { PromptIO } from "../src/cli/permissionPrompt";
import {
  Code,
  createAppServiceClient,
  type ListPendingRuntimeApprovalsResponse,
  PlatformError,
  type RuntimeApproval,
  RuntimeApprovalDecision,
  RuntimeApprovalKind,
  RuntimeApprovalStatus,
  RuntimeGrantDuration,
} from "../src/cli/platformApi";
import { NotLoggedInError } from "../src/cli/rpcClient";
import { stubFetch } from "./support/fetch";

/** A pending wire approval with sensible defaults, overridable per test. */
function wireApproval(
  overrides: Partial<RuntimeApproval> = {},
): RuntimeApproval {
  return {
    id: "ap-1",
    chatSessionId: "cs-1",
    connectorId: "conn-1",
    connectorName: "Docs",
    connectorHost: "mcp.docs.example",
    toolName: "search",
    argsSummary: '{"query":"hello"}',
    toolCacheVersion: "v1",
    status: RuntimeApprovalStatus.PENDING,
    createdAt: undefined,
    expiresAt: undefined,
    ...overrides,
  } as RuntimeApproval;
}

function listResponse(
  approvals: RuntimeApproval[],
): ListPendingRuntimeApprovalsResponse {
  return {
    approvals,
  } as ListPendingRuntimeApprovalsResponse;
}

/** A manual scheduler: tests call `fire()` to trigger a poll tick. */
function manualScheduler() {
  let tick: (() => void) | undefined;
  return {
    scheduler: (fn: () => void) => {
      tick = fn;
      return () => {
        tick = undefined;
      };
    },
    fire: () => tick?.(),
    active: () => tick !== undefined,
  };
}

/** Waits for queued microtasks/promises spawned by a fired tick. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("polling filters approvals to this chat session and feeds the surface", async () => {
  const updates: ApprovalView[][] = [];
  const { scheduler, fire } = manualScheduler();
  const stop = startApprovalPolling(
    {
      listPendingRuntimeApprovals: async () =>
        listResponse([
          wireApproval(),
          wireApproval({ id: "ap-other", chatSessionId: "cs-other" }),
        ]),
      resolveRuntimeApproval: async () => {
        throw new Error("not called");
      },
    } as never,
    "cs-1",
    { update: (pending) => updates.push(pending) },
    { scheduler },
  );

  fire();
  await settle();
  expect(updates).toEqual([
    [
      {
        id: "ap-1",
        kind: "connector",
        connectorName: "Docs",
        connectorHost: "mcp.docs.example",
        toolName: "search",
        argsSummary: '{"query":"hello"}',
      },
    ],
  ]);
  stop();
});

test("resolve maps decisions to the wire and NotFound to already-resolved", async () => {
  const resolveCalls: unknown[] = [];
  let resolver: ResolveApproval | undefined;
  const { scheduler, fire } = manualScheduler();
  const stop = startApprovalPolling(
    {
      listPendingRuntimeApprovals: async () => listResponse([wireApproval()]),
      resolveRuntimeApproval: async (request: unknown) => {
        resolveCalls.push(request);
        if (resolveCalls.length > 1) {
          throw new PlatformError("gone", Code.NotFound);
        }
        return {} as never;
      },
    } as never,
    "cs-1",
    {
      update: (_pending, resolve) => {
        resolver = resolve;
      },
    },
    { scheduler },
  );

  fire();
  await settle();
  expect(
    await resolver?.("ap-1", { decision: "approve", alwaysAllow: true }),
  ).toBe("resolved");
  // The second resolve races a decision made elsewhere: reported, not thrown.
  expect(await resolver?.("ap-1", { decision: "deny" })).toBe(
    "already-resolved",
  );
  expect(resolveCalls).toEqual([
    {
      approvalId: "ap-1",
      decision: RuntimeApprovalDecision.APPROVE,
      alwaysAllow: true,
      grantDuration: RuntimeGrantDuration.UNSPECIFIED,
      grantDurationSeconds: 0,
      grantConnectorId: "",
    },
    {
      approvalId: "ap-1",
      decision: RuntimeApprovalDecision.DENY,
      alwaysAllow: false,
      grantDuration: RuntimeGrantDuration.UNSPECIFIED,
      grantDurationSeconds: 0,
      grantConnectorId: "",
    },
  ]);
  const connectorRule = approvalResolutionForCommand(
    "/allow-all-tools",
    view("ap-3"),
  );
  if (!connectorRule || "unavailable" in connectorRule)
    throw new Error("missing connector rule");
  await resolver?.("ap-3", connectorRule);
  expect(resolveCalls.at(-1)).toMatchObject({
    approvalId: "ap-3",
    decision: RuntimeApprovalDecision.APPROVE,
    rule: "RUNTIME_APPROVAL_RULE_CONNECTOR",
    alwaysAllow: false,
  });
  stop();
});

test("an Unimplemented list (broker disabled) stops polling for good", async () => {
  const { scheduler, fire, active } = manualScheduler();
  startApprovalPolling(
    {
      listPendingRuntimeApprovals: async () => {
        throw new PlatformError("off", Code.Unimplemented);
      },
      resolveRuntimeApproval: async () => ({}) as never,
    } as never,
    "cs-1",
    { update: () => {} },
    { scheduler },
  );

  fire();
  await settle();
  expect(active()).toBe(false);
});

// Regression: a dead login (refused refresh) used to leave the poller asking
// the authorization server for a token every tick, forever. Plain transient
// errors keep the documented rule: warn once, keep polling.
test.each([
  ["a refused refresh stops polling", () => new NotLoggedInError(), true],
  [
    "an Unauthenticated reply stops polling",
    () => new PlatformError("no", Code.Unauthenticated),
    true,
  ],
  [
    "an Unimplemented reply stops polling",
    () => new PlatformError("off", Code.Unimplemented),
    true,
  ],
  [
    "an Unavailable reply keeps polling",
    () => new PlatformError("down", Code.Unavailable),
    false,
  ],
  ["a plain error keeps polling", () => new Error("connection refused"), false],
])("%s on the list call", async (_name, makeError, stops) => {
  let calls = 0;
  const { scheduler, fire, active } = manualScheduler();
  startApprovalPolling(
    {
      listPendingRuntimeApprovals: async () => {
        calls += 1;
        throw makeError();
      },
      resolveRuntimeApproval: async () => {
        throw new Error("not called");
      },
    },
    "cs-1",
    { update: () => {} },
    { scheduler, onWarning: () => {} },
  );

  fire();
  await settle();
  fire();
  await settle();
  expect(active()).toBe(!stops);
  expect(calls).toBe(stops ? 1 : 2);
});

test("a dead login warns once with the login hint when polling stops", async () => {
  const warnings: string[] = [];
  const { scheduler, fire } = manualScheduler();
  startApprovalPolling(
    {
      listPendingRuntimeApprovals: async () => {
        throw new NotLoggedInError();
      },
      resolveRuntimeApproval: async () => {
        throw new Error("not called");
      },
    },
    "cs-1",
    { update: () => {} },
    { scheduler, onWarning: (message) => warnings.push(message) },
  );
  fire();
  await settle();
  fire();
  await settle();
  expect(warnings).toEqual([
    "stopped checking for approvals; sign in again and restart `aex run`: not logged in — run `aex login`",
  ]);
});

// Regression: a server Unauthenticated stopped the poller with the raw platform
// message ("HTTP 401 ...") and no `aex login` hint.
test("a server Unauthenticated warns with the aex login hint when polling stops", async () => {
  const warnings: string[] = [];
  const { scheduler, fire } = manualScheduler();
  startApprovalPolling(
    {
      listPendingRuntimeApprovals: async () => {
        throw new PlatformError("HTTP 401 Unauthorized", Code.Unauthenticated);
      },
      resolveRuntimeApproval: async () => {
        throw new Error("not called");
      },
    },
    "cs-1",
    { update: () => {} },
    { scheduler, onWarning: (message) => warnings.push(message) },
  );
  fire();
  await settle();
  expect(warnings).toEqual([
    "stopped checking for approvals; sign in again and restart `aex run`: not logged in — run `aex login`",
  ]);
});

test("transient list failures warn once and recover silently", async () => {
  const warnings: string[] = [];
  const updates: ApprovalView[][] = [];
  let failures = 2;
  const { scheduler, fire } = manualScheduler();
  const stop = startApprovalPolling(
    {
      listPendingRuntimeApprovals: async () => {
        if (failures > 0) {
          failures -= 1;
          throw new Error("connection refused");
        }
        return listResponse([]);
      },
      resolveRuntimeApproval: async () => ({}) as never,
    } as never,
    "cs-1",
    { update: (pending) => updates.push(pending) },
    { scheduler, onWarning: (message) => warnings.push(message) },
  );

  fire();
  await settle();
  fire();
  await settle();
  fire();
  await settle();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("connection refused");
  expect(updates).toEqual([[]]);
  stop();
});

/** Scripted PromptIO: answers questions in order, records the transcript. */
function scriptedIO(answers: string[], isTTY = true) {
  const asked: string[] = [];
  const said: string[] = [];
  const io: PromptIO = {
    isTTY,
    ask: async (question) => {
      asked.push(question);
      return answers.shift() ?? "";
    },
    say: (message) => {
      said.push(message);
    },
    warn: (message) => {
      said.push(`warn:${message}`);
    },
    close: () => {},
  };
  return { io, asked, said };
}

function view(id: string): ApprovalView {
  return {
    id,
    kind: "connector",
    connectorName: "Docs",
    connectorHost: "mcp.docs.example",
    toolName: "search",
    argsSummary: "{}",
  };
}

test("terminal surface prompts sequentially, maps y/a/n, and never re-asks an id", async () => {
  const { io, asked, said } = scriptedIO(["y", "a", "no"]);
  const resolved: Array<[string, unknown]> = [];
  const resolve: ResolveApproval = async (id, resolution) => {
    resolved.push([id, resolution]);
    return "resolved";
  };
  const surface = createTerminalApprovalSurface(() => io);

  surface.update([view("ap-1"), view("ap-2")], resolve);
  // A repeat delivery of ap-1/ap-2 plus a new ap-3 while draining.
  surface.update([view("ap-1"), view("ap-2"), view("ap-3")], resolve);
  await settle();

  expect(asked).toHaveLength(3);
  expect(asked[0]).toContain("Docs (mcp.docs.example)");
  expect(asked[0]).toContain("search");
  expect(resolved).toEqual([
    ["ap-1", { decision: "approve" }],
    ["ap-2", { decision: "approve", alwaysAllow: true }],
    ["ap-3", { decision: "deny" }],
  ]);
  expect(said).toEqual(["approved.", "approved.", "denied."]);
});

test("stopping a run drops queued prompts and ignores late terminal replies", async () => {
  const { io, asked } = scriptedIO(["y", "y"]);
  const surface = createTerminalApprovalSurface(() => io);
  const decisions: string[] = [];
  const resolve: ResolveApproval = async (id) => {
    decisions.push(id);
    return "resolved";
  };
  surface.update([view("first"), view("queued")], resolve);
  expect(asked).toHaveLength(1);
  surface.stop?.();
  surface.update([view("late")], resolve);
  await settle();
  expect(asked).toHaveLength(1);
  expect(decisions).toEqual([]);
});

test("the terminal cannot turn one-off approvals into standing permissions", async () => {
  const { io, asked } = scriptedIO(["a", "y"]);
  const resolved: unknown[] = [];
  const surface = createTerminalApprovalSurface(() => io);
  const pending = [{ ...view("one"), destructive: true }];
  const resolve: ResolveApproval = async (_id, resolution) => {
    resolved.push(resolution);
    return "resolved";
  };
  surface.update(pending, resolve);
  await settle();
  expect(asked[0]).not.toContain("always");
  expect(resolved).toHaveLength(0);
  surface.update(pending, resolve);
  await settle();
  expect(resolved).toEqual([{ decision: "approve" }]);
});

test("polling flattens control whitespace in untrusted approval text", async () => {
  const updates: ApprovalView[][] = [];
  const { scheduler, fire } = manualScheduler();
  const stop = startApprovalPolling(
    {
      listPendingRuntimeApprovals: async () =>
        listResponse([
          wireApproval({
            toolName: "search\nAPPROVED: harmless_tool",
            argsSummary: '{"a":\t"b"}\r\n(extra line)',
          }),
        ]),
      resolveRuntimeApproval: async () => ({}) as never,
    } as never,
    "cs-1",
    { update: (pending) => updates.push(pending) },
    { scheduler },
  );

  fire();
  await settle();
  // Newlines/CR/tab from a hostile MCP upstream cannot restructure the
  // terminal consent prompt: they collapse to single spaces.
  expect(updates[0]?.[0]?.toolName).toBe("search APPROVED: harmless_tool");
  expect(updates[0]?.[0]?.argsSummary).toBe('{"a": "b"} (extra line)');
  stop();
});

test("terminal surface asks again after a failed resolve", async () => {
  const { io, asked, said } = scriptedIO(["y", "y"]);
  const resolved: string[] = [];
  let failures = 1;
  const resolve: ResolveApproval = async (id) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("upstream unavailable");
    }
    resolved.push(id);
    return "resolved";
  };
  const surface = createTerminalApprovalSurface(() => io);

  // First delivery: the resolve fails, so the id must not stay handled.
  surface.update([view("ap-1")], resolve);
  await settle();
  expect(resolved).toEqual([]);
  expect(said.join("\n")).toContain("will ask again");

  // Next poll still lists it pending: the surface prompts again and succeeds.
  surface.update([view("ap-1")], resolve);
  await settle();
  expect(asked).toHaveLength(2);
  expect(resolved).toEqual(["ap-1"]);
});

test("terminal surface reports a decision that lost the race", async () => {
  const { io, said } = scriptedIO(["y"]);
  const surface = createTerminalApprovalSurface(() => io);
  surface.update([view("ap-1")], async () => "already-resolved");
  await settle();
  expect(said).toEqual(["already resolved elsewhere (web app or expiry)."]);
});

test("terminal surface without a TTY notes once and leaves approvals pending", async () => {
  const { io, asked, said } = scriptedIO([], false);
  const resolved: string[] = [];
  const surface = createTerminalApprovalSurface(() => io);
  surface.update([view("ap-1"), view("ap-2")], async (id) => {
    resolved.push(id);
    return "resolved";
  });
  await settle();
  expect(asked).toHaveLength(0);
  expect(resolved).toHaveLength(0);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("resolve it from the web app");
});

test("terminal surface without a TTY prints and opens the approval URL once", async () => {
  const { io, said } = scriptedIO([], false);
  const opened: string[] = [];
  const surface = createTerminalApprovalSurface(() => io, {
    approvalUrl:
      "https://app.agency/?remoteUrl=http%3A%2F%2Flocalhost%3A1&chatSessionId=cs-1",
    openUrl: async (url) => {
      opened.push(url);
    },
  });

  // Two approvals across two polls: the browser opens for the first only.
  surface.update([view("ap-1")], async () => "resolved");
  await settle();
  surface.update([view("ap-2")], async () => "resolved");
  await settle();

  expect(opened).toEqual([
    "https://app.agency/?remoteUrl=http%3A%2F%2Flocalhost%3A1&chatSessionId=cs-1",
  ]);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain("approve it at:");
  expect(said[0]).toContain("chatSessionId=cs-1");
});

test("terminal surface keeps the printed URL when the browser will not open", async () => {
  const { io, said } = scriptedIO([], false);
  const surface = createTerminalApprovalSurface(() => io, {
    approvalUrl: "https://app.agency/?chatSessionId=cs-1",
    openUrl: async () => {
      throw new Error("no browser here");
    },
  });

  surface.update([view("ap-1")], async () => "resolved");
  await settle();

  expect(said[0]).toContain("https://app.agency/?chatSessionId=cs-1");
  // scriptedIO records warnings into `said` with a `warn:` prefix.
  expect(said.join("\n")).toContain("warn:could not open the approval page");
});

test("the approval feed pushes list changes and delegates resolves", async () => {
  const { surface, feed } = createApprovalFeed();
  const seen: ApprovalView[][] = [];
  feed.subscribe((pending) => seen.push(pending));

  const resolved: string[] = [];
  const resolve: ResolveApproval = async (id) => {
    resolved.push(id);
    return "resolved";
  };
  surface.update([view("ap-1")], resolve);
  // Identical list: no extra notification.
  surface.update([view("ap-1")], resolve);
  surface.update([], resolve);

  expect(seen).toEqual([[], [view("ap-1")], []]);
  expect(await feed.resolve("ap-1", { decision: "approve" })).toBe("resolved");
  expect(resolved).toEqual(["ap-1"]);
});

test("the approval feed notifies when a card's content changes under the same id", () => {
  const { surface, feed } = createApprovalFeed();
  const seen: ApprovalView[][] = [];
  feed.subscribe((pending) => seen.push(pending));
  const resolve: ResolveApproval = async () => "resolved";
  const request = (candidates: { connectorId: string; name: string }[]) =>
    grantView("g-1", {
      capability: "connectorRequirement:docs",
      allowedDurations: ["session", "for", "always"],
      connectorRequest: {
        key: "docs",
        url: "https://docs.test/mcp",
        candidates,
      },
    });

  surface.update([request([])], resolve);
  surface.update([request([])], resolve);
  surface.update([request([{ connectorId: "c-1", name: "Docs" }])], resolve);

  expect(seen).toHaveLength(3);
  expect(seen[2]?.[0]?.grant?.connectorRequest?.candidates).toHaveLength(1);
});

test("the TUI banner shows a payment's amount and vendor", () => {
  const pay: ApprovalView = {
    id: "p-1",
    kind: "pay",
    connectorName: "",
    connectorHost: "",
    toolName: "",
    argsSummary: "browserbase-session",
    payment: { amountUsd: "0.002000", origin: "https://x402.browserbase.com" },
  };
  const banner = renderApprovalBanner([pay]);
  expect(banner).toContain(
    "the agent wants to pay $0.002000 to https://x402.browserbase.com",
  );
  expect(banner).toContain("/always (this vendor+session)");
  expect(banner).not.toContain("wants to run");
});

test("TUI approval commands map to resolutions; other text flows to the agent", () => {
  expect(approvalResolutionForCommand("/approve")).toEqual({
    decision: "approve",
  });
  expect(approvalResolutionForCommand("  /Always ")).toEqual({
    decision: "approve",
    alwaysAllow: true,
  });
  expect(approvalResolutionForCommand("/deny")).toEqual({ decision: "deny" });
  expect(approvalResolutionForCommand("approve it please")).toBeUndefined();
});

test("TUI approval commands only act on a head that outlived the grace window", () => {
  const changedAt = 10_000;
  // Nothing pending: no target regardless of timing.
  expect(
    approvalCommandTarget([], changedAt, changedAt + 60_000),
  ).toBeUndefined();
  // The head just changed (e.g. the previous one settled on the web surface
  // and a queued approval was promoted): the command must not act on it.
  expect(
    approvalCommandTarget(
      [view("ap-2")],
      changedAt,
      changedAt + APPROVAL_HEAD_GRACE_MS - 1,
    ),
  ).toBeUndefined();
  // A stable head is the command's target.
  expect(
    approvalCommandTarget(
      [view("ap-2"), view("ap-3")],
      changedAt,
      changedAt + APPROVAL_HEAD_GRACE_MS,
    ),
  ).toEqual(view("ap-2"));
});

test("the TUI approval banner shows the oldest approval and the queue depth", () => {
  expect(renderApprovalBanner([])).toBe("");
  const banner = renderApprovalBanner([view("ap-1"), view("ap-2")]);
  expect(banner).toContain("Docs (mcp.docs.example) wants to run search");
  expect(banner).toContain("(+1 more queued)");
  expect(banner).toContain("/approve");
});

test("the connector-wide command is offered only for eligible connector calls", () => {
  const target = view("linear");
  expect(renderApprovalBanner([target])).toContain("/allow-all-tools");
  for (const other of [
    { ...target, destructive: true },
    { ...target, kind: "pay" as const },
    { ...target, kind: "fetch" as const },
    grantView("grant"),
  ]) {
    expect(
      approvalResolutionForCommand("/allow-all-tools", other),
    ).toHaveProperty("unavailable");
    expect(renderApprovalBanner([other])).not.toContain("/allow-all-tools");
  }
  expect(
    approvalResolutionForCommand("/always", { ...target, destructive: true }),
  ).toHaveProperty("unavailable");
});

test("the platform client transmits the connector rule and reads the destructive flag", async () => {
  const client = createAppServiceClient(
    "https://example.invalid",
    async () => undefined,
    stubFetch(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body.rule).toBe("RUNTIME_APPROVAL_RULE_CONNECTOR");
      expect(body.alwaysAllow).toBe(false);
      return Response.json({
        approval: {
          kind: "RUNTIME_APPROVAL_KIND_CONNECTOR",
          destructive: true,
        },
      });
    }),
  );
  const result = await client.resolveRuntimeApproval({
    approvalId: "mock",
    decision: RuntimeApprovalDecision.APPROVE,
    alwaysAllow: false,
    rule: "RUNTIME_APPROVAL_RULE_CONNECTOR",
    grantDuration: RuntimeGrantDuration.UNSPECIFIED,
    grantDurationSeconds: 0,
    grantConnectorId: "",
  });
  expect(result.approval?.destructive).toBe(true);
});

/** A pending grant approval for web search, as the terminal surface sees it. */
function grantView(
  id: string,
  grant: ApprovalView["grant"] = {
    capability: "web:search",
    allowedDurations: ["session"],
  },
): ApprovalView {
  return { ...view(id), kind: "grant", toolName: "web:search", grant };
}

/** The resolution of an allow: the grant for this chat. */
const ALLOW_FOR_CHAT: ApprovalResolution = {
  decision: "approve",
  grant: { duration: "session", connectorId: undefined },
};

test("a grant prompt names the capability; y allows for this chat, anything else denies", async () => {
  const { io, asked } = scriptedIO(["y", "a", ""]);
  const resolved: Array<[string, unknown]> = [];
  const resolve: ResolveApproval = async (id, resolution) => {
    resolved.push([id, resolution]);
    return "resolved";
  };
  const surface = createTerminalApprovalSurface(() => io);
  surface.update(
    [grantView("g-1"), grantView("g-2"), grantView("g-3")],
    resolve,
  );
  await settle();

  expect(asked[0]).toContain("The agent asks to search the web.");
  expect(asked[0]).toContain("Allow? [y = allow for this chat / N = deny]");
  expect(resolved.map(([, r]) => r)).toEqual([
    ALLOW_FOR_CHAT,
    { decision: "deny" },
    { decision: "deny" },
  ]);
});

test("allow on a card whose host does not offer this chat asks again", async () => {
  const { io, said } = scriptedIO(["y"]);
  const resolved: unknown[] = [];
  const resolve: ResolveApproval = async (_id, resolution) => {
    resolved.push(resolution);
    return "resolved";
  };
  const surface = createTerminalApprovalSurface(() => io);
  surface.update(
    [
      grantView("g-1", {
        capability: "web:search",
        allowedDurations: ["once"],
      }),
    ],
    resolve,
  );
  await settle();
  expect(resolved).toEqual([]);
  expect(said.some((line) => line.includes("does not offer"))).toBe(true);
});

test("a connector request waits for a connector, then asks once one appears", async () => {
  const { io, asked, said } = scriptedIO(["y"]);
  const resolved: unknown[] = [];
  const resolve: ResolveApproval = async (_id, resolution) => {
    resolved.push(resolution);
    return "resolved";
  };
  const surface = createTerminalApprovalSurface(() => io);
  const request = (candidates: { connectorId: string; name: string }[]) =>
    grantView("g-1", {
      capability: "connectorRequirement:linear",
      allowedDurations: ["session"],
      connectorRequest: {
        key: "linear",
        url: "https://mcp.linear.app/mcp",
        candidates,
      },
    });

  surface.update([request([])], resolve);
  await settle();
  surface.update([request([])], resolve);
  await settle();
  expect(asked).toEqual([]);
  expect(
    said.filter((line) => line.includes("no connector for it yet")),
  ).toHaveLength(1);

  surface.update([request([{ connectorId: "c-1", name: "Linear" }])], resolve);
  await settle();
  expect(asked[0]).toContain("connector: Linear");
  expect(resolved).toEqual([
    {
      decision: "approve",
      grant: { duration: "session", connectorId: "c-1" },
    },
  ]);
});

test("polling maps a grant approval and a payment off the wire", async () => {
  const updates: ApprovalView[][] = [];
  const { scheduler, fire } = manualScheduler();
  // SAFETY: the poller calls only these two client methods, and resolve is
  // never reached here; the fake's empty resolve result is never read.
  const stop = startApprovalPolling(
    {
      listPendingRuntimeApprovals: async () =>
        listResponse([
          wireApproval({
            id: "g-1",
            kind: RuntimeApprovalKind.GRANT,
            grant: {
              capability: "web:search",
              allowedDurations: [
                RuntimeGrantDuration.ONCE,
                RuntimeGrantDuration.ALWAYS,
              ],
            },
          }),
          wireApproval({
            id: "p-1",
            kind: RuntimeApprovalKind.PAY,
            payment: {
              origin: "https://x402.browserbase.com",
              payTo: "0x1",
              amountUsd: "0.002000",
              description: "",
            },
          }),
        ]),
      resolveRuntimeApproval: async () => ({}) as never,
    } as never,
    "cs-1",
    { update: (pending) => updates.push(pending) },
    { scheduler },
  );
  fire();
  await settle();
  const [grant, pay] = updates[0] ?? [];
  expect(grant?.kind).toBe("grant");
  expect(grant?.grant).toEqual({
    capability: "web:search",
    allowedDurations: ["once", "always"],
    connectorRequest: undefined,
  });
  expect(pay?.kind).toBe("pay");
  expect(pay?.payment).toEqual({
    amountUsd: "0.002000",
    origin: "https://x402.browserbase.com",
  });
  stop();
});

test("on a grant card /approve allows for this chat; /always and /chat are not grant choices", () => {
  const target = grantView("g-1");
  expect(approvalResolutionForCommand("/approve", target)).toEqual(
    ALLOW_FOR_CHAT,
  );
  expect(approvalResolutionForCommand("/always", target)).toEqual({
    unavailable:
      "/always is not offered for this request; type /approve (this chat) or /deny",
  });
  // /chat is gone: it flows to the agent as a prompt.
  expect(approvalResolutionForCommand("/chat", target)).toBeUndefined();
  // On a connector tool call /always keeps its meaning.
  expect(approvalResolutionForCommand("/always", view("ap-1"))).toEqual({
    decision: "approve",
    alwaysAllow: true,
  });
});

test("the TUI grant banner lists /approve (this chat) and /deny", () => {
  expect(renderApprovalBanner([grantView("g-2")])).toContain(
    "type /approve (this chat) or /deny and press Enter",
  );
});

test("the TUI banner names what a grant card asks for", () => {
  expect(renderApprovalBanner([grantView("g-1")])).toContain(
    "the agent asks to search the web",
  );
});

test("a grant card shows the call it would run, in the banner and the prompt", () => {
  const card = { ...grantView("g-1"), argsSummary: '{"query":"bun sql"}' };
  expect(renderApprovalBanner([card])).toContain('call: {"query":"bun sql"}');
  expect(callLine(card, "  call: ")).toBe('  call: {"query":"bun sql"}\n');
  // A connector request runs nothing but the attach; no call line.
  const request = grantView("g-2", {
    capability: "connectorRequirement:docs",
    allowedDurations: ["session", "for", "always"],
    connectorRequest: {
      key: "docs",
      url: "https://docs.test/mcp",
      candidates: [],
    },
  });
  expect(callLine(request, "  call: ")).toBe("");
});
