// Focused boundary tests for Portal JSON decoding.
//
// These tests use real Bun HTTP servers so the same text, JSON, and SSE
// boundaries run as they do for SDK consumers.

import { describe, expect, test } from "bun:test";
import { parseAgentCard } from "./card.ts";

import { AgentClient } from "./client.ts";
import { createAgentServer } from "./server.ts";
import type { JsonObject, JsonValue } from "./types.ts";
import {
  parseAgentEvent,
  parseCommandAck,
  parseCommandRequest,
  parseCreateSessionRequest,
  parseHydrateSessionRequest,
  parseJsonText,
  parseSessionState,
} from "./wire.ts";

/** Returns one server base URL without a trailing slash. */
function serverBaseUrl(server: Bun.Server<undefined>): string {
  return server.url.toString().replace(/\/$/, "");
}

describe("Portal wire boundaries", () => {
  test("the server rejects malformed command content before dispatch", async () => {
    let turns = 0;
    const agent = createAgentServer({
      name: "boundary-test",
      runTurn: async () => {
        turns += 1;
        return undefined;
      },
    });
    const server = Bun.serve({ port: 0, fetch: agent.fetch });
    try {
      const client = new AgentClient({ baseUrl: serverBaseUrl(server) });
      const session = await client.createSession();
      const response = await fetch(
        `${serverBaseUrl(server)}/portal.v1/sessions/${session.id}/commands`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            commandId: "bad-content",
            payload: {
              type: "prompt",
              turnId: "turn-1",
              content: [42],
            },
          }),
        },
      );

      expect(response.status).toBe(400);
      expect(await response.text()).toContain("invalid-command");
      expect(turns).toBe(0);
      await session.close();
    } finally {
      server.stop(true);
    }
  });

  test("the server rejects malformed adopted events", async () => {
    const agent = createAgentServer({
      name: "boundary-test",
      runTurn: async () => undefined,
    });
    const server = Bun.serve({ port: 0, fetch: agent.fetch });
    try {
      const response = await fetch(
        `${serverBaseUrl(server)}/portal.v1/sessions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            events: [
              {
                sessionId: "source",
                sequence: 1,
                payload: {
                  type: "messageEnd",
                  turnId: "turn-1",
                  messageId: "message-1",
                  content: [false],
                },
              },
            ],
          }),
        },
      );

      expect(response.status).toBe(400);
      expect(await response.text()).toContain("invalid-request");
    } finally {
      server.stop(true);
    }
  });

  test("the client rejects a malformed session response", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          sessionId: "session-1",
          hydration: "events",
          lastSequence: "not-a-number",
          isStreaming: false,
        }),
    });
    try {
      const client = new AgentClient({ baseUrl: serverBaseUrl(server) });
      await expect(client.createSession()).rejects.toThrow(
        "session response is malformed",
      );
    } finally {
      server.stop(true);
    }
  });

  test("the event decoder rejects invalid nested optional fields", () => {
    const value = parseJsonText(
      JSON.stringify({
        sessionId: "session-1",
        sequence: 1,
        sender: { kind: "agent", handle: 7 },
        payload: { type: "turnStart", turnId: "turn-1" },
      }),
    );

    expect(value).toBeDefined();
    if (value === undefined) throw new Error("test JSON did not parse");
    expect(parseAgentEvent(value)).toBeUndefined();
  });

  test("the event decoder accepts a durable thinkingEnd and rejects one without text", () => {
    const payload = {
      type: "thinkingEnd" as const,
      turnId: "turn-1",
      messageId: "message-1",
      text: "why this tool",
    };
    expect(
      parseAgentEvent({ sessionId: "session-1", sequence: 4, payload }),
    ).toEqual({ sessionId: "session-1", sequence: 4, payload });
    const { text: _text, ...withoutText } = payload;
    expect(
      parseAgentEvent({
        sessionId: "session-1",
        sequence: 4,
        payload: withoutText,
      }),
    ).toBeUndefined();
  });

  test("adoption bodies carry an optional non-negative lastSequence", () => {
    expect(
      parseHydrateSessionRequest({ events: [], suppressOpening: true }),
    ).toEqual({ events: [], suppressOpening: true });
    expect(
      parseHydrateSessionRequest({ events: [], suppressOpening: false }),
    ).toEqual({ events: [], suppressOpening: false });
    expect(
      parseHydrateSessionRequest({ events: [], suppressOpening: "true" }),
    ).toBeUndefined();
    expect(parseHydrateSessionRequest({ events: [], lastSequence: 7 })).toEqual(
      { events: [], lastSequence: 7 },
    );
    expect(
      parseHydrateSessionRequest({ events: [], lastSequence: -1 }),
    ).toBeUndefined();
    expect(
      parseHydrateSessionRequest({ events: [], lastSequence: 1.5 }),
    ).toBeUndefined();
    expect(
      parseCreateSessionRequest({
        events: [
          {
            sessionId: "s",
            sequence: 1,
            payload: { type: "turnStart", turnId: "t1" },
          },
        ],
        lastSequence: 3,
      })?.lastSequence,
    ).toBe(3);
    expect(parseCreateSessionRequest({ lastSequence: "3" })).toBeUndefined();
  });

  test("protocol integer fields reject fractions and negative cursors", () => {
    expect(
      parseAgentEvent({
        sessionId: "session-1",
        sequence: 1.5,
        payload: { type: "turnStart", turnId: "turn-1" },
      }),
    ).toBeUndefined();
    expect(
      parseCommandAck({ commandId: "command-1", sequence: 2.5 }),
    ).toBeUndefined();
    expect(
      parseSessionState({
        sessionId: "session-1",
        hydration: "events",
        lastSequence: -1,
        isStreaming: false,
      }),
    ).toBeUndefined();
  });
});

test("optional structured event fields preserve valid values and reject malformed values", () => {
  const cases: JsonValue[] = [
    {
      type: "messageEnd",
      turnId: "t",
      messageId: "m",
      content: [
        {
          type: "resource",
          uri: "file:///result",
          mimeType: "text/plain",
          text: "result",
        },
      ],
    },
    {
      type: "turnEnd",
      turnId: "t",
      stopReason: "endTurn",
      usage: { inputTokens: 1, outputTokens: 2 },
    },
    {
      type: "errorEvent",
      code: "failed",
      message: "Failed",
      turnId: "t",
      recoverable: true,
    },
  ];
  for (const payload of cases)
    expect(
      parseJsonText(
        JSON.stringify(
          parseAgentEvent({ sessionId: "s", sequence: 1, payload })?.payload,
        ),
      ),
    ).toEqual(payload);
  expect(
    parseAgentEvent({
      sessionId: "s",
      sequence: 1,
      payload: {
        type: "errorEvent",
        code: "failed",
        message: "Failed",
        recoverable: "yes",
      },
    }),
  ).toBeUndefined();
});

test("discovery validates optional bundle and interface fields", () => {
  const card = {
    protocol: "portal.v1" as const,
    name: "test",
    hydration: "events" as const,
    otherInterfaces: [
      { protocol: "other", url: "https://example.test", version: "1" },
    ],
    bundle: {
      url: "https://example.test/agent",
      sha256: "hash",
      sizeBytes: 10,
      version: "1",
    },
  };
  expect(parseAgentCard(card)?.links).toEqual({
    otherInterfaces: card.otherInterfaces,
    bundle: {
      url: "https://example.test/agent",
      sha256: "hash",
      sizeBytes: 10,
    },
  });
  expect(
    parseAgentCard({ ...card, bundle: { url: "x", sizeBytes: -1 } }),
  ).toBeUndefined();
  expect(
    parseAgentCard({
      ...card,
      otherInterfaces: [{ protocol: "other", url: "x", version: 1 }],
    }),
  ).toBeUndefined();
});

test("malformed Unicode commands return protocol invalid-command", async () => {
  const agent = createAgentServer({
    name: "unicode-boundary",
    runTurn: async () => undefined,
  });
  const created = await agent.fetch(
    new Request("http://localhost/portal.v1/sessions", { method: "POST" }),
  );
  const state = parseSessionState(parseJsonText(await created.text()) ?? null);
  if (state === undefined) throw new Error("session creation failed");
  const result = await agent.fetch(
    new Request(
      `http://localhost/portal.v1/sessions/${state.sessionId}/commands`,
      {
        method: "POST",
        body: JSON.stringify({
          commandId: "c",
          payload: {
            type: "prompt",
            turnId: "t",
            content: [{ type: "text", text: "\ud800" }],
          },
        }),
      },
    ),
  );
  expect(result.status).toBe(400);
  expect(await result.text()).toContain("invalid-command");
});

