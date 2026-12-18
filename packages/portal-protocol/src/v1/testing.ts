// Runs the shared file vectors (portal/specs/file-session-vectors.json)
// against any agent, through its fetch handler: the SDK's own server in its
// tests, and an agent built on it (a scene-loop app, say) in theirs. Each
// case runs against a fresh agent whose card has files, as the vector file
// describes. A step whose answer is not the one the vector expects throws an
// Error that names the step.

import { newTimeOrderedId } from "./ids.ts";
import type { AgentServer } from "./server.ts";
import { parseSseStream } from "./sse.ts";
import type { AgentEvent, JsonObject, JsonValue } from "./types.ts";
import {
  isJsonObject,
  isJsonString,
  parseAgentEvent,
  parseCommandAck,
  parseFileList,
  parseJsonText,
  parseProtocolErrorBody,
} from "./wire.ts";

/** The protocol root of the agent under test. */
const ROOT = "http://agent/portal.v1";

/** The parts of an agent that the vectors use. */
export type VectorAgent = Pick<
  AgentServer,
  "fetch" | "publishFile" | "removeFile"
>;

/** One case of the vector file, as JSON imports it: its steps are read again
 * as plain JSON. */
export type FileSessionCase = { name: string; steps: readonly object[] };

/** The limits the vector file's agent has, for its card. */
export type FileSessionLimits = {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxPendingUploads?: number;
};

/** One step of a case, with every field that any step kind uses. */
interface Step {
  op: string;
  session: string;
  query?: string;
  contentType?: string;
  text?: string;
  payload?: JsonValue;
  path?: string;
  mimeType?: string;
  events?: JsonValue[];
  sha256?: string;
  range?: string;
  expect: StepExpectation;
}

/** What a step expects, as the vector file describes it. */
interface StepExpectation {
  status?: number;
  code?: string;
  body?: JsonValue;
  text?: string;
  contentRange?: string;
  paths?: string[];
  nextCursor?: boolean;
  events?: JsonValue[];
}

/** A string field of a vector object, or undefined. */
function textField(object: JsonObject, key: string): string | undefined {
  const value = object[key];
  return isJsonString(value) ? value : undefined;
}

/** An array field of a vector object, or undefined. */
function arrayField(object: JsonObject, key: string): JsonValue[] | undefined {
  const value = object[key];
  return Array.isArray(value) ? value : undefined;
}

/** Reads the `expect` of a step. */
function expectationOf(value: JsonValue | undefined): StepExpectation {
  if (value === undefined || !isJsonObject(value)) return {};
  const expectation: StepExpectation = {
    code: textField(value, "code"),
    body: value.body,
    text: textField(value, "text"),
    contentRange: textField(value, "contentRange"),
    paths: arrayField(value, "paths")?.filter(isJsonString),
    events: arrayField(value, "events"),
  };
  if (Number.isInteger(value.status)) expectation.status = Number(value.status);
  if (value.nextCursor === true || value.nextCursor === false)
    expectation.nextCursor = value.nextCursor;
  return expectation;
}

/** Reads one step of a case. */
function stepOf(value: JsonValue): Step {
  if (!isJsonObject(value)) throw new Error("a vector step is an object");
  return {
    op: textField(value, "op") ?? "",
    session: textField(value, "session") ?? "",
    query: textField(value, "query"),
    contentType: textField(value, "contentType"),
    text: textField(value, "text"),
    payload: value.payload,
    path: textField(value, "path"),
    mimeType: textField(value, "mimeType"),
    events: arrayField(value, "events"),
    sha256: textField(value, "sha256"),
    range: textField(value, "range"),
    expect: expectationOf(value.expect),
  };
}

/** True when `actual` holds every field that `expected` gives, recursively;
 * arrays must match item by item. */
function holds(
  actual: JsonValue | undefined,
  expected: JsonValue | undefined,
): boolean {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => holds(actual[index], item))
    );
  if (expected !== undefined && isJsonObject(expected))
    return (
      actual !== undefined &&
      isJsonObject(actual) &&
      Object.entries(expected).every(([key, value]) =>
        holds(actual[key], value),
      )
    );
  return actual === expected;
}

/** An event as plain JSON, for `holds`. */
function jsonOf(event: AgentEvent): JsonValue {
  return parseJsonText(JSON.stringify(event)) ?? null;
}

/** Throws unless `ok`, naming the step and what differed. */
function check(ok: boolean, step: Step, what: string): void {
  if (!ok) throw new Error(`step ${step.op} (${step.session}): ${what}`);
}

/** Runs the steps of one case against one agent. */
class CaseRun {
  readonly #agent: VectorAgent;
  /** The sessions that exist. */
  readonly #sessions = new Set<string>();

  constructor(agent: VectorAgent) {
    this.#agent = agent;
  }

