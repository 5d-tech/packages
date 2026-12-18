// Tests for the protocol root (Portal.md, "Protocol root"): a server mounted
// at the default path answers at `/portal.v1` and at the deprecated
// `/agentrpc.v1`, each with its own card `protocol`, and a client falls back
// to the deprecated root when the new one answers 404.

import { afterAll, describe, expect, test } from "bun:test";
import { bearerTokenFromEnv, resourceMatches } from "./auth.ts";
import { parseAgentCard } from "./card.ts";
import { AgentClient } from "./client.ts";
import { createFixtureAgent } from "./fixture.ts";
import { stubFetch } from "./test-fetch";
import {
  parseJsonText,
  parseProtocolErrorBody,
  parseSessionState,
} from "./wire.ts";

/** The response body read as JSON, or null when it is not JSON. */
async function bodyOf(response: Response) {
  return parseJsonText(await response.text()) ?? null;
}

const agent = createFixtureAgent();
const server = Bun.serve({ port: 0, fetch: agent.fetch });
const base = `http://localhost:${server.port}`;

/** A server from before the rename: it answers only at `/agentrpc.v1`. */
const oldServer = Bun.serve({
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/portal.v1")) {
      return new Response("not found", { status: 404 });
    }
    return agent.fetch(request);
  },
});
const oldBase = `http://localhost:${oldServer.port}`;

afterAll(() => {
  server.stop(true);
  oldServer.stop(true);
});

describe("server roots", () => {
  test("the card names portal.v1 at the new root", async () => {
    const card = parseAgentCard(
      await bodyOf(await fetch(`${base}/portal.v1/`)),
    );
    expect(card?.protocol).toBe("portal.v1");
  });

  test("the card names agentrpc.v1 at the deprecated root", async () => {
    const card = parseAgentCard(
      await bodyOf(await fetch(`${base}/agentrpc.v1/`)),
    );
    expect(card?.protocol).toBe("agentrpc.v1");
  });

  test("a session made at one root is the same session at the other", async () => {
    const created = await fetch(`${base}/agentrpc.v1/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(created.status).toBe(201);
    const state = parseSessionState(await bodyOf(created));
    expect(state).toBeDefined();
    // The session is known at the new root: an unknown command ID there is
    // `command-not-found`, not `session-not-found`.
    const loaded = await fetch(
      `${base}/portal.v1/sessions/${state?.sessionId}/commands/no-such-command`,
    );
    expect(loaded.status).toBe(404);
    const body = parseProtocolErrorBody(await bodyOf(loaded));
    expect(body?.error.code).toBe("command-not-found");
  });

  test("a custom basePath serves no deprecated root", async () => {
    const custom = createFixtureAgent({ basePath: "/agents/one" });
    const response = await custom.fetch(
      new Request("http://agent.test/agentrpc.v1/"),
    );
    expect(response.status).toBe(404);
  });
});

describe("client fallback", () => {
  test("a client uses the new root when it answers", async () => {
    const seen: string[] = [];
    const client = new AgentClient({
      baseUrl: base,
      fetch: stubFetch((input, init) => {
        seen.push(new URL(String(input)).pathname);
        return fetch(input, init);
      }),
    });
    const session = await client.createSession();
    expect(session.id).toBeTruthy();
    expect(seen.every((path) => path.startsWith("/portal.v1"))).toBe(true);
  });

  test("a client falls back to the deprecated root on a 404", async () => {
    const client = new AgentClient({ baseUrl: oldBase });
    const card = await client.card();
    expect(card.protocol).toBe("agentrpc.v1");
    const session = await client.createSession();
    const outcome = await session.promptAndWait("echo hello");
    expect(outcome.turnEnd.stopReason).toBe("endTurn");
    expect(outcome.text).toContain("hello");
    session.dispose();
  });

  test("a session request settles the root without a card call first", async () => {
    const client = new AgentClient({ baseUrl: oldBase });
    const session = await client.createSession();
    expect(session.id).toBeTruthy();
    session.dispose();
  });

  test("a base URL that names a root is used as given", async () => {
    const seen: string[] = [];
    const client = new AgentClient({
      baseUrl: `${oldBase}/agentrpc.v1`,
      fetch: stubFetch((input, init) => {
        seen.push(new URL(String(input)).pathname);
        return fetch(input, init);
      }),
    });
    await client.card();
    expect(seen).toEqual(["/agentrpc.v1/"]);
  });
});

describe("resource check", () => {
  test("accepts the new and the deprecated root of the same base", () => {
    expect(
      resourceMatches("https://a.test/x", "https://a.test/x/portal.v1"),
    ).toBe(true);
    expect(
      resourceMatches("https://a.test/x", "https://a.test/x/agentrpc.v1"),
    ).toBe(true);
    expect(
      resourceMatches("https://a.test/x", "https://a.test/y/agentrpc.v1"),
    ).toBe(false);
  });
});

describe("bearerTokenFromEnv", () => {
  test("reads the new name first", () => {
    expect(
      bearerTokenFromEnv({
        PORTAL_BEARER_TOKEN: "new",
        AGENTRPC_BEARER_TOKEN: "old",
      }),
    ).toBe("new");
  });

  test("falls back to the deprecated name, so the gate stays on", () => {
    expect(bearerTokenFromEnv({ AGENTRPC_BEARER_TOKEN: " old " })).toBe("old");
  });

  test("treats blank values as unset", () => {
    expect(
      bearerTokenFromEnv({
        PORTAL_BEARER_TOKEN: " ",
        AGENTRPC_BEARER_TOKEN: "",
      }),
    ).toBeUndefined();
  });
});