test("session client identity keeps valid optional values and rejects malformed fields", () => {
  expect(
    parseCreateSessionRequest({
      clientInfo: { platform: "test", uuid: "client" },
    }),
  ).toEqual({ clientInfo: { platform: "test", uuid: "client" } });
  expect(
    parseCreateSessionRequest({ clientInfo: { platform: false } }),
  ).toBeUndefined();
  expect(
    parseCreateSessionRequest({ clientInfo: { uuid: null } }),
  ).toBeUndefined();
});

test("event decoding preserves nested sender extensions exactly", () => {
  const sender = {
    kind: "user",
    handle: "client",
    extension: { identity: "opaque", flags: [1, 2] },
  };
  const event = parseAgentEvent({
    sessionId: "s",
    sequence: 1,
    commandId: "c",
    sender,
    payload: { type: "echoCommand", command: { type: "cancel", turnId: "t" } },
  });
  expect(event?.sender).toEqual(sender);
});

test("scene outputs stay distinct from command echoes and require durable envelopes", () => {
  const payload = {
    type: "custom",
    sceneId: "scene",
    name: "update",
    data: null,
  };
  const event = { sessionId: "s", sequence: 1, payload };
  expect(parseAgentEvent(event)?.payload.type).toBe("custom");
  expect(parseAgentEvent({ ...event, commandId: "c" })).toBeUndefined();
  expect(parseAgentEvent({ ...event, sequence: 0 })).toBeUndefined();
  expect(
    parseAgentEvent({
      ...event,
      payload: {
        type: "sceneRejected",
        sceneId: "scene",
        reason: "user-declined",
      },
      commandId: "c",
    }),
  ).toBeUndefined();
  expect(
    parseCommandRequest({
      commandId: "c",
      payload: { ...payload, turnId: "turn" },
    })?.payload.type,
  ).toBe("custom");
  expect(parseCommandRequest({ commandId: "c", payload })).toBeUndefined();
  expect(
    parseCommandRequest({
      commandId: "c",
      payload: {
        type: "sceneRejected",
        sceneId: "scene",
        reason: "user-declined",
        turnId: "turn",
      },
    }),
  ).toBeUndefined();
});

