// Conformance suite for portal.v1 servers.
//
// Runs black-box checks against any base URL and returns a structured report.
// Checks that need a long-running or feature-specific turn use configurable
// prompt hints (defaults match the fixture agent's command language); servers
// whose prompts can't express a hint can set it to undefined to skip that
// check — skipped checks are reported, never silently dropped.

import { isValidSessionId } from "./auth.ts";
import { canonicalDigest, commandFromEventPayload } from "./checkpoint.ts";
import {
  AgentClient,
  type AgentClientOptions,
  type AgentSession,
} from "./client.ts";
import { idTimestampMs, newTimeOrderedId } from "./ids.ts";
import { parseSseStream } from "./sse.ts";
import {
  type AgentEvent,
  isDurable,
  type JsonValue,
  PortalError,
  PROTOCOL_PATH,
  type RequestEvent,
} from "./types.ts";
import {
  isJsonObject,
  parseAgentEvent,
  parseJsonText,
  parseProtocolErrorBody,
} from "./wire.ts";

export interface ConformanceOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  bearerToken?: string;
  /** Prompt producing a multi-delta streamed reply. */
  streamPrompt?: string;
  /** Prompt producing a turn long enough to cancel/steer/subscribe into. */
  longPrompt?: string;
  /** Prompt producing tool-call events, or undefined to skip. */
  toolPrompt?: string | undefined;
  /** Prompt producing an elicitation request, or undefined to skip. */
  elicitPrompt?: string | undefined;
  /** Prompt producing stopReason "declined", or undefined to skip. */
  declinePrompt?: string | undefined;
  /** Prompt producing turnEnd artifacts, or undefined to skip. */
  artifactPrompt?: string | undefined;
  /** Prompt producing thinking (reasoning) deltas, or undefined to skip. */
  thinkingPrompt?: string | undefined;
  /** Prompt installing a scene; checked only when the card advertises scene.v1. */
  scenePrompt?: string | undefined;
  /** Harness-defined scene input name and data used by the scene check. */
  sceneCommand?: { name: string; data: JsonValue };
}

/** Thrown inside a check to record it as skipped, with the reason. */
class SkipCheck extends Error {
  override readonly name = "SkipCheck";
}

export interface ConformanceResult {
  name: string;
  status: "pass" | "fail" | "skip";
  detail?: string;
  /** True for a skip caused by a capability the card does not advertise. A
   * runner that requires full coverage can permit these and no other skip. */
  capabilityGated?: boolean;
}

export interface ConformanceReport {
  passed: number;
  failed: number;
  skipped: number;
  results: ConformanceResult[];
}

interface ResolvedConformanceHints {
  streamPrompt: string;
  longPrompt: string;
  toolPrompt: string | undefined;
  elicitPrompt: string | undefined;
  declinePrompt: string | undefined;
  artifactPrompt: string | undefined;
  thinkingPrompt: string | undefined;
}

function expect(condition: boolean, detail: string): void {
  if (!condition) throw new Error(detail);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolveWait) => setTimeout(resolveWait, ms));

/** Applies prompt-hint defaults; an explicitly undefined hint skips its check. */
function resolveHints(options: ConformanceOptions): ResolvedConformanceHints {
  return {
    streamPrompt: options.streamPrompt ?? "echo conformance",
    longPrompt: options.longPrompt ?? "slow",
    toolPrompt: "toolPrompt" in options ? options.toolPrompt : "tool weather",
    elicitPrompt: "elicitPrompt" in options ? options.elicitPrompt : "ask",
    declinePrompt:
      "declinePrompt" in options ? options.declinePrompt : "decline",
    artifactPrompt:
      "artifactPrompt" in options ? options.artifactPrompt : "artifact",
    thinkingPrompt:
      "thinkingPrompt" in options ? options.thinkingPrompt : "think",
  };
}

/** Groups transient textDelta text by (messageId, contentIndex), asserting
 * transience along the way — the spec's per-block assembly rule. */
function assembleDeltaGroups(events: AgentEvent[]): Map<string, string> {
  const groups = new Map<string, string>();
  for (const e of events) {
    if (e.payload.type !== "textDelta") continue;
    expect(!isDurable(e), "textDelta events must be transient (unsequenced)");
    const key = `${e.payload.messageId} ${e.payload.contentIndex}`;
    groups.set(key, (groups.get(key) ?? "") + e.payload.text);
  }
  return groups;
}

/** Asserts each delta group equals its index's text block in that message's
 * messageEnd content, consuming matched groups from the map. */
