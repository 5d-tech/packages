// The SystemOne call: typed decisions from a decision model (Jev from
// TypeSafe AI) through the platform Tokens broker's `POST /systemone`
// (axe/specs/ModelBroker.md). The agent names one of its `systemone` model
// aliases, gives the state as JSON, and asks named questions; each answer
// comes back with calibrated probabilities instead of prose.
//
// SystemOne models are served only through the broker: there is no direct
// mode on a developer's machine, so `systemOneAccessFrom` is undefined there
// and `decide` says so. Every field of the answer is read, never asserted.

import {
  type JsonObject,
  type JsonValue,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { isRecord, readNumber, readString } from "./json.ts";
import { brokerFault, type ModelFetcher } from "./model.ts";
import { picAccessFrom } from "./pic-env.ts";

/** Where the broker's SystemOne route is, and the bearer for it. */
export interface SystemOneAccess {
  url: string;
  bearer: string;
}

/** One question. `noul` is yes or no; `choice` picks one of the named
 * options (up to 255); `score` places the state on an ordered rubric (up to
 * 10 levels, lowest first). */
export type SystemOneQuestion =
  | { type: "noul"; instructions: string }
  | {
      type: "choice";
      instructions: string;
      /** Option name → what the option means. */
      criteria: Record<string, string>;
    }
  | {
      type: "score";
      instructions: string;
      /** The rubric levels, lowest first. */
      criteria: string[];
    };

/** Option or rubric level → its probability. */
export interface SystemOneProbabilities {
  [name: string]: number;
}

/** One answer, by question type. */
export type SystemOneAnswer =
  | { type: "noul" /** P(yes). */; noul: number }
  | {
      type: "choice";
      choice: string;
      probabilities: SystemOneProbabilities;
      confidence: number | undefined;
    }
  | {
      type: "score";
      /** The probability-weighted level, 0 = the first rubric level. */
      score: number;
      probabilities: SystemOneProbabilities;
      confidence: number | undefined;
    };

/** What one decision request produced. */
export interface SystemOneDecision {
  /** The upstream model version that answered. */
  model: string | undefined;
  /** Answers by question name. A question whose answer had an unknown shape
   * is left out; `raw` still has it. */
  answers: Record<string, SystemOneAnswer>;
  /** The whole response body, for fields this reader does not know. */
  raw: JsonObject;
}

/** One decision request. */
export interface SystemOneRequest {
  /** One of the agent's `systemone` model aliases (see agent.json). */
  alias: string;
  /** The situation to judge, including inline media in a top-level array. */
  state: JsonValue;
  questions: Record<string, SystemOneQuestion>;
}

/** How one decision request is sent. */
export interface SystemOneOptions {
  signal: AbortSignal;
  /** Our own deadline, so a stalled broker cannot stall the turn for Bun's
   * 300 s fetch default. */
  timeoutMs: number;
  fetcher?: ModelFetcher;
}

/**
 * Resolves SystemOne access from the environment: the broker's route when
 * PIC_TOKENS_URL and PIC_AUTH_TOKEN are set (a sandbox), else undefined. The
 * token is passed through as it is and never inspected or logged.
 */
export function systemOneAccessFrom(
  env: Record<string, string | undefined>,
): SystemOneAccess | undefined {
  const { tokensUrl, bearer } = picAccessFrom(env);
  if (!tokensUrl || !bearer) return undefined;
  return { url: `${tokensUrl.replace(/\/$/u, "")}/systemone`, bearer };
}

/**
 * Asks a SystemOne alias the request's questions and reads the answers. A
 * fault throws an Error whose message the user or the model can be told; it
 * carries the broker's error message (for example that the alias did not
 * resolve at launch) and never the bearer.
 */
export async function decide(
  access: SystemOneAccess | undefined,
  request: SystemOneRequest,
  options: SystemOneOptions,
): Promise<SystemOneDecision> {
  if (!access)
    throw new Error(
      "SystemOne models are served only through the platform broker, and PIC_TOKENS_URL and PIC_AUTH_TOKEN are not set",
    );
  const deadline = AbortSignal.timeout(options.timeoutMs);
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(access.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${access.bearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: request.alias,
        state: request.state,
        questions: request.questions,
      }),
      signal: AbortSignal.any([options.signal, deadline]),
    });
  } catch (error) {
    if (deadline.aborted && !options.signal.aborted)
      throw new Error(
        `the SystemOne model did not answer within ${options.timeoutMs / 1000} seconds`,
      );
    throw error;
  }
  const body = parseJsonText(await response.text());
  if (!response.ok)
    throw new Error(brokerFault("SystemOne", response.status, body).message);
  if (!isRecord(body))
    throw new Error(
      "the SystemOne model answered with a body that is not JSON",
    );
  return readDecision(body);
}

/** Reads a response body into a decision, keeping only well-formed answers. */
function readDecision(body: JsonObject): SystemOneDecision {
  const answers: Record<string, SystemOneAnswer> = {};
  if (isRecord(body.answers)) {
    for (const [name, value] of Object.entries(body.answers)) {
      const answer = readAnswer(value);
      if (answer) answers[name] = answer;
    }
  }
  return { model: readString(body.model), answers, raw: body };
}

/** Reads one answer, or undefined when its shape is not one we know. */
function readAnswer(value: JsonValue | undefined): SystemOneAnswer | undefined {
  if (!isRecord(value)) return undefined;
  const type = readString(value.type);
  if (type === "noul") {
    const noul = readNumber(value.noul);
    return noul === undefined ? undefined : { type, noul };
  }
  if (type === "choice") {
    const choice = readString(value.choice);
    return choice === undefined
      ? undefined
      : {
          type,
          choice,
          probabilities: readProbabilities(value.probabilities),
          confidence: readNumber(value.confidence),
        };
  }
  if (type === "score") {
    const score = readNumber(value.score);
    return score === undefined
      ? undefined
      : {
          type,
          score,
          probabilities: readProbabilities(value.probabilities),
          confidence: readNumber(value.confidence),
        };
  }
  return undefined;
}

/** Reads a name → probability map, dropping entries that are not numbers. */
function readProbabilities(
  value: JsonValue | undefined,
): SystemOneProbabilities {
  const probabilities: SystemOneProbabilities = {};
  if (!isRecord(value)) return probabilities;
  for (const [name, entry] of Object.entries(value)) {
    const probability = readNumber(entry);
    if (probability !== undefined) probabilities[name] = probability;
  }
  return probabilities;
}
