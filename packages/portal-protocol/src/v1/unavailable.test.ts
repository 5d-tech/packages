// Tests for the `503 unavailable` refusal (Portal.md, "Unavailable"): the
// client surfaces the code and the `Retry-After` delay on `PortalError`,
// and never retries `POST /sessions` on its own.

import { describe, expect, test } from "bun:test";
import { AgentClient, parseRetryAfterMs } from "./client.ts";
import { stubFetch } from "./test-fetch";
import { PortalError } from "./types.ts";

/** A fetch stub and the number of requests it has answered. */
interface CountingFetch {
  fetch: typeof fetch;
  calls: () => number;
}

/** A fetch stub that answers every request with `503 unavailable`, plus the
 * given headers, and counts the requests it saw. */
function unavailableFetch(headers: Record<string, string> = {}): CountingFetch {
  let count = 0;
  const fetchStub = stubFetch(() => {
    count += 1;
    return new Response(
      JSON.stringify({
        error: { code: "unavailable", message: "host is busy" },
      }),
      {
        status: 503,
        headers: { "content-type": "application/json", ...headers },
      },
    );
  });
  return { fetch: fetchStub, calls: () => count };
}

/** Runs `run` and returns the PortalError it rejects with. */
async function refusal<T>(run: () => Promise<T>): Promise<PortalError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof PortalError) return error;
    throw error;
  }
  throw new Error("expected a PortalError");
}

describe("parseRetryAfterMs", () => {
  const now = Date.parse("2026-10-22T12:00:00Z");

  test("reads delay-seconds", () => {
    expect(parseRetryAfterMs("10", now)).toBe(10_000);
    expect(parseRetryAfterMs(" 0 ", now)).toBe(0);
  });

  test("reads an HTTP-date relative to now", () => {
    expect(parseRetryAfterMs("Thu, 22 Oct 2026 12:00:30 GMT", now)).toBe(
      30_000,
    );
  });

  test("gives 0 for an HTTP-date in the past", () => {
    expect(parseRetryAfterMs("Thu, 22 Oct 2026 11:00:00 GMT", now)).toBe(0);
  });

  test("gives undefined when absent or unparsable", () => {
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
    expect(parseRetryAfterMs(undefined, now)).toBeUndefined();
    expect(parseRetryAfterMs("", now)).toBeUndefined();
    expect(parseRetryAfterMs("-1", now)).toBeUndefined();
    expect(parseRetryAfterMs("1.5", now)).toBeUndefined();
    expect(parseRetryAfterMs("soon", now)).toBeUndefined();
    expect(parseRetryAfterMs("99999999999999999999", now)).toBeUndefined();
  });
});

describe("portal.v1 503 unavailable", () => {
  test("createSession throws the typed refusal with retryAfterMs, once", async () => {
    const stub = unavailableFetch({ "retry-after": "10" });
    const client = new AgentClient({
      baseUrl: "http://agent.test/portal.v1",
      fetch: stub.fetch,
    });
    const error = await refusal(() => client.createSession());
    expect(error.status).toBe(503);
    expect(error.code).toBe("unavailable");
    expect(error.retryAfterMs).toBe(10_000);
    expect(stub.calls()).toBe(1);
  });

  test("retryAfterMs is undefined without a Retry-After header", async () => {
    const stub = unavailableFetch();
    const client = new AgentClient({
      baseUrl: "http://agent.test/portal.v1",
      fetch: stub.fetch,
    });
    const error = await refusal(() => client.createSession());
    expect(error.code).toBe("unavailable");
    expect(error.retryAfterMs).toBeUndefined();
  });

  test("resumeSession surfaces the refusal the same way", async () => {
    const stub = unavailableFetch({ "retry-after": "3" });
    const client = new AgentClient({
      baseUrl: "http://agent.test/portal.v1",
      fetch: stub.fetch,
    });
    const error = await refusal(() => client.resumeSession("s1"));
    expect(error.status).toBe(503);
    expect(error.code).toBe("unavailable");
    expect(error.retryAfterMs).toBe(3_000);
    expect(stub.calls()).toBe(1);
  });
});
