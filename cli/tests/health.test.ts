// Tests for the Portal card poller used by `aex run`. Uses an injected fetch and a
// local Bun.serve stub so no microsandbox daemon (or network) is needed.

import { expect, test } from "bun:test";
import { pollHealth } from "../src/cli/health";
import { stubFetch } from "./support/fetch";

test("pollHealth returns true once the Portal card answers", async () => {
  let calls = 0;
  // Fail twice, then succeed — exercises the retry path.
  const fakeFetch = stubFetch(async (input: string | URL | Request) => {
    calls += 1;
    expect(String(input)).toBe("http://agent.local/portal.v1/");
    return calls < 3
      ? new Response(null, { status: 503 })
      : Response.json({
          protocol: "portal.v1",
          name: "fixture",
          hydration: "events",
        });
  });

  const ok = await pollHealth("http://agent.local", {
    maxAttempts: 10,
    delayMs: 1,
    fetch: fakeFetch,
  });
  expect(ok).toBe(true);
  expect(calls).toBe(3);
});

test("pollHealth falls back to the deprecated root after a 404", async () => {
  const seen: string[] = [];
  const fakeFetch = stubFetch(async (input: string | URL | Request) => {
    seen.push(String(input));
    return String(input).endsWith("/agentrpc.v1/")
      ? Response.json({
          protocol: "agentrpc.v1",
          name: "fixture",
          hydration: "events",
        })
      : new Response(null, { status: 404 });
  });

  const ok = await pollHealth("http://agent.local", {
    maxAttempts: 1,
    delayMs: 1,
    fetch: fakeFetch,
  });
  expect(ok).toBe(true);
  expect(seen).toEqual([
    "http://agent.local/portal.v1/",
    "http://agent.local/agentrpc.v1/",
  ]);
});

test("pollHealth strips a trailing slash before appending the card path", async () => {
  const seen: string[] = [];
  const fakeFetch = stubFetch(async (input: string | URL | Request) => {
    seen.push(String(input));
    return Response.json({
      protocol: "portal.v1",
      name: "fixture",
      hydration: "events",
    });
  });

  await pollHealth("http://agent.local/", {
    maxAttempts: 1,
    delayMs: 1,
    fetch: fakeFetch,
  });
  expect(seen).toEqual(["http://agent.local/portal.v1/"]);
});

test("pollHealth returns false within budget when never healthy", async () => {
  let calls = 0;
  const fakeFetch = stubFetch(async () => {
    calls += 1;
    return new Response(null, { status: 503 });
  });

  const ok = await pollHealth("http://agent.local", {
    maxAttempts: 4,
    delayMs: 1,
    fetch: fakeFetch,
  });
  expect(ok).toBe(false);
  expect(calls).toBe(4);
});

test("pollHealth swallows fetch errors and keeps retrying", async () => {
  let calls = 0;
  const fakeFetch = stubFetch(async () => {
    calls += 1;
    if (calls < 2) {
      throw new Error("ECONNREFUSED");
    }
    return Response.json({
      protocol: "portal.v1",
      name: "fixture",
      hydration: "events",
    });
  });

  const ok = await pollHealth("http://agent.local", {
    maxAttempts: 5,
    delayMs: 1,
    fetch: fakeFetch,
  });
  expect(ok).toBe(true);
  expect(calls).toBe(2);
});

test("pollHealth works against a real Bun.serve stub", async () => {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      return new URL(req.url).pathname === "/portal.v1/"
        ? Response.json({
            protocol: "portal.v1",
            name: "fixture",
            hydration: "events",
          })
        : new Response("no", { status: 404 });
    },
  });
  try {
    const ok = await pollHealth(`http://localhost:${server.port}`, {
      maxAttempts: 5,
      delayMs: 1,
    });
    expect(ok).toBe(true);
  } finally {
    server.stop(true);
  }
});

test("pollHealth rejects incomplete Portal cards", async () => {
  for (const card of [
    { protocol: "portal.v1" },
    { protocol: "portal.v1", name: "" },
    { protocol: "portal.v1", name: "fixture" },
    { protocol: "portal.v1", name: "fixture", hydration: "other" },
    {
      protocol: "portal.v1",
      agent: { name: "" },
      endpoint: { sessions: { hydration: "events" } },
    },
    { protocol: "portal.v1", agent: { name: "fixture" }, endpoint: {} },
    { protocol: "portal.v1", endpoint: { sessions: { hydration: "events" } } },
  ]) {
    await expect(
      pollHealth("http://agent.local", {
        maxAttempts: 1,
        delayMs: 1,
        fetch: stubFetch(async () => Response.json(card)),
      }),
    ).resolves.toBe(false);
  }
});

test("pollHealth accepts the block card and a card with both shapes", async () => {
  const blocks = {
    protocol: "portal.v1",
    agent: { name: "fixture" },
    endpoint: { sessions: { hydration: "events" } },
  };
  for (const card of [
    blocks,
    { ...blocks, name: "fixture", hydration: "events" },
  ]) {
    await expect(
      pollHealth("http://agent.local", {
        maxAttempts: 1,
        delayMs: 1,
        fetch: stubFetch(async () => Response.json(card)),
      }),
    ).resolves.toBe(true);
  }
});
