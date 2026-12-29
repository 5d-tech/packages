// The models a scene app calls, by alias: llm aliases for turns, workers and
// task completions, systemone aliases (Jev) for typed decisions. In a
// sandbox both go through the platform broker; on a developer's machine an
// llm alias goes to OpenRouter (its model from agent.json), and a decision
// either fails or, when asked for, is made by an llm stand-in.

import {
  type ChatMessage,
  decide,
  echoOf,
  firstChoice,
  isRecord,
  type ModelAliasTable,
  modelAccessFrom,
  pendingToolCalls,
  postChatCompletion,
  readString,
  type SystemOneQuestion,
  systemOneAccessFrom,
  withModelAlias,
} from "@5d-tech/agent-core";
import {
  type JsonObject,
  type JsonValue,
  parseJsonText,
} from "@portal-protocol/core/v1";
import type {
  ModelReply,
  Question,
  Questions,
  ReasoningEffort,
} from "./types.ts";

/** One answer as the loop holds it before it is typed. */
export type RawAnswer =
  | { noul: number }
  | {
      choice: string;
      probabilities: Record<string, number>;
      confidence: number | undefined;
    }
  | {
      score: number;
      probabilities: Record<string, number>;
      confidence: number | undefined;
    };

/** How the loop reaches models; tests pass their own. */
export type Models = {
  complete(
    alias: string,
    request: {
      messages: ChatMessage[];
      tools?: JsonObject[];
      signal: AbortSignal;
      reasoningEffort?: ReasoningEffort;
      maxTokens?: number;
    },
  ): Promise<ModelReply>;
  decide(
    alias: string,
    request: { state: JsonValue; questions: Questions; signal: AbortSignal },
  ): Promise<Record<string, RawAnswer>>;
};

export type EnvModelsOptions = {
  /** Direct mode: the model each llm alias stands for (from agent.json's
   * `recommended`). */
  aliases?: ModelAliasTable;
  /** Outside the broker, make decisions with this llm alias instead of
   * failing. Its answers are not calibrated: every probability is 1. */
  decideWith?: string;
};

const COMPLETION_TIMEOUT_MS = 120_000;
const DECISION_TIMEOUT_MS = 30_000;

/** The broker's question, from ours. */
const brokerQuestion = (question: Question): SystemOneQuestion =>
  question.type === "choice"
    ? {
        type: "choice",
        instructions: question.instructions,
        criteria: { ...question.criteria },
      }
    : question.type === "score"
      ? {
          type: "score",
          instructions: question.instructions,
          criteria: [...question.criteria],
        }
      : { type: "noul", instructions: question.instructions };

