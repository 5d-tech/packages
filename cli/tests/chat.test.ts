// Tests for the Portal debug chat client and session controller.
//
// The adapter tests exercise the real portal.v1 wire: the SDK's
// deterministic fixture agent served by Bun.serve on an ephemeral port — no
// transport mocks. Controller/TUI tests keep using in-process stubs of the
// PortalDebugClientLike seam.

import { afterAll, expect, spyOn, test } from "bun:test";
import {
  createFixtureAgent,
  type EventPayload,
  idTimestampMs,
  parseCommandRequest,
  parseJsonText,
  textBlock,
} from "@portal-protocol/core/v1";
import {
  ChatSessionController,
  type ChatSessionState,
  type InvokePromptOptions,
  isPrintableInputSequence,
  normalizeAgentUrl,
  PortalDebugClient,
  parseAgentUrl,
  renderPromptPlaceholder,
  TurnText,
} from "../src/cli/chat";
import { applyTool, toolSummary } from "../src/cli/chatActivity";
import { fetchUrl, stubFetch } from "./support/fetch";

// One shared fixture agent for every PortalDebugClient test below.
const fixture = createFixtureAgent();
const server = Bun.serve({ port: 0, fetch: fixture.fetch });
const baseUrl = `http://localhost:${server.port}`;

afterAll(() => {
  server.stop(true);
});

test("normalizeAgentUrl preserves base paths and appends a trailing slash", () => {
  expect(normalizeAgentUrl("http://localhost:8082")).toBe(
    "http://localhost:8082/",
  );
  expect(normalizeAgentUrl("http://localhost:8082/debug")).toBe(
    "http://localhost:8082/debug/",
  );
});

test("composer placeholder reflects whether the agent can take a message", () => {
  const state: ChatSessionState = {
    queue: [],
    fileRevision: 0,
    description: "test agent",
    isConnecting: false,
    isStreaming: false,
    messages: [
      { id: "m1", role: "user", text: "hello" },
      { id: "m2", role: "assistant", text: "" },
      { id: "m3", role: "error", text: "boom" },
    ],
    sessionId: "session-1",
    status: "ready",
    url: "http://agent.local",
  };

  expect(renderPromptPlaceholder({ ...state, isConnecting: true })).toBe(
    "Creating Portal session...",
  );
  expect(renderPromptPlaceholder({ ...state, isStreaming: true })).toBe(
    "Draft your next message",
  );
  expect(renderPromptPlaceholder({ ...state, sessionId: undefined })).toBe(
    "Session unavailable",
  );
  expect(renderPromptPlaceholder(state)).toBe("Write a message…");
});

test("chat input sequence helpers distinguish text from control sequences", () => {
  expect(isPrintableInputSequence("hello")).toBe(true);
  expect(isPrintableInputSequence(" ")).toBe(true);
  expect(isPrintableInputSequence("\x1B[A")).toBe(false);
  expect(isPrintableInputSequence("\x7F")).toBe(false);
});

test("PortalDebugClient fetches details and creates sessions over portal.v1", async () => {
  const client = new PortalDebugClient({ baseUrl });
  try {
    const details = await client.details();
    expect(details.description).toBe(
      "Deterministic fixture agent for portal.v1 tests.",
    );
    const sessionId = await client.createSession("client-1");
    expect(sessionId.length).toBeGreaterThan(0);
  } finally {
    client.dispose();
  }
});

test("PortalDebugClient uses the injected fetch for protocol calls", async () => {
  const seenPaths: string[] = [];
  const countingFetch = stubFetch(
    (input: Parameters<typeof fetch>[0], init?) => {
      seenPaths.push(
        new URL(input instanceof Request ? input.url : input).pathname,
      );
      return fetch(input, init);
    },
  );
  const client = new PortalDebugClient({ baseUrl, fetch: countingFetch });
  try {
    await client.details();
    expect(seenPaths).toEqual(["/portal.v1/"]);
  } finally {
    client.dispose();
  }
});

