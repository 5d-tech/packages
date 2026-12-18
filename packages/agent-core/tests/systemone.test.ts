// Unit tests for the SystemOne decision client: access comes only from the
// broker, one request carries the alias and the questions, answers are read
// defensively, and a fault carries the broker's message. No network: the
// fetcher is a function.

import { expect, test } from "bun:test";
import type { JsonValue } from "@portal-protocol/core/v1";
import {
  decide,
  type SystemOneRequest,
  systemOneAccessFrom,
} from "../src/systemone.ts";

const REQUEST: SystemOneRequest = {
  alias: "triage",
  state: "My payouts have failed for 3 days.",
  questions: {
    refund: { type: "noul", instructions: "Does the customer ask for money?" },
    team: {
      type: "choice",
      instructions: "Which team?",
      criteria: { billing: "Payments", technical: "Bugs" },
    },
    severity: {
      type: "score",
      instructions: "How severe?",
      criteria: ["Cosmetic", "Blocking"],
    },
  },
};

/** Options with a fetcher that answers `status` and `body` and records calls. */
function answering(status: number, body: JsonValue) {
  const seen: { url: string; auth: string | null; body: string }[] = [];
  return {
    seen,
    options: {
      signal: new AbortController().signal,
      timeoutMs: 1000,
      fetcher: async (url: string, init: RequestInit) => {
        seen.push({
          url,
          auth: new Headers(init.headers).get("authorization"),
          body: String(init.body),
        });
        return new Response(JSON.stringify(body), { status });
      },
    },
  };
}

test("SystemOne access exists only via the broker", () => {
  expect(
    systemOneAccessFrom({
      TOKENS_URL: "http://backend/api/tokens/v1/",
      AGRT_AUTH_TOKEN: "$MSB_AGRT_AUTH_TOKEN",
    }),
  ).toEqual({
    url: "http://backend/api/tokens/v1/systemone",
    bearer: "$MSB_AGRT_AUTH_TOKEN",
  });
  expect(systemOneAccessFrom({ OPENROUTER_API_KEY: "k" })).toBeUndefined();
});

test("decide without broker access says why instead of calling out", async () => {
  await expect(
    decide(undefined, REQUEST, answering(200, {}).options),
  ).rejects.toThrow(/only through the platform broker/);
});

test("one request carries the alias, state, and questions; answers are read", async () => {
  const { seen, options } = answering(200, {
    model: "jev-1.13.0",
    answers: {
      refund: { type: "noul", noul: 0.93 },
      team: {
        type: "choice",
        choice: "technical",
        probabilities: { billing: 0.1, technical: 0.9, bogus: "x" },
        confidence: 0.8,
      },
      severity: { type: "score", score: 1.4, probabilities: { "0": 0.3 } },
      broken: { type: "noul" },
      future: { type: "ranking", order: ["a"] },
    },
    usage: { input_tokens: 10, output_tokens: 2 },
  });
  const decision = await decide(
    { url: "http://backend/systemone", bearer: "secret" },
    REQUEST,
    options,
  );
  expect(seen).toHaveLength(1);
  expect(seen[0]?.url).toBe("http://backend/systemone");
  expect(seen[0]?.auth).toBe("Bearer secret");
  expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
    model: "triage",
    state: REQUEST.state,
    questions: REQUEST.questions,
  });
  expect(decision.model).toBe("jev-1.13.0");
  expect(decision.answers).toEqual({
    refund: { type: "noul", noul: 0.93 },
    team: {
      type: "choice",
      choice: "technical",
      probabilities: { billing: 0.1, technical: 0.9 },
      confidence: 0.8,
    },
    severity: {
      type: "score",
      score: 1.4,
      probabilities: { "0": 0.3 },
      confidence: undefined,
    },
  });
  // Unknown or malformed answers are dropped from `answers` but kept raw.
  expect(Object.keys(decision.raw.answers ?? {})).toContain("future");
});

test("a broker fault carries the broker's message, never the bearer", async () => {
  const { options } = answering(404, {
    error: {
      message: 'model alias "triage" did not resolve at launch',
      code: "model_alias_unavailable",
    },
  });
  const failure = decide(
    { url: "http://backend/systemone", bearer: "secret" },
    REQUEST,
    options,
  );
  await expect(failure).rejects.toThrow(
    'the SystemOne model answered HTTP 404: model alias "triage" did not resolve at launch',
  );
  await expect(failure).rejects.not.toThrow(/secret/);
  await expect(
    decide(
      { url: "http://backend/systemone", bearer: "secret" },
      REQUEST,
      answering(429, "busy").options,
    ),
  ).rejects.toThrow("the model service is rate limited right now");
});

test("a broker fault that names a field shows the field", async () => {
  const { options } = answering(400, {
    error: { message: "not a known question", param: "questions" },
  });
  await expect(
    decide(
      { url: "http://backend/systemone", bearer: "secret" },
      REQUEST,
      options,
    ),
  ).rejects.toThrow(
    "the SystemOne model answered HTTP 400 (field questions): not a known question",
  );
});

test("our own deadline is named when the broker stalls", async () => {
  await expect(
    decide({ url: "http://backend/systemone", bearer: "s" }, REQUEST, {
      signal: new AbortController().signal,
      timeoutMs: 20,
      fetcher: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(
              new DOMException("The operation timed out.", "TimeoutError"),
            ),
          );
        }),
    }),
  ).rejects.toThrow("the SystemOne model did not answer within 0.02 seconds");
});