function expectGroupsMatchMessageEnds(
  events: AgentEvent[],
  groups: Map<string, string>,
): void {
  for (const e of events) {
    if (e.payload.type !== "messageEnd") continue;
    const { messageId, content } = e.payload;
    for (const [key, assembled] of groups) {
      const [mid, indexRaw] = key.split(" ");
      if (mid !== messageId) continue;
      const block = content[Number(indexRaw)];
      expect(
        block !== undefined &&
          block.type === "text" &&
          block.text === assembled,
        `deltas for ${messageId}[${indexRaw}] assemble to "${assembled}" but messageEnd content disagrees`,
      );
      groups.delete(key);
    }
  }
}

/** Groups transient thinkingDelta text by messageId, asserting transience —
 * the reasoning half of the losslessness rule. */
function assembleThinkingDeltas(events: AgentEvent[]): Map<string, string> {
  const groups = new Map<string, string>();
  for (const e of events) {
    if (e.payload.type !== "thinkingDelta") continue;
    expect(
      !isDurable(e),
      "thinkingDelta events must be transient (unsequenced)",
    );
    const { messageId, text } = e.payload;
    groups.set(messageId, (groups.get(messageId) ?? "") + text);
  }
  return groups;
}

/** Asserts each reasoning message has exactly one durable thinkingEnd whose
 * text equals its assembled deltas and whose messageEnd is the very next
 * durable event, consuming matched messages from the map. */
function expectThinkingEndsMatch(
  events: AgentEvent[],
  assembled: Map<string, string>,
): void {
  const seen = new Set<string>();
  for (const [index, e] of events.entries()) {
    if (e.payload.type !== "thinkingEnd") continue;
    if (!isDurable(e)) {
      throw new Error("thinkingEnd events must be durable (sequenced)");
    }
    const { messageId, text } = e.payload;
    expect(!seen.has(messageId), `message ${messageId} has two thinkingEnds`);
    seen.add(messageId);
    const expected = assembled.get(messageId);
    expect(
      expected !== undefined,
      `thinkingEnd for ${messageId} has no thinkingDelta events`,
    );
    expect(
      text === expected,
      `thinking deltas for ${messageId} assemble to "${expected}" but thinkingEnd disagrees`,
    );
    const next = events.slice(index + 1).find(isDurable);
    expect(
      next !== undefined &&
        next.payload.type === "messageEnd" &&
        next.payload.messageId === messageId &&
        next.sequence === e.sequence + 1,
      `thinkingEnd for ${messageId} is not immediately followed by its messageEnd`,
    );
    assembled.delete(messageId);
  }
}

/** Parses one SSE data field as a complete Portal event. */
function parseConformanceEvent(data: string): AgentEvent {
  const value = parseJsonText(data);
  const event = value === undefined ? undefined : parseAgentEvent(value);
  if (event === undefined) {
    throw new Error("conformance subscription event is malformed");
  }
  return event;
}

/** Narrows an already parsed protocol event to an elicitation request. */
function isRequestAgentEvent(
  event: AgentEvent,
): event is AgentEvent & { payload: RequestEvent } {
  return event.payload.type === "request";
}

/** Reads SSE frames from a subscription response into events until `until`
 * returns true or the timeout cancels the stream. */
async function collectSseEvents(
  response: Response,
  opts: { timeoutMs: number; until: (event: AgentEvent) => boolean },
): Promise<AgentEvent[]> {
  const collected: AgentEvent[] = [];
  const body = response.body;
  if (!response.ok || body === null) return collected;
  const timer = setTimeout(() => {
    body.cancel().catch(() => {});
  }, opts.timeoutMs);
  try {
    for await (const frame of parseSseStream(body)) {
      if (frame.data.length === 0) continue;
      const event = parseConformanceEvent(frame.data);
      collected.push(event);
      if (opts.until(event)) break;
    }
  } catch {
    // stream cancelled by the timeout — the caller asserts on what arrived
  } finally {
    clearTimeout(timer);
  }
  return collected;
}

/** Collects every event of one prompt turn (durable and transient). */
async function runTurn(
  session: AgentSession,
  prompt: string,
): Promise<{ events: AgentEvent[]; text: string }> {
  const events: AgentEvent[] = [];
  const generator = session.prompt(prompt);
  for (;;) {
    const next = await generator.next();
    if (next.done) return { events, text: next.value.text };
    events.push(next.value);
  }
}

/** Waits for a durable scene turn to finish without assuming response timing. */
async function waitForSceneTurn(
  session: AgentSession,
  turnId: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (
    !session.log.some(
      (event) =>
        event.payload.type === "turnEnd" && event.payload.turnId === turnId,
    )
  ) {
    if (Date.now() >= deadline) throw new Error("scene turn did not finish");
    await sleep(10);
  }
}