test("PortalDebugClient streams text deltas from a prompt turn", async () => {
  const client = new PortalDebugClient({ baseUrl });
  try {
    const sessionId = await client.createSession("client-1");
    const chunks: string[] = [];
    for await (const chunk of client.invokePrompt({
      sessionId,
      prompt: "echo streamed reply",
      signal: new AbortController().signal,
    })) {
      chunks.push(chunk.text);
    }
    // The fixture streams several updates for the same message.
    expect(
      chunks.some(
        (text) =>
          text.length > 0 &&
          text.length < "streamed reply".length &&
          "streamed reply".startsWith(text),
      ),
    ).toBe(true);
    expect(chunks.at(-1)).toBe("streamed reply");
  } finally {
    client.dispose();
  }
});

test("PortalDebugClient makes a prompt's turn ID with the session's clock, above a refused floor", async () => {
  // The first command is refused as at or below the session's ID floor, with
  // the floor in the refusal. The next prompt must get an ID above that floor.
  const floorMs = Date.now() + 2000;
  const turnIds: string[] = [];
  let refused = false;
  const floorFetch = stubFetch(async (input, init) => {
    const request = new Request(fetchUrl(input), init);
    if (request.method === "POST" && request.url.endsWith("/commands")) {
      const sent = parseCommandRequest(
        parseJsonText(await request.clone().text()) ?? null,
      );
      if (sent?.payload.type === "prompt") turnIds.push(sent.payload.turnId);
      if (!refused) {
        refused = true;
        return new Response(
          JSON.stringify({
            error: {
              code: "invalid-command",
              message: "turnId is at or below the session's ID floor",
              serverTime: new Date().toISOString(),
              idFloor: new Date(floorMs).toISOString(),
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
    }
    return fetch(request);
  });
  const client = new PortalDebugClient({ baseUrl, fetch: floorFetch });
  try {
    const sessionId = await client.createSession("client-1");
    const run = async () => {
      for await (const _chunk of client.invokePrompt({
        sessionId,
        prompt: "echo hi",
        signal: new AbortController().signal,
      })) {
        // Drain the turn.
      }
    };
    await expect(run()).rejects.toMatchObject({ code: "invalid-command" });
    await run();
    expect(turnIds).toHaveLength(2);
    expect(idTimestampMs(turnIds[1] ?? "") ?? 0).toBeGreaterThan(floorMs);
  } finally {
    client.dispose();
  }
});

test("a reconnect restores each message and text block independently; messageEnd can correct streamed text", () => {
  const stream = new TurnText();
  const apply = (payload: EventPayload) => [
    ...stream.apply({ sessionId: "s", payload }),
  ];
  const turnId = "t";
  expect(
    apply({
      type: "textDelta",
      turnId,
      messageId: "m1",
      contentIndex: 1,
      text: "wor",
    }),
  ).toEqual([{ messageId: "m1", text: "wor" }]);
  const snapshot: EventPayload = {
    type: "catchUp",
    turnId,
    messages: [
      { messageId: "m1", contentIndex: 0, text: "Hello " },
      { messageId: "m1", contentIndex: 1, text: "world" },
      { messageId: "m2", contentIndex: 0, text: "Second" },
    ],
  };
  expect(apply(snapshot)).toEqual([
    { messageId: "m1", text: "Hello world" },
    { messageId: "m2", text: "Second" },
  ]);
  expect(apply(snapshot)).toEqual([]);
  expect(
    apply({
      type: "messageEnd",
      turnId,
      messageId: "m1",
      content: [textBlock("Hi!")],
    }),
  ).toEqual([{ messageId: "m1", text: "Hi!" }]);
});

test("a real Portal turn with two agent messages displays each in order", async () => {
  const controller = new ChatSessionController({
    url: baseUrl,
    clientUuid: "chat",
    client: new PortalDebugClient({ baseUrl }),
  });
  try {
    await controller.initialize();
    expect(await controller.submitPrompt("tool forecast")).toBe(true);
    const messages = controller.getState().messages;
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "tool forecast"],
      ["assistant", "Let me look that up."],
      ["tool", "Looking up"],
      ["assistant", "The tool says: result for forecast"],
    ]);
    expect(new Set(messages.map((m) => m.id)).size).toBe(4);
  } finally {
    controller.dispose();
  }
});

test("chat steers the active Portal turn without queuing a new prompt", async () => {
  const controller = new ChatSessionController({
    url: baseUrl,
    clientUuid: "steering",
    client: new PortalDebugClient({ baseUrl }),
  });
  const active = createDeferred<void>();
  const unsubscribe = controller.subscribe(() => {
    if (controller.canSteer()) active.resolve();
  });
  try {
    await controller.initialize();
    const turn = controller.submitPrompt("slow");
    await active.promise;
    await controller.steer("focus on tests");
    expect(await turn).toBe(true);
    expect(controller.getState().queue).toEqual([]);
    expect(
      controller
        .getState()
        .messages.find((message) => message.role === "assistant")?.text,
    ).toContain("(steered: focus on tests)");
  } finally {
    unsubscribe();
    controller.dispose();
  }
});

test("a Codex command row retains its command, exit code and plain output", () => {
  const identity = {
    type: "toolCall",
    toolName: "command_execution",
    toolCallId: "command",
    turnId: "turn",
  } as const;
  const pending = applyTool(
    undefined,
    { ...identity, status: "pending", input: { command: "ls" } },
    1,
    1000,
  );
  const finished = applyTool(
    pending,
    {
      ...identity,
      status: "completed",
      output: { aggregated_output: "README.md\n", exit_code: 0 },
    },
    1,
    2000,
  );
  expect(finished?.output).toBe("README.md\n");
  expect(finished && toolSummary(finished)).toBe("Completed ls · 1s · exit 0");
});

test("queued follow-ups are editable, withdrawable and sent once in FIFO order", async () => {
  const release = createDeferred<void>();
  const finished = createDeferred<void>();
  const sent: string[] = [];
  const controller = new ChatSessionController({
    url: baseUrl,
    clientUuid: "queue",
    client: {
      details: async () => ({}),
      createSession: async () => "s",
      invokePrompt: async function* ({ prompt }) {
        sent.push(prompt);
        if (prompt === "first") await release.promise;
        yield { messageId: "reply", text: prompt };
      },
    },
  });
  await controller.initialize();
  const stop = controller.subscribe((state) => {
    if (!state.isStreaming && sent.at(-1) === "edited") finished.resolve();
  });
  try {
    for (const text of ["first", "second", "remove", "original"])
      expect(controller.sendOrQueue(text)).toBe(true);
    expect(sent).toEqual(["first"]);
    expect(controller.takeQueued(2)).toBe("remove");
    expect(controller.takeQueued(3)).toBe("original");
    expect(controller.sendOrQueue("edited")).toBe(true);
    release.resolve();
    await finished.promise;
    expect(sent).toEqual(["first", "second", "edited"]);
    expect(controller.getState().queue).toEqual([]);
    expect(controller.takeQueued(2)).toBeUndefined();
  } finally {
    stop();
    controller.dispose();
  }
});

test("a permanent subscription failure after turnStart releases the queued prompt", async () => {
  const releaseTurn = createDeferred<void>();
  const agent = createFixtureAgent({
    runTurn: async (ctx) => {
      await releaseTurn.promise;
      const message = ctx.message();
      message.text("done");
      message.end();
    },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const url = server.url.origin;
  const disconnect = new AbortController();
  let subscriptions = 0;
  const client = new PortalDebugClient({
    baseUrl: url,
    fetch: stubFetch((input, init) => {
      if (new URL(fetchUrl(input)).pathname.endsWith("/events")) {
        subscriptions++;
        if (subscriptions === 1)
          return fetch(input, { ...init, signal: disconnect.signal });
        if (subscriptions === 2) return new Response(null, { status: 403 });
      }
      return fetch(input, init);
    }),
  });
  const controller = new ChatSessionController({
    url,
    clientUuid: "queue",
    client,
  });
  try {
    await controller.initialize();
    const started = createDeferred<void>();
    controller.portalSession()?.onEvent(({ payload }) => {
      if (payload.type === "turnStart") started.resolve();
    });
    const first = controller.submitPrompt("first");
    await started.promise;
    controller.sendOrQueue("second");
    expect(controller.getState().queue.map((item) => item.text)).toEqual([
      "second",
    ]);
    disconnect.abort();
    releaseTurn.resolve();
    expect(await first).toBe(false);
    expect(controller.getState().queue).toEqual([]);
    const ready = createDeferred<void>();
    const stop = controller.subscribe(({ isStreaming }) => {
      if (!isStreaming) ready.resolve();
    });
    await ready.promise;
    stop();
    expect(
      controller.getState().messages.map(({ role, text }) => [role, text]),
    ).toEqual([
      ["user", "first"],
      ["error", expect.stringContaining("403")],
      ["user", "second"],
      ["assistant", "done"],
    ]);
  } finally {
    disconnect.abort();
    releaseTurn.resolve();
    controller.dispose();
    server.stop(true);
  }
});

test("a changed URL drops pending turns and the previous run's workspace index", async () => {
  const release = createDeferred<void>();
  const sent: string[] = [];
  const controller = new ChatSessionController({
    url: baseUrl,
    clientUuid: "scope",
    workspaceFiles: async () => ["project.ts"],
    clientFactory: () => ({
      details: async () => ({}),
      createSession: async () => "s",
      invokePrompt: async function* ({ prompt }) {
        sent.push(prompt);
        await release.promise;
        yield { messageId: "m", text: "late" };
      },
    }),
  });
  try {
    await controller.initialize();
    expect(await controller.completeFiles()).toEqual([
      { source: "workspace", path: "project.ts" },
    ]);
    const active = controller.submitPrompt("old");
    controller.sendOrQueue("stale");
    await controller.resetAgentUrl("http://another-agent.local");
    release.resolve();
    expect(await active).toBe(false);
    expect(controller.getState().queue).toEqual([]);
    expect(await controller.completeFiles()).toEqual([]);
    expect(sent).toEqual(["old"]);
  } finally {
    release.resolve();
    controller.dispose();
  }
});

test("PortalDebugClient surfaces agent-reported errors on turnEnd", async () => {
  const client = new PortalDebugClient({ baseUrl });
  try {
    const sessionId = await client.createSession("client-1");
    await expect(
      collectAsyncIterable(
        client.invokePrompt({
          sessionId,
          prompt: "error",
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toThrow("fixture asked to fail");
  } finally {
    client.dispose();
  }
});

test("PortalDebugClient cancels the active turn when the signal aborts", async () => {
  const client = new PortalDebugClient({ baseUrl });
  try {
    const sessionId = await client.createSession("client-1");
    const abort = new AbortController();
    const run = async () => {
      for await (const chunk of client.invokePrompt({
        sessionId,
        prompt: "slow",
        signal: abort.signal,
      })) {
        if (chunk.text.length > 0 && !abort.signal.aborted) {
          abort.abort();
        }
      }
    };
    await expect(run()).rejects.toThrow("turn cancelled");
  } finally {
    client.dispose();
  }
});

for (const action of ["dispose", "switch URL"] as const) {
  test(`an observer can stop a remote turn explicitly and ignores late cancel failures on ${action}`, async () => {
    const release = createDeferred<{ stopReason: "endTurn" }>();
    const agent = createFixtureAgent({ runTurn: () => release.promise });
    const server = Bun.serve({ port: 0, fetch: agent.fetch });
    const url = server.url.origin;
    const sender = new PortalDebugClient({ baseUrl: url });
    const controller = new ChatSessionController({
      url,
      clientUuid: "observer",
      clientFactory: (baseUrl) => new PortalDebugClient({ baseUrl }),
    });
    try {
      await controller.initialize();
      const observed = controller.portalSession();
      if (!observed) throw new Error("missing observer session");
      await observed.connect();
      await sender.attachSession(observed.id);
      const remote = sender.session(observed.id);
      if (!remote) throw new Error("missing sender session");
      const busy = createDeferred<void>();
      controller.subscribe(() => {
        if (controller.canCancel()) busy.resolve();
      });
      const turn = remote.promptAndWait("wait");
      await busy.promise;
      const failure = createDeferred<never>();
      const cancel = spyOn(observed, "cancel").mockReturnValue(failure.promise);
      controller.abort();
      expect(cancel).toHaveBeenCalledTimes(1);
      if (action === "dispose") controller.dispose();
      else expect(await controller.resetAgentUrl(url)).toBe(true);
      failure.reject(new Error("late rejection"));
      await Promise.resolve();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(controller.canCancel()).toBe(false);
      expect(controller.getState().messages).toEqual([]);
      release.resolve({ stopReason: "endTurn" });
      expect((await turn).turnEnd.stopReason).toBe("endTurn");
    } finally {
      release.resolve({ stopReason: "endTurn" });
      controller.dispose();
      sender.dispose();
      server.stop(true);
    }
  });
}

test("PortalDebugClient rejects prompts for sessions it did not create", async () => {
  const client = new PortalDebugClient({ baseUrl });
  try {
    await expect(
      collectAsyncIterable(
        client.invokePrompt({
          sessionId: "missing",
          prompt: "hello",
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toThrow("unknown session missing");
  } finally {
    client.dispose();
  }
});

test("ChatSessionController initializes details and creates a session", async () => {
  const states: string[] = [];
  const controller = new ChatSessionController({
    url: "http://agent.local",
    clientUuid: "debug-client",
    client: {
      details: async () => ({ description: "test agent" }),
      createSession: async () => "session-1",
      invokePrompt: async function* () {},
    },
  });
  const unsubscribe = controller.subscribe((state) => {
    states.push(state.status);
  });

  await controller.initialize();
  unsubscribe();

  expect(controller.getState()).toMatchObject({
    description: "test agent",
    sessionId: "session-1",
    status: "ready",
    isConnecting: false,
  });
  expect(states).toContain("loading agent details");
  expect(states).toContain("creating session");
});

test("ChatSessionController appends prompts and merges response chunks", async () => {
  const invokes: InvokePromptOptions[] = [];
  const controller = new ChatSessionController({
    url: "http://agent.local",
    clientUuid: "debug-client",
    client: {
      details: async () => ({ description: "test agent" }),
      createSession: async () => "session-1",
      invokePrompt: async function* (options) {
        invokes.push(options);
        yield { messageId: "reply", text: "hel" };
        yield { messageId: "reply", text: "hello" };
      },
    },
  });

  await controller.initialize();
  expect(await controller.submitPrompt(" hello ")).toBe(true);

  expect(controller.getState().messages).toMatchObject([
    { role: "user", text: "hello" },
    { role: "assistant", text: "hello" },
  ]);
  expect(invokes[0]).toMatchObject({
    sessionId: "session-1",
    prompt: "hello",
  });
  expect(controller.getState()).toMatchObject({
    isStreaming: false,
    status: "ready",
  });
});

test("ChatSessionController records invoke errors and remains usable", async () => {
  const controller = new ChatSessionController({
    url: "http://agent.local",
    clientUuid: "debug-client",
    client: {
      details: async () => ({ description: "test agent" }),
      createSession: async () => "session-1",
      invokePrompt: async function* () {
        yield { messageId: "reply", text: "partial" };
        throw new Error("boom");
      },
    },
  });

  await controller.initialize();
  expect(await controller.submitPrompt("hello")).toBe(false);

  expect(controller.getState().messages).toMatchObject([
    { role: "user", text: "hello" },
    { role: "assistant", text: "partial" },
    { role: "error", text: "invoke failed: boom" },
  ]);
  expect(controller.getState()).toMatchObject({
    isStreaming: false,
    status: "ready",
  });
  expect(controller.canSubmitPrompt()).toBe(true);
});

test("ChatSessionController resets agent URL with a new session and empty transcript", async () => {
  const createdUrls: string[] = [];
  const invokes: InvokePromptOptions[] = [];
  const disposed: number[] = [];
  const controller = new ChatSessionController({
    url: "http://agent.local/one",
    clientUuid: "debug-client",
    clientFactory: (url) => {
      createdUrls.push(url);
      const index = createdUrls.length;
      return {
        details: async () => ({ description: `agent ${index}` }),
        createSession: async () => `session-${index}`,
        invokePrompt: async function* (options) {
          invokes.push(options);
          yield { messageId: "reply", text: `reply-${index}` };
        },
        dispose: () => disposed.push(index),
      };
    },
  });

  await controller.initialize();
  await controller.submitPrompt("first");

  expect(controller.getState().messages).toHaveLength(2);

  const accepted = await controller.resetAgentUrl(" http://agent.local/two ");

  expect(accepted).toBe(true);
  expect(createdUrls).toEqual([
    "http://agent.local/one",
    "http://agent.local/two",
  ]);
  expect(disposed).toEqual([1]);
  expect(controller.getState()).toMatchObject({
    url: "http://agent.local/two",
    description: "agent 2",
    sessionId: "session-2",
    status: "ready",
    isConnecting: false,
    isStreaming: false,
    messages: [],
  });

  await controller.submitPrompt("second");

  expect(invokes[1]).toMatchObject({
    sessionId: "session-2",
    prompt: "second",
  });
});

test("ChatSessionController rejects invalid reset URLs without clearing current chat", async () => {
  const controller = new ChatSessionController({
    url: "http://agent.local",
    clientUuid: "debug-client",
    clientFactory: () => ({
      details: async () => ({ description: "test agent" }),
      createSession: async () => "session-1",
      invokePrompt: async function* () {
        yield { messageId: "reply", text: "hello" };
      },
    }),
  });

  await controller.initialize();
  await controller.submitPrompt("hello");

  const before = controller.getState();
  const accepted = await controller.resetAgentUrl("not a url");
  const after = controller.getState();

  expect(accepted).toBe(false);
  expect(after.url).toBe(before.url);
  expect(after.description).toBe(before.description);
  expect(after.sessionId).toBe(before.sessionId);
  expect(after.messages.slice(0, before.messages.length)).toEqual(
    before.messages,
  );
  expect(after.messages.at(-1)).toMatchObject({
    role: "error",
    text: expect.stringContaining("invalid agent URL"),
  });
  expect(after.status).toBe("invalid agent URL");
});

test("ChatSessionController aborts active invoke when resetting agent URL", async () => {
  const invokeStarted = createDeferred<void>();
  const invokeAborted = createDeferred<void>();
  let sawAbort = false;
  const controller = new ChatSessionController({
    url: "http://agent.local/one",
    clientUuid: "debug-client",
    clientFactory: (url) => ({
      details: async () => ({ description: url }),
      createSession: async () =>
        url.endsWith("/two") ? "session-2" : "session-1",
      invokePrompt: async function* (options) {
        options.signal?.addEventListener(
          "abort",
          () => {
            sawAbort = true;
            invokeAborted.resolve();
          },
          { once: true },
        );
        invokeStarted.resolve();
        await invokeAborted.promise;
        if (!options.signal?.aborted) {
          yield { messageId: "reply", text: "late" };
        }
      },
    }),
  });

  await controller.initialize();
  const prompt = controller.submitPrompt("hello");
  await invokeStarted.promise;

  expect(controller.getState()).toMatchObject({
    isStreaming: true,
    status: "agent is responding",
  });

  const accepted = await controller.resetAgentUrl("http://agent.local/two");
  await prompt;

  expect(accepted).toBe(true);
  expect(sawAbort).toBe(true);
  expect(controller.getState()).toMatchObject({
    url: "http://agent.local/two",
    sessionId: "session-2",
    status: "ready",
    isStreaming: false,
    messages: [],
  });
});

test("ChatSessionController ignores stale session creation after URL reset", async () => {
  const oldSession = createDeferred<string>();
  const controller = new ChatSessionController({
    url: "http://agent.local/old",
    clientUuid: "debug-client",
    clientFactory: (url) => {
      if (url.endsWith("/old")) {
        return {
          details: async () => ({ description: "old agent" }),
          createSession: () => oldSession.promise,
          invokePrompt: async function* () {},
        };
      }

      return {
        details: async () => ({ description: "new agent" }),
        createSession: async () => "new-session",
        invokePrompt: async function* () {},
      };
    },
  });

  const initial = controller.initialize();
  await Promise.resolve();

  expect(controller.getState()).toMatchObject({
    url: "http://agent.local/old",
    description: "old agent",
    status: "creating session",
    isConnecting: true,
  });

  await controller.resetAgentUrl("http://agent.local/new");
  oldSession.resolve("old-session");
  await initial;

  expect(controller.getState()).toMatchObject({
    url: "http://agent.local/new",
    description: "new agent",
    sessionId: "new-session",
    status: "ready",
    isConnecting: false,
  });
});

/**
 * Collects all chunks from an async iterable.
 */
async function collectAsyncIterable<T>(
  iterable: AsyncIterable<T>,
): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) {
    values.push(value);
  }
  return values;
}

/**
 * Creates a promise whose completion is controlled by the test.
 */
function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, reject, resolve };
}

test("replay keeps one tool row across a block and closes interrupted calls", async () => {
  const call = { toolName: "bash", toolCallId: "c", turnId: "t" };
  const events: EventPayload[] = [
    { ...call, type: "toolCall", status: "pending" },
    { type: "blocked", blockId: "b", kind: "approval", toolCallId: "c" },
    { type: "turnEnd", turnId: "t", stopReason: "blocked" },
    { type: "unblocked", blockId: "b", kind: "approval", outcome: "denied" },
    { ...call, turnId: "next", type: "toolCall", status: "inProgress" },
    { type: "turnEnd", turnId: "next", stopReason: "cancelled" },
  ];
  const controller = new ChatSessionController({
    url: baseUrl,
    clientUuid: "reader",
    resume: {
      sessionId: "s",
      events: events.map((payload, i) => ({
        payload,
        sessionId: "s",
        sequence: i + 1,
        createdAt: new Date(1000 * (i + 1)).toISOString(),
      })),
    },
    client: {
      details: async () => ({}),
      createSession: async () => "s",
      attachSession: async () => {},
      invokePrompt: async function* () {},
    },
  });
  try {
    await controller.initialize();
    expect(
      controller
        .getState()
        .messages.flatMap((m) =>
          m.tool ? [[m.tool.number, m.tool.status, m.tool.end]] : [],
        ),
    ).toEqual([
      [1, "denied", 4000],
      [2, "cancelled", 6000],
    ]);
  } finally {
    controller.dispose();
  }
});

test("agent URLs cannot hide Portal paths in a query or fragment", () => {
  for (const url of [
    "https://example.org/?token=x",
    "https://example.org/#x",
    "file:///tmp/agent",
  ])
    expect(() => normalizeAgentUrl(url)).toThrow("Portal URL");
});

// Node 22.0.0, which `engines.node` allows, has no `URL.parse`.
test("agent URLs parse on a runtime without URL.parse", () => {
  const parse = Object.getOwnPropertyDescriptor(URL, "parse");
  if (!parse) throw new Error("this runtime has no URL.parse to remove");
  Reflect.deleteProperty(URL, "parse");
  try {
    expect(parseAgentUrl("http://localhost:8082/debug").href).toBe(
      "http://localhost:8082/debug",
    );
    expect(() => parseAgentUrl("not a url")).toThrow("Portal URL");
  } finally {
    Object.defineProperty(URL, "parse", parse);
  }
});

test("a bearer-protected agent cannot redirect the token to another path", async () => {
  const paths: string[] = [];
  const redirect = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      paths.push(url.pathname);
      if (url.pathname === "/other") return new Response("unexpected");
      return Response.redirect(new URL("/other", url).href);
    },
  });
  const client = new PortalDebugClient({
    baseUrl: redirect.url.origin,
    bearerToken: "test-token",
  });
  try {
    await expect(client.details()).rejects.toThrow();
    expect(paths).toEqual(["/portal.v1/"]);
  } finally {
    client.dispose();
    redirect.stop(true);
  }
});