test("scene views are exactly scene or chat, on setSceneView and on setScene", () => {
  const view = (value: string) => ({
    sessionId: "s",
    sequence: 2,
    payload: { type: "setSceneView", sceneId: "scene", view: value },
  });
  expect(parseAgentEvent(view("chat"))?.payload).toEqual({
    type: "setSceneView",
    sceneId: "scene",
    view: "chat",
  });
  expect(parseAgentEvent(view("scene"))?.payload.type).toBe("setSceneView");
  expect(parseAgentEvent(view("docked"))).toBeUndefined();
  expect(parseAgentEvent({ ...view("chat"), commandId: "c" })).toBeUndefined();
  const install = (value: string) => ({
    sessionId: "s",
    sequence: 1,
    payload: { type: "setScene", sceneId: "scene", html: "<p>", view: value },
  });
  const installed = parseAgentEvent(install("chat"))?.payload;
  expect(installed?.type === "setScene" && installed.view).toBe("chat");
  expect(parseAgentEvent(install(""))).toBeUndefined();
});

test("adopted scene command identities use the live ingress byte bound", () => {
  const commands: JsonObject[] = [
    { type: "custom", sceneId: "s", turnId: "t", name: "n", data: null },
    { type: "sceneRejected", sceneId: "s", reason: "user-declined" },
  ];
  for (const command of commands) {
    for (const commandId of ["x".repeat(129), "\ud800"]) {
      expect(
        parseAgentEvent({
          sessionId: "s",
          sequence: 1,
          commandId,
          payload: { type: "echoCommand", command },
        }),
      ).toBeUndefined();
    }
  }
});

test("commands are held to the content-block rules; events are not", () => {
  const command = (block: JsonValue): JsonValue => ({
    commandId: "c-blocks",
    payload: { type: "prompt", turnId: "t-blocks", content: [block] },
  });
  const accepted: JsonValue[] = [
    { type: "resource", uri: "file:///x" },
    { type: "resource", uri: "files:uploads/Q3%20Report.pdf" },
    { type: "html", html: "<p>x</p>", height: 120 },
    { type: "html", url: "https://snippets.example/s/abc" },
    { type: "html", html: "é".repeat(32 * 1024) },
  ];
  const refused: JsonValue[] = [
    // There is no image block: a command holds the closed block vocabulary.
    { type: "image", mimeType: "image/png", data: "AAA" },
    { type: "resource", uri: "" },
    { type: "resource", uri: "files://x" },
    { type: "resource", uri: "files:a/../b" },
    { type: "html", html: "" },
    { type: "html", url: "" },
    // 32,769 two-byte characters: under 64 KiB in UTF-16 units, over in UTF-8.
    { type: "html", html: "é".repeat(32 * 1024 + 1) },
  ];
  for (const block of accepted)
    expect(parseCommandRequest(command(block))).toBeDefined();
  for (const block of refused)
    expect(parseCommandRequest(command(block))).toBeUndefined();
  // A respond command's content is held to the same rules.
  expect(
    parseCommandRequest({
      commandId: "c-respond",
      payload: {
        type: "respond",
        correlationId: "r1",
        content: [{ type: "resource", uri: "" }],
      },
    }),
  ).toBeUndefined();
  // Agent output written before the rules still reads; a block of an
  // unknown type (an old image block) is dropped.
  const old = parseAgentEvent({
    sessionId: "s1",
    sequence: 4,
    payload: {
      type: "messageEnd",
      turnId: "t1",
      messageId: "m1",
      content: [
        { type: "image", mimeType: "image/png", data: "" },
        { type: "text", text: "hi" },
      ],
    },
  });
  expect(old?.payload).toEqual({
    type: "messageEnd",
    turnId: "t1",
    messageId: "m1",
    content: [{ type: "text", text: "hi" }],
  });
});