  /** Creates the session of a step, empty, on its first use. */
  async #ensure(step: Step): Promise<void> {
    if (this.#sessions.has(step.session)) return;
    this.#sessions.add(step.session);
    if (step.op === "hydrate") return;
    const response = await this.#agent.fetch(
      new Request(`${ROOT}/sessions/${step.session}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events: [] }),
      }),
    );
    check(
      response.status === 200,
      step,
      `creating the session answered ${response.status}`,
    );
  }

  /** The durable events after `after`, up to `count` of them. */
  async #eventsAfter(
    session: string,
    after: number,
    count: number,
  ): Promise<AgentEvent[]> {
    const abort = new AbortController();
    const response = await this.#agent.fetch(
      new Request(`${ROOT}/sessions/${session}/events?after=${after}`, {
        signal: abort.signal,
      }),
    );
    const events: AgentEvent[] = [];
    if (response.body === null) return events;
    for await (const frame of parseSseStream(response.body)) {
      const value = parseJsonText(frame.data);
      const event =
        value === undefined
          ? undefined
          : parseAgentEvent(value, { stored: true });
      if (event?.sequence === undefined) continue;
      events.push(event);
      if (events.length === count) break;
    }
    abort.abort();
    return events;
  }

  /** Runs one step and checks its answer. */
  async run(step: Step): Promise<void> {
    await this.#ensure(step);
    if (step.op === "publish" || step.op === "remove") {
      await this.#agentStep(step);
      return;
    }
    const expectation = step.expect;
    const response = await this.#agent.fetch(this.#request(step));
    const text = await response.text();
    if (expectation.status !== undefined)
      check(
        response.status === expectation.status,
        step,
        `expected status ${expectation.status}, got ${response.status}`,
      );
    const json =
      response.headers.get("content-type") === "application/json"
        ? parseJsonText(text)
        : undefined;
    if (expectation.code !== undefined) {
      const code =
        json === undefined
          ? undefined
          : parseProtocolErrorBody(json)?.error.code;
      check(
        code === expectation.code,
        step,
        `expected error ${expectation.code}, got ${code ?? "none"}`,
      );
    }
    if (expectation.body !== undefined)
      check(holds(json, expectation.body), step, `unexpected body ${text}`);
    if (expectation.text !== undefined)
      check(text === expectation.text, step, `unexpected text ${text}`);
    if (expectation.contentRange !== undefined) {
      const range = response.headers.get("content-range");
      check(
        range === expectation.contentRange,
        step,
        `expected Content-Range ${expectation.contentRange}, got ${range}`,
      );
    }
    this.#checkList(step, json);
    const ack = json === undefined ? undefined : parseCommandAck(json);
    if (step.op === "command" && ack !== undefined)
      await this.#checkAppended(step, ack.sequence);
  }

  /** Runs an agent-side step (`publish` or `remove`) and checks its event. */
  async #agentStep(step: Step): Promise<void> {
    const event =
      step.op === "publish"
        ? await this.#agent.publishFile(
            step.session,
            step.path ?? "",
            new TextEncoder().encode(step.text ?? ""),
            step.mimeType,
          )
        : await this.#agent.removeFile(step.session, step.path ?? "");
    const expected = step.expect.events;
    if (expected !== undefined)
      check(
        holds([jsonOf(event)], expected),
        step,
        `unexpected event ${JSON.stringify(event)}`,
      );
  }

  /** Checks the paths and cursor of a list answer. */
  #checkList(step: Step, json: JsonValue | undefined): void {
    const { paths, nextCursor } = step.expect;
    if (paths === undefined && nextCursor === undefined) return;
    const list = json === undefined ? undefined : parseFileList(json);
    if (paths !== undefined) {
      const listed = list?.files.map((file) => file.path) ?? [];
      check(
        JSON.stringify(listed) === JSON.stringify(paths),
        step,
        `expected paths ${JSON.stringify(paths)}, got ${JSON.stringify(listed)}`,
      );
    }
    if (nextCursor !== undefined)
      check(
        (list?.nextCursor !== undefined) === nextCursor,
        step,
        `expected ${nextCursor ? "a" : "no"} next cursor`,
      );
  }

  /** Checks the events an accepted command appended, from its echo (at
   * sequence `echo`) on. */
  async #checkAppended(step: Step, echo: number): Promise<void> {
    const expected = step.expect.events ?? [];
    if (expected.length === 0) return;
    const appended = await this.#eventsAfter(
      step.session,
      echo - 1,
      expected.length,
    );
    check(
      holds(appended.map(jsonOf), expected),
      step,
      `unexpected events ${JSON.stringify(appended)}`,
    );
  }

  /** The HTTP request of a route step. */
  #request(step: Step): Request {
    const session = `${ROOT}/sessions/${step.session}`;
    const query = step.query ? `?${step.query}` : "";
    switch (step.op) {
      case "upload":
        return new Request(`${session}/files${query}`, {
          method: "POST",
          headers: { "content-type": step.contentType ?? "" },
          body: step.text ?? "",
        });
      case "command":
        return new Request(`${session}/commands`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            commandId: newTimeOrderedId(),
            payload: step.payload,
          }),
        });
      case "hydrate":
        return new Request(session, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ events: step.events }),
        });
      case "list":
        return new Request(`${session}/files${query}`);
      case "read": {
        const pin = step.sha256 === undefined ? "" : `?sha256=${step.sha256}`;
        const headers: Record<string, string> =
          step.range === undefined ? {} : { range: step.range };
        return new Request(`${session}/files/${step.path}${pin}${query}`, {
          headers,
        });
      }
      default:
        throw new Error(`unknown vector op ${step.op}`);
    }
  }
}

/**
 * Runs one case of the file vectors against `agent`, a fresh agent with
 * files whose limits are the vector file's `files`. Throws at the first step
 * whose answer differs from the vector.
 */
export async function runFileSessionCase(
  agent: VectorAgent,
  vectorCase: FileSessionCase,
): Promise<void> {
  const run = new CaseRun(agent);
  const steps = parseJsonText(JSON.stringify(vectorCase.steps));
  for (const step of Array.isArray(steps) ? steps : [])
    await run.run(stepOf(step));
}