/** Checks custom command sequencing and durable status through the public SDK. */
async function checkSceneTurn(
  session: AgentSession,
  prompt: string,
  input: { name: string; data: JsonValue },
): Promise<void> {
  await session.promptAndWait(prompt);
  const installation = [...session.log]
    .reverse()
    .find((event) => event.payload.type === "setScene");
  if (installation === undefined || installation.payload.type !== "setScene")
    throw new Error("scene prompt did not install a scene");
  const turnId = session.newTurnId();
  const commandId = session.newCommandId();
  const sceneId = installation.payload.sceneId;
  const ack = await session.custom(sceneId, input.name, input.data, {
    turnId,
    commandId,
  });
  await waitForSceneTurn(session, turnId);
  const events = session.log.filter(
    (event) => (event.sequence ?? 0) >= ack.sequence,
  );
  expect(
    events[0]?.payload.type === "echoCommand",
    "custom acceptance must echo first",
  );
  expect(
    events[1]?.payload.type === "turnStart",
    "custom echo must precede turnStart",
  );
  expect(
    events.at(-1)?.payload.type === "turnEnd",
    "custom cascade must finish with turnEnd",
  );
  expect(
    events.some((event) => event.payload.type === "custom"),
    "custom turn did not produce a durable scene update",
  );
  expect(
    (await session.commandStatus(commandId))?.sequence === ack.sequence,
    "custom command status changed",
  );
  const retry = await session.custom(sceneId, input.name, input.data, {
    turnId,
    commandId,
  });
  expect(
    retry.sequence === ack.sequence,
    "custom retry did not reuse its acknowledgement",
  );
  expect(
    session.log.filter((event) => event.commandId === commandId).length === 1,
    "custom retry duplicated its echo",
  );
  const rejected = await session.rejectScene(sceneId);
  expect(
    rejected.sequence > ack.sequence,
    "scene rejection was not recorded durably",
  );
}