test("the server refuses a command whose content breaks the block rules", async () => {
  const agent = createAgentServer({
    name: "blocks",
    runTurn: async () => undefined,
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  try {
    const client = new AgentClient({ baseUrl: serverBaseUrl(server) });
    const session = await client.createSession();
    const response = await fetch(
      `${serverBaseUrl(server)}/portal.v1/sessions/${session.id}/commands`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commandId: "c-big-html",
          payload: {
            type: "prompt",
            turnId: "t-big-html",
            content: [{ type: "html", html: "x".repeat(64 * 1024 + 1) }],
          },
        }),
      },
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("invalid-command");
    await session.close();
  } finally {
    server.stop(true);
  }
});

test("a trigger sender and errorEvent details survive decoding", () => {
  const command = parseCommandRequest({
    commandId: "c-trigger",
    sender: { kind: "trigger", handle: "webhook:example" },
    payload: {
      type: "prompt",
      turnId: "t-trigger",
      content: [{ type: "text", text: "a webhook arrived" }],
    },
  });
  expect(command?.sender).toEqual({
    kind: "trigger",
    handle: "webhook:example",
  });
  const event = parseAgentEvent({
    sessionId: "s1",
    payload: {
      type: "errorEvent",
      code: "upstream-timeout",
      message: "the model did not answer",
      recoverable: true,
      turnId: "t1",
      details: { retryAfterMs: 1000 },
    },
  });
  expect(event?.payload).toEqual({
    type: "errorEvent",
    code: "upstream-timeout",
    message: "the model did not answer",
    recoverable: true,
    turnId: "t1",
    details: { retryAfterMs: 1000 },
  });
  expect(
    parseAgentEvent({
      sessionId: "s1",
      payload: { type: "errorEvent", code: "x", message: "y", details: [1] },
    }),
  ).toBeUndefined();
});

test("block events and recheck decode, and malformed ones are refused", () => {
  const blocked = parseAgentEvent({
    sessionId: "s1",
    sequence: 3,
    payload: {
      type: "blocked",
      blockId: "b1",
      kind: "approval",
      turnId: "t1",
      toolCallId: "k1",
      payload: { approvalId: "b1" },
    },
  });
  expect(blocked?.payload).toEqual({
    type: "blocked",
    blockId: "b1",
    kind: "approval",
    turnId: "t1",
    toolCallId: "k1",
    payload: { approvalId: "b1" },
  });
  const unblocked = parseAgentEvent({
    sessionId: "s1",
    sequence: 4,
    payload: {
      type: "unblocked",
      blockId: "b1",
      kind: "approval",
      outcome: "completed",
      toolCallId: "k1",
      toolName: "send_mail",
      result: {
        output: { text: "sent" },
        content: [{ type: "text", text: "sent" }],
        isError: false,
      },
    },
  });
  expect(unblocked?.payload).toEqual({
    type: "unblocked",
    blockId: "b1",
    kind: "approval",
    outcome: "completed",
    toolCallId: "k1",
    toolName: "send_mail",
    result: {
      output: { text: "sent" },
      content: [{ type: "text", text: "sent" }],
      isError: false,
    },
  });
  const badEvents: JsonObject[] = [
    { type: "blocked", blockId: "", kind: "approval" },
    { type: "blocked", blockId: "b1" },
    { type: "blocked", blockId: "b1", kind: "approval", payload: [1] },
    { type: "unblocked", blockId: "b1", kind: "approval" },
    { type: "unblocked", blockId: "b1", outcome: "completed" },
    {
      type: "unblocked",
      blockId: "b1",
      kind: "approval",
      outcome: "completed",
      result: { isError: "no" },
    },
  ];
  for (const payload of badEvents)
    expect(parseAgentEvent({ sessionId: "s1", sequence: 5, payload })).toBe(
      undefined,
    );
  expect(
    parseCommandRequest({
      commandId: "c-1",
      payload: { type: "recheck", blockId: "b1" },
    })?.payload,
  ).toEqual({ type: "recheck", blockId: "b1" });
  const badRechecks: JsonObject[] = [
    { type: "recheck" },
    { type: "recheck", blockId: "" },
    { type: "recheck", blockId: "b1", turnId: "t1" },
  ];
  for (const payload of badRechecks)
    expect(parseCommandRequest({ commandId: "c-2", payload })).toBe(undefined);
});