/** Models from the environment (see the file comment). */
export function envModels(
  env: Record<string, string | undefined>,
  options: EnvModelsOptions = {},
): Models {
  const access = modelAccessFrom(env, "default", options.aliases ?? {});
  const systemOne = systemOneAccessFrom(env);
  let warned = false;

  const complete: Models["complete"] = async (alias, request) => {
    if (!access)
      throw new Error(
        "there is no model here: set OPENROUTER_API_KEY, or run the agent where the platform broker is",
      );
    const body: JsonObject = { messages: request.messages };
    if (request.tools && request.tools.length > 0) body.tools = request.tools;
    if (request.reasoningEffort !== undefined)
      body.reasoning_effort = request.reasoningEffort;
    if (request.maxTokens !== undefined)
      body.max_completion_tokens = request.maxTokens;
    const target = withModelAlias(access, alias);
    const text = await postChatCompletion(target, body, {
      signal: request.signal,
      timeoutMs: COMPLETION_TIMEOUT_MS,
    }).catch((error: Error) => {
      if (request.signal?.aborted) throw error;
      // Where it went, never the token: the broker, or OpenRouter directly.
      const where = `${target.via === "broker" ? "the model broker" : "OpenRouter"} at ${new URL(target.completionsUrl).host}`;
      console.error(
        `scene-loop: model "${target.model}" via ${where} failed: ${error.message}`,
      );
      throw new Error(`could not reach ${where} (${error.message})`);
    });
    const choice = firstChoice(parseJsonText(text));
    if (!choice) throw new Error("the model sent no answer");
    return {
      text: readString(choice.message.content) ?? "",
      calls: pendingToolCalls(choice.message),
      echo: echoOf(choice.message),
    };
  };

  return {
    complete,
    decide: async (alias, request) => {
      if (systemOne) {
        const questions: Record<string, SystemOneQuestion> = {};
        for (const [name, question] of Object.entries(request.questions))
          questions[name] = brokerQuestion(question);
        const decision = await decide(
          systemOne,
          { alias, state: request.state, questions },
          { signal: request.signal, timeoutMs: DECISION_TIMEOUT_MS },
        );
        const answers: Record<string, RawAnswer> = {};
        for (const [name, answer] of Object.entries(decision.answers))
          answers[name] =
            answer.type === "noul"
              ? { noul: answer.noul }
              : answer.type === "choice"
                ? {
                    choice: answer.choice,
                    probabilities: answer.probabilities,
                    confidence: answer.confidence,
                  }
                : {
                    score: answer.score,
                    probabilities: answer.probabilities,
                    confidence: answer.confidence,
                  };
        return answers;
      }
      if (options.decideWith === undefined)
        throw new Error(
          `the decision model "${alias}" is served only through the platform broker`,
        );
      if (!warned) {
        warned = true;
        console.warn(
          `scene-loop: no decision model here; "${alias}" decisions are made by the llm alias "${options.decideWith}", uncalibrated`,
        );
      }
      return standIn(complete, options.decideWith, request);
    },
  };
}

/** A decision made by an llm: each answer certain, so a stand-in never
 * looks unsure. Good enough to try an app outside the broker. */
async function standIn(
  complete: Models["complete"],
  alias: string,
  request: { state: JsonValue; questions: Questions; signal: AbortSignal },
): Promise<Record<string, RawAnswer>> {
  const state = readString(request.state);
  if (state === undefined)
    throw new Error("structured decision state requires the SystemOne broker");
  const lines = Object.entries(request.questions).map(([name, question]) => {
    if (question.type === "noul")
      return `- "${name}": ${question.instructions} Answer "yes" or "no".`;
    const options =
      question.type === "choice"
        ? Object.entries(question.criteria).map(
            ([option, meaning]) => `"${option}" (${meaning})`,
          )
        : question.criteria.map((level) => `"${level}"`);
    return `- "${name}": ${question.instructions} Answer one of: ${options.join(", ")}.`;
  });
  const reply = await complete(alias, {
    signal: request.signal,
    messages: [
      {
        role: "system",
        content: `Answer each question about the input. Reply with one JSON object and nothing else: each question's name, and its answer as a string.\n${lines.join("\n")}`,
      },
      { role: "user", content: state },
    ],
  });
  const parsed = parseJsonText(stripFence(reply.text));
  const given = isRecord(parsed) ? parsed : {};
  const answers: Record<string, RawAnswer> = {};
  for (const [name, question] of Object.entries(request.questions)) {
    const said = readString(given[name]) ?? "";
    if (question.type === "noul") {
      answers[name] = { noul: said.toLowerCase().startsWith("y") ? 1 : 0 };
      continue;
    }
    if (question.type === "choice") {
      const options = Object.keys(question.criteria);
      const choice = options.includes(said) ? said : (options.at(-1) ?? said);
      answers[name] = {
        choice,
        probabilities: { [choice]: 1 },
        confidence: undefined,
      };
      continue;
    }
    const level = Math.max(0, question.criteria.indexOf(said));
    answers[name] = {
      score: level,
      probabilities: { [question.criteria[level] ?? said]: 1 },
      confidence: undefined,
    };
  }
  return answers;
}

/** A model's JSON without the Markdown fence some models put around it. */
export function stripFence(text: string): string {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/u.exec(text.trim());
  return fenced?.[1] ?? text.trim();
}

/** A JSON value from a model's text, or undefined. */
export function modelJson(text: string): JsonValue | undefined {
  return parseJsonText(stripFence(text));
}