export async function runConformance(
  options: ConformanceOptions,
): Promise<ConformanceReport> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const clientOpts: AgentClientOptions = {
    baseUrl: options.baseUrl,
    fetch: fetchImpl,
  };
  if (options.bearerToken !== undefined) {
    clientOpts.bearerToken = options.bearerToken;
  }
  const {
    streamPrompt,
    longPrompt,
    toolPrompt,
    elicitPrompt,
    declinePrompt,
    artifactPrompt,
    thinkingPrompt,
  } = resolveHints(options);

  const root = options.baseUrl.replace(/\/$/, "").endsWith(PROTOCOL_PATH)
    ? options.baseUrl.replace(/\/$/, "")
    : options.baseUrl.replace(/\/$/, "") + PROTOCOL_PATH;
  const authHeaders: Record<string, string> =
    options.bearerToken !== undefined
      ? { authorization: `Bearer ${options.bearerToken}` }
      : {};

  const results: ConformanceResult[] = [];
  const sessions: AgentSession[] = [];

  const check = async (
    name: string,
    run: () => Promise<void>,
  ): Promise<void> => {
    try {
      await run();
      results.push({ name, status: "pass" });
    } catch (error) {
      if (error instanceof SkipCheck) {
        results.push({ name, status: "skip", detail: error.message });
        return;
      }
      results.push({
        name,
        status: "fail",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const skip = (
    name: string,
    detail: string,
    capabilityGated = false,
  ): void => {
    const result: ConformanceResult = { name, status: "skip", detail };
    if (capabilityGated) result.capabilityGated = true;
    results.push(result);
  };
  /** Runs the check with its narrowed prompt hint, or records a skip. */
  const checkOrHint = (
    name: string,
    hint: string | undefined,
    run: (prompt: string) => Promise<void>,
  ): Promise<void> => {
    if (hint === undefined) {
      skip(name, "no prompt hint");
      return Promise.resolve();
    }
    return check(name, () => run(hint));
  };

  const client = new AgentClient(clientOpts);
  let supportsScenes = false;
  let timeOrderedIds = false;
  let cutSeeds = false;

  // The raw response, before the SDK reader: the reader builds the blocks
  // from the deprecated flat members when they are absent, so a check of the
  // parsed card cannot see a missing block. A current server writes both
  // blocks (Portal.md, "Agent card").
  await check(
    "card: the response has the agent and endpoint blocks",
    async () => {
      const response = await fetchImpl(root, { headers: authHeaders });
      const raw = parseJsonText(await response.text());
      expect(response.ok, `status ${response.status}`);
      expect(isJsonObject(raw), "the card is not a JSON object");
      expect(
        isJsonObject(raw) && isJsonObject(raw.agent),
        "the agent block is missing",
      );
      expect(
        isJsonObject(raw) && isJsonObject(raw.endpoint),
        "the endpoint block is missing",
      );
    },
  );

  await check(
    "card: served at protocol root with required fields",
    async () => {
      const card = await client.card();
      const { sessions } = card.endpoint;
      supportsScenes = card.agent.features?.includes("scene.v1") ?? false;
      timeOrderedIds = sessions.timeOrderedIds === true;
      cutSeeds = sessions.cutSeeds === true && timeOrderedIds;
      expect(card.protocol === "portal.v1", `protocol is ${card.protocol}`);
      expect(card.agent.name.length > 0, "agent.name missing");
      expect(
        sessions.hydration === "none" || sessions.hydration === "events",
        `endpoint.sessions.hydration is ${String(sessions.hydration)}`,
      );
    },
  );

  await check("card: trailing-slash and bare path are equivalent", async () => {
    const bare = await fetchImpl(root, { headers: authHeaders });
    const slash = await fetchImpl(`${root}/`, { headers: authHeaders });
    expect(bare.ok && slash.ok, `bare=${bare.status} slash=${slash.status}`);
  });

  await check("session: create returns 201 with lastSequence 0", async () => {
    const session = await client.createSession();
    sessions.push(session);
    expect(session.state.lastSequence === 0, "fresh session lastSequence != 0");
    expect(!session.state.isStreaming, "fresh session isStreaming");
  });

  await check(
    "session: a percent-encoded ID is 404, not decoded to a session",
    async () => {
      const session = await client.createSession();
      sessions.push(session);
      expect(isValidSessionId(session.id), `allocated ${session.id}`);
      const first = session.id.charCodeAt(0).toString(16);
      const encoded = `%${first}${session.id.slice(1)}`;
      const response = await fetchImpl(`${root}/sessions/${encoded}/events`, {
        headers: authHeaders,
      });
      await response.body?.cancel();
      expect(response.status === 404, `status ${response.status}`);
    },
  );

  // One shared session drives the cascade-shaped checks.
  const session = await client.createSession();
  sessions.push(session);
  await session.connect();

  let echoSequence = 0;
  await check(
    "turn: prompt cascade is ordered and contiguously sequenced",
    async () => {
      const { events, text } = await runTurn(session, streamPrompt);
      const durables = events.filter(isDurable);
      const types = durables.map((e) => e.payload.type);
      expect(
        types[0] === "echoCommand",
        `first durable is ${types[0]}, want prompt echo`,
      );
      expect(types[1] === "turnStart", `second durable is ${types[1]}`);
      expect(types.at(-1) === "turnEnd", `last durable is ${types.at(-1)}`);
      const first = durables[0];
      expect(first !== undefined, "no durable events");
      if (first) echoSequence = first.sequence;
      for (let i = 1; i < durables.length; i += 1) {
        const prev = durables[i - 1];
        const cur = durables[i];
        expect(
          prev !== undefined &&
            cur !== undefined &&
            cur.sequence === prev.sequence + 1,
          "durable sequences are not contiguous",
        );
      }
      expect(text.length > 0, "turn produced no visible text");
    },
  );

  await check(
    "losslessness: deltas assemble to messageEnd content",
    async () => {
      const { events } = await runTurn(session, streamPrompt);
      const groups = assembleDeltaGroups(events);
      expect(groups.size > 0, "stream prompt produced no textDelta events");
      expectGroupsMatchMessageEnds(events, groups);
      expect(
        groups.size === 0,
        "textDelta events referenced a message/index with no matching messageEnd content",
      );
    },
  );

  await checkOrHint(
    "losslessness: thinking deltas assemble to a durable thinkingEnd before messageEnd",
    thinkingPrompt,
    async (prompt) => {
      const { events } = await runTurn(session, prompt);
      const assembled = assembleThinkingDeltas(events);
      expect(
        assembled.size > 0,
        "thinking prompt produced no thinkingDelta events",
      );
      expectThinkingEndsMatch(events, assembled);
      expect(
        assembled.size === 0,
        "thinkingDelta events referenced a message with no thinkingEnd",
      );
    },
  );

  await check("idempotency: duplicate command replays the ack", async () => {
    const commandId = session.newCommandId();
    const turnId = session.newTurnId();
    const payload = {
      type: "prompt" as const,
      turnId,
      content: [{ type: "text" as const, text: streamPrompt }],
    };
    const before = session.lastSequence;
    const first = await session.sendCommand(payload, commandId);
    // Wait for the turn to finish so the duplicate can't hit turn-in-progress.
    while (session.state.isStreaming || session.lastSequence <= before + 1) {
      await sleep(20);
      if (session.lastSequence > before + 3) break;
    }
    await sleep(150);
    const second = await session.sendCommand(payload, commandId);
    expect(
      second.sequence === first.sequence,
      `duplicate ack sequence ${second.sequence} != original ${first.sequence}`,
    );
  });

  await check(
    "idempotency: command status reports exact acceptance",
    async () => {
      const commandId = session.newCommandId();
      const turnId = session.newTurnId();
      expect(
        (await session.commandStatus(commandId)) === null,
        "unknown command unexpectedly had an ack",
      );
      const ack = await session.sendCommand(
        {
          type: "prompt",
          turnId,
          content: [{ type: "text", text: streamPrompt }],
        },
        commandId,
      );
      const status = await session.commandStatus(commandId);
      expect(
        status?.sequence === ack.sequence,
        `command status sequence ${String(status?.sequence)} != ack ${ack.sequence}`,
      );
      const deadline = Date.now() + 5_000;
      while (
        !session.log.some(
          (event) =>
            event.payload.type === "turnEnd" && event.payload.turnId === turnId,
        ) &&
        Date.now() < deadline
      ) {
        await sleep(20);
      }
    },
  );

  if (timeOrderedIds) {
    await check(
      "ids: a future-stamped first receipt is refused with the server's time",
      async () => {
        const future = newTimeOrderedId(Date.now() + 24 * 60 * 60 * 1000);
        let refusal: unknown;
        try {
          await session.sendCommand(
            {
              type: "prompt",
              turnId: session.newTurnId(),
              content: [{ type: "text", text: streamPrompt }],
            },
            future,
          );
        } catch (error) {
          refusal = error;
        }
        expect(
          refusal instanceof PortalError &&
            refusal.status === 400 &&
            refusal.code === "invalid-command",
          `expected 400 invalid-command, got ${String(refusal)}`,
        );
        expect(
          refusal instanceof PortalError &&
            Number.isFinite(Date.parse(refusal.serverTime ?? "")),
          "serverTime is missing or not RFC 3339",
        );
        expect(
          (await session.commandStatus(future)) === null,
          "future-stamped command entered the acceptance ledger",
        );
      },
    );
  } else {
    skip(
      "ids: a future-stamped first receipt is refused with the server's time",
      "the card does not set timeOrderedIds",
      true,
    );
  }

  await check("commands: an expired first delivery is refused", async () => {
    const commandId = session.newCommandId();
    try {
      await session.sendCommand(
        {
          type: "prompt",
          turnId: session.newTurnId(),
          content: [{ type: "text", text: streamPrompt }],
        },
        commandId,
        new Date(0).toISOString(),
      );
      expect(false, "expired command was accepted");
    } catch (error) {
      expect(
        error instanceof PortalError && error.code === "command-expired",
        `expected command-expired, got ${String(error)}`,
      );
    }
    expect(
      (await session.commandStatus(commandId)) === null,
      "expired command entered the acceptance ledger",
    );
  });

  await check(
    "idempotency: same commandId with different payload conflicts",
    async () => {
      const commandId = session.newCommandId();
      await session.sendCommand(
        {
          type: "prompt",
          turnId: session.newTurnId(),
          content: [{ type: "text", text: streamPrompt }],
        },
        commandId,
      );
      await sleep(200);
      try {
        await session.sendCommand(
          {
            type: "prompt",
            turnId: session.newTurnId(),
            content: [{ type: "text", text: "different" }],
          },
          commandId,
        );
        expect(false, "conflicting reuse was accepted");
      } catch (error) {
        expect(
          error instanceof PortalError && error.code === "idempotency-conflict",
          `expected idempotency-conflict, got ${String(error)}`,
        );
      }
    },
  );

  await check(
    "turns: second prompt during an active turn is refused",
    async () => {
      const generator = session.prompt(longPrompt);
      await generator.next(); // wait until the cascade starts
      try {
        await session.sendCommand({
          type: "prompt",
          turnId: session.newTurnId(),
          content: [{ type: "text", text: "nope" }],
        });
        expect(false, "concurrent prompt was accepted");
      } catch (error) {
        expect(
          error instanceof PortalError && error.code === "turn-in-progress",
          `expected turn-in-progress, got ${String(error)}`,
        );
      } finally {
        // Drain to completion so the session is idle for the next check.
        for (;;) {
          const next = await generator.next();
          if (next.done) break;
        }
      }
    },
  );

  await check(
    "cancel: cancelling an active turn yields turnEnd cancelled",
    async () => {
      const turnId = session.newTurnId();
      const generator = session.prompt(longPrompt, { turnId });
      await generator.next();
      await session.cancel(turnId);
      let stopReason = "";
      for (;;) {
        const next = await generator.next();
        if (next.done) {
          stopReason = next.value.turnEnd.stopReason;
          break;
        }
      }
      expect(
        stopReason === "cancelled",
        `stopReason ${stopReason}, want cancelled`,
      );
    },
  );

  await check(
    "steer: steering an idle session is refused turn-not-active",
    async () => {
      try {
        await session.steer(session.newTurnId(), "go left");
        expect(false, "steer on idle session was accepted");
      } catch (error) {
        expect(
          error instanceof PortalError && error.code === "turn-not-active",
          `expected turn-not-active, got ${String(error)}`,
        );
      }
    },
  );

  await check(
    "steer: steering an active turn is acknowledged and echoed",
    async () => {
      const turnId = session.newTurnId();
      const generator = session.prompt(longPrompt, { turnId });
      await generator.next();
      const ack = await session.steer(turnId, "mention pandas");
      expect(ack.sequence > 0, "steer ack carries no echo sequence");
      let sawEcho = false;
      for (;;) {
        const next = await generator.next();
        if (next.done) break;
        if (commandFromEventPayload(next.value.payload)?.type === "steer")
          sawEcho = true;
      }
      expect(sawEcho, "steer echo event never appeared in the turn cascade");
    },
  );

  await check(
    "multi-device: a second subscriber sees this client's input echo",
    async () => {
      const observer = await client.resumeSession(session.id);
      const seen: AgentEvent[] = [];
      const unsubscribe = observer.onEvent((e) => seen.push(e));
      try {
        await observer.connect();
        await runTurn(session, streamPrompt);
        const deadline = Date.now() + 2000;
        while (
          Date.now() < deadline &&
          !seen.some(
            (e) => commandFromEventPayload(e.payload)?.type === "prompt",
          )
        ) {
          await sleep(20);
        }
        expect(
          seen.some(
            (e) => commandFromEventPayload(e.payload)?.type === "prompt",
          ),
          "second subscriber never received the input echo (multi-device sync)",
        );
      } finally {
        unsubscribe();
        observer.dispose();
      }
    },
  );

  await check(
    "resume: replay after cursor returns exactly the later durables",
    async () => {
      const expected = session.log.filter(
        (e) => (e.sequence ?? 0) > echoSequence,
      );
      const url = `${root}/sessions/${encodeURIComponent(session.id)}/events?after=${echoSequence}`;
      const response = await fetchImpl(url, {
        headers: { ...authHeaders, accept: "text/event-stream" },
      });
      expect(response.ok, `subscribe failed: ${response.status}`);
      let durableCount = 0;
      const collected = await collectSseEvents(response, {
        timeoutMs: 500,
        until: (event) => {
          if (isDurable(event)) durableCount += 1;
          return durableCount >= expected.length;
        },
      });
      const replayed = collected.filter(isDurable);
      expect(
        replayed.length === expected.length &&
          replayed.every((e, i) => e.sequence === expected[i]?.sequence),
        `replayed ${replayed.length} durables, expected ${expected.length}`,
      );
    },
  );

  await check(
    "resume: fresh subscribe gets a snapshot, not history",
    async () => {
      const response = await fetchImpl(
        `${root}/sessions/${encodeURIComponent(session.id)}/events`,
        { headers: { ...authHeaders, accept: "text/event-stream" } },
      );
      expect(
        response.ok && response.body !== null,
        `subscribe failed: ${response.status}`,
      );
      if (response.body) {
        for await (const frame of parseSseStream(response.body)) {
          if (frame.data.length === 0) continue;
          const event = parseConformanceEvent(frame.data);
          expect(
            event.payload.type === "sessionState" && !isDurable(event),
            `first frame is ${event.payload.type} (durable=${isDurable(event)}), want un-sequenced snapshot`,
          );
          expect(
            event.payload.type === "sessionState" &&
              event.payload.state.lastSequence === session.lastSequence,
            "snapshot lastSequence disagrees with client cursor",
          );
          break;
        }
      }
    },
  );

  await check(
    "resume: stale cursor fails with 409 cursor-out-of-range",
    async () => {
      const response = await fetchImpl(
        `${root}/sessions/${encodeURIComponent(session.id)}/events?after=999999`,
        { headers: { ...authHeaders, accept: "text/event-stream" } },
      );
      expect(response.status === 409, `status ${response.status}, want 409`);
      const value = parseJsonText(await response.text());
      const body =
        value === undefined ? undefined : parseProtocolErrorBody(value);
      expect(
        body?.error.code === "cursor-out-of-range",
        `code ${body?.error.code}, want cursor-out-of-range`,
      );
    },
  );

  if (cutSeeds) {
    await check(
      "resume: a cut seed restores from an SDK codec checkpoint",
      async () => {
        // One completed turn, then a checkpoint over it whose data is in the
        // SDK codec. The cut seed carries only the checkpoint.
        const id = newTimeOrderedId();
        // The covered IDs are a second old, so the floor is always below the
        // IDs the new turn makes: an ID in the floor's millisecond counts as
        // covered.
        const covered = Date.now() - 1000;
        const commandId = newTimeOrderedId(covered);
        const turnId = newTimeOrderedId(covered);
        const sourceDigest = canonicalDigest("conformance cut seed source");
        const checkpoint: AgentEvent = {
          sessionId: id,
          sequence: 3,
          payload: {
            type: "checkpoint",
            checkpointId: newTimeOrderedId(),
            throughSequence: 2,
            summary: "The person said hello and the agent answered.",
            sourceDigest,
            data: JSON.stringify({
              codec: "portal.checkpoint.v1",
              sourceDigest,
              engine: {
                idFloor: idTimestampMs(turnId) ?? 1,
                pendingRejections: [],
              },
            }),
          },
        };
        // The checkpoint is in the SDK codec. An agent whose restore hook
        // keeps its own format may refuse it; that is valid (Portal.md,
        // "Cut seeds" does not make the codec part of the protocol).
        const resumed = await client
          .resumeSession(id, [checkpoint], {
            coveredPrefix: "omitted",
            lastSequence: 3,
          })
          .catch((error: Error) => {
            if (
              error instanceof PortalError &&
              error.code === "hydration-insufficient"
            )
              throw new SkipCheck(
                "the agent refused an SDK codec checkpoint; its restore hook uses its own format",
              );
            throw error;
          });
        sessions.push(resumed);
        expect(resumed.state.lastSequence === 3, "cut seed lost its mark");
        let refusal: unknown;
        try {
          await resumed.sendCommand(
            {
              type: "prompt",
              turnId,
              content: [{ type: "text", text: streamPrompt }],
            },
            commandId,
          );
        } catch (error) {
          refusal = error;
        }
        expect(
          refusal instanceof PortalError && refusal.code === "command-expired",
          `a covered command was not refused: ${String(refusal)}`,
        );
        await resumed.connect();
        const { events } = await runTurn(resumed, streamPrompt);
        expect(
          events.some((event) => event.payload.type === "turnEnd"),
          "a new turn after the cut seed did not end",
        );
      },
    );
  } else {
    skip(
      "resume: a cut seed restores from an SDK codec checkpoint",
      "the card does not set cutSeeds",
      true,
    );
  }

  await check(
    "catch-up: mid-turn subscribe delivers a buffer snapshot",
    async () => {
      const turnId = session.newTurnId();
      const generator = session.prompt(longPrompt, { turnId });
      await generator.next();
      await sleep(100);
      const response = await fetchImpl(
        `${root}/sessions/${encodeURIComponent(session.id)}/events?after=${session.lastSequence}`,
        { headers: { ...authHeaders, accept: "text/event-stream" } },
      );
      const collected = await collectSseEvents(response, {
        timeoutMs: 800,
        until: (event) =>
          event.payload.type === "catchUp" || event.payload.type === "turnEnd",
      });
      for (;;) {
        const next = await generator.next();
        if (next.done) break;
      }
      const catchUp = collected.find((e) => e.payload.type === "catchUp");
      expect(
        catchUp !== undefined && !isDurable(catchUp),
        "no un-sequenced catchUp event on mid-turn subscribe",
      );
    },
  );

  await checkOrHint(
    "tools: status transitions with complete input",
    toolPrompt,
    async (prompt) => {
      const { events } = await runTurn(session, prompt);
      const calls = events.filter((e) => e.payload.type === "toolCall");
      expect(
        calls.length >= 2,
        `saw ${calls.length} toolCall events, want >= 2`,
      );
      const first = calls[0];
      expect(
        first !== undefined &&
          first.payload.type === "toolCall" &&
          first.payload.status === "pending" &&
          first.payload.input !== undefined,
        "first toolCall event must be pending with complete input",
      );
      const last = calls.at(-1);
      expect(
        last !== undefined &&
          last.payload.type === "toolCall" &&
          ["completed", "failed", "cancelled"].includes(last.payload.status),
        "tool call never reached a terminal status",
      );
    },
  );

  await checkOrHint(
    "elicitation: request/respond round trip",
    elicitPrompt,
    async (prompt) => {
      const generator = session.prompt(prompt);
      let answered = false;
      let stopReason = "";
      for (;;) {
        const next = await generator.next();
        if (next.done) {
          stopReason = next.value.turnEnd.stopReason;
          break;
        }
        const event = next.value;
        if (isRequestAgentEvent(event) && !answered) {
          answered = true;
          expect(
            event.correlationId !== undefined,
            "request event lacks correlationId",
          );
          await session.respond(event, { decision: "yes" });
        }
      }
      expect(answered, "no request event arrived");
      expect(
        stopReason === "endTurn",
        `stopReason ${stopReason} after respond`,
      );
    },
  );

  await checkOrHint(
    "turns: declined stop reason",
    declinePrompt,
    async (prompt) => {
      const outcome = await session.promptAndWait(prompt);
      expect(
        outcome.turnEnd.stopReason === "declined",
        `stopReason ${outcome.turnEnd.stopReason}, want declined`,
      );
    },
  );

  await checkOrHint(
    "turns: artifacts on turnEnd",
    artifactPrompt,
    async (prompt) => {
      const outcome = await session.promptAndWait(prompt);
      const artifacts = outcome.turnEnd.artifacts;
      expect(
        artifacts !== undefined && artifacts.length > 0,
        "turnEnd carries no artifacts",
      );
    },
  );

  await check(
    "hydration: PUT reconstitutes (events) or reattaches (none)",
    async () => {
      const card = await client.card();
      if (card.endpoint.sessions.hydration === "events") {
        const donor = await client.createSession();
        sessions.push(donor);
        donor.connect();
        await donor.promptAndWait(streamPrompt);
        const log = [...donor.log];
        const high = donor.lastSequence;
        donor.dispose();
        // The adopted counter is max(lastSequence, last event). This PUT
        // carries the log the agent may still hold, so it also covers the
        // same-log reattach path: the mark must be honoured there too.
        const marked = await client.resumeSession(donor.id, log, {
          lastSequence: high + 5,
        });
        sessions.push(marked);
        expect(
          marked.state.lastSequence === high + 5,
          `explicit lastSequence adopted as ${marked.state.lastSequence}, want ${high + 5}`,
        );
        marked.connect();
        const markedOutcome = await marked.promptAndWait(streamPrompt);
        expect(
          markedOutcome.turnEnd.stopReason === "endTurn",
          "post-mark turn failed",
        );
        expect(
          marked.log.some((e) => e.sequence === high + 6),
          "events after an explicit lastSequence do not continue from it",
        );
        // A stale, lower mark changes nothing (the agent's log has grown, so
        // this is the re-adopt path).
        const stale = await client.resumeSession(donor.id, log, {
          lastSequence: 1,
        });
        sessions.push(stale);
        expect(
          stale.state.lastSequence === high,
          `a lastSequence below the log was not ignored (got ${stale.state.lastSequence}, want ${high})`,
        );
        // Plain rehydration from the log, then a turn that continues it.
        const resumed = await client.resumeSession(donor.id, log);
        sessions.push(resumed);
        expect(
          resumed.state.lastSequence === high,
          `rehydrated lastSequence ${resumed.state.lastSequence}, want ${high}`,
        );
        resumed.connect();
        const outcome = await resumed.promptAndWait(streamPrompt);
        expect(
          outcome.turnEnd.stopReason === "endTurn",
          "post-hydration turn failed",
        );
        const next = resumed.log.find((e) => e.sequence === high + 1);
        expect(
          next !== undefined,
          "post-hydration sequences are not contiguous",
        );
      } else {
        const resumed = await client.resumeSession(session.id);
        expect(
          resumed.id === session.id,
          "reattach returned a different session",
        );
      }
    },
  );

  await check(
    "close: DELETE is idempotent; closed session is 404",
    async () => {
      const doomed = await client.createSession();
      const url = `${root}/sessions/${encodeURIComponent(doomed.id)}`;
      const first = await fetchImpl(url, {
        method: "DELETE",
        headers: authHeaders,
      });
      const second = await fetchImpl(url, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(
        first.status === 204 && second.status === 204,
        "DELETE not idempotent",
      );
      try {
        await doomed.promptAndWait("hello");
        expect(false, "command on closed session was accepted");
      } catch (error) {
        expect(
          error instanceof PortalError && error.code === "session-not-found",
          `expected session-not-found, got ${String(error)}`,
        );
      } finally {
        // Third DELETE via the client API — exercises close()'s idempotent
        // 204 path and tears the local subscription down.
        await doomed.close();
      }
    },
  );

  const sceneCheck =
    "scenes: custom turn ordering, retry, status, and rejection";
  if (!supportsScenes) {
    skip(sceneCheck, "scene.v1 capability not advertised", true);
  } else {
    await checkOrHint(
      sceneCheck,
      "scenePrompt" in options ? options.scenePrompt : "scene",
      async (prompt) => {
        const sceneSession = await client.createSession();
        sessions.push(sceneSession);
        await checkSceneTurn(
          sceneSession,
          prompt,
          options.sceneCommand ?? {
            name: "echo",
            data: { value: "conformance" },
          },
        );
      },
    );
  }

  for (const s of sessions) s.dispose();

  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skip").length;
  return { passed, failed, skipped, results };
}
