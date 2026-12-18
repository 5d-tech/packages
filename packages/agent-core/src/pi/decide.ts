// The `decide` tool: typed questions to one of the run's `systemone` model
// aliases (ModelBroker.md, "SystemOne"), answered with probabilities. The
// loop runs on an `llm` alias; this is how it reaches a decision model.
//
// The model writes questions as a list of { name, type, instructions } with
// `options` for a choice and `levels` for a score; they are sent keyed by
// name, with `criteria`. A list, an object keyed by name, or either as a JSON
// string is read the same way, and `question` or `instruction` stand in for
// `instructions`.

import { Type } from "@earendil-works/pi-ai";
import {
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type JsonObject,
  type JsonValue,
  parseJsonText,
} from "@portal-protocol/core/v1";
import { isRecord, readString } from "../json.ts";
import {
  decide,
  type SystemOneAccess,
  type SystemOneAnswer,
  type SystemOneQuestion,
  type SystemOneRequest,
} from "../systemone.ts";

/** The longest one decision may take. */
const DECIDE_TIMEOUT_MS = 60_000;

const DESCRIPTION =
  'Ask a fast decision model typed questions about a situation. It does not write text: it answers every question at once with calibrated probabilities. Question types: `noul` (yes/no; answer is P(yes)), `choice` (pick one option, up to 255), `score` (a level on a rubric, up to 10 levels). Use it to classify, route, or check something quickly; put everything the questions depend on in `state`. `questions` is a list; each item is { "name", "type", "instructions" }, plus "options" (a list of { "name", "description" }) for a choice, or "levels" (a list of strings, lowest first) for a score.';

/** The options of a choice: name → what it means. */
type ChoiceCriteria = Extract<
  SystemOneQuestion,
  { type: "choice" }
>["criteria"];

/** One `systemone` alias the tool may ask. */
export type DecisionAlias = {
  name: string;
  description?: string;
  capabilities?: readonly string[];
};

/** Reads one question; throws a message the model can act on. */
function questionFrom(name: string, value: JsonValue): SystemOneQuestion {
  if (!isRecord(value)) throw new Error(`question ${name} is not an object`);
  const instructions =
    readString(value.instructions) ??
    readString(value.question) ??
    readString(value.instruction);
  if (!instructions) throw new Error(`question ${name} has no instructions`);
  const criteriaText = readString(value.criteria);
  const raw =
    criteriaText === undefined ? value.criteria : parseJsonText(criteriaText);
  switch (value.type) {
    case "noul":
      return { type: "noul", instructions };
    case "choice": {
      const criteria: ChoiceCriteria = {};
      if (Array.isArray(value.options)) {
        for (const option of value.options) {
          const optionName = isRecord(option)
            ? readString(option.name)
            : undefined;
          if (optionName && isRecord(option))
            criteria[optionName] = readString(option.description) ?? "";
        }
      } else if (isRecord(raw)) {
        for (const [key, meaning] of Object.entries(raw))
          criteria[key] = readString(meaning) ?? "";
      }
      if (Object.keys(criteria).length === 0)
        throw new Error(`choice ${name} has no options`);
      return { type: "choice", instructions, criteria };
    }
    case "score": {
      const levels = Array.isArray(value.levels)
        ? value.levels
        : Array.isArray(raw)
          ? raw
          : [];
      const criteria = levels.flatMap((level) => readString(level) ?? []);
      if (criteria.length === 0) throw new Error(`score ${name} has no levels`);
      return { type: "score", instructions, criteria };
    }
    default:
      throw new Error(`question ${name} has no type noul, choice or score`);
  }
}

/** The questions keyed by name, from a list, an object, or JSON text. */
export function questionsFrom(
  value: JsonValue | undefined,
): SystemOneRequest["questions"] {
  const text = readString(value);
  const parsed = text === undefined ? value : parseJsonText(text);
  const questions: SystemOneRequest["questions"] = {};
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const name = isRecord(item) ? readString(item.name) : undefined;
      if (!name) throw new Error("every question needs a name");
      questions[name] = questionFrom(name, item);
    }
  } else if (isRecord(parsed)) {
    for (const [name, item] of Object.entries(parsed))
      questions[name] = questionFrom(name, item);
  } else throw new Error("questions must be a list of questions");
  if (Object.keys(questions).length === 0)
    throw new Error("ask at least one question");
  return questions;
}

/** One answer as a line for the model. */
function answerLine(name: string, answer: SystemOneAnswer): string {
  switch (answer.type) {
    case "noul":
      return `${name}: yes with p=${answer.noul.toFixed(2)}`;
    case "choice":
      return `${name}: ${answer.choice} (p=${(answer.probabilities[answer.choice] ?? 0).toFixed(2)})`;
    case "score":
      return `${name}: score ${answer.score.toFixed(2)}`;
  }
}

/** The `decide` tool for `aliases` (at least one). */
export function decideTool(
  access: SystemOneAccess | undefined,
  aliases: readonly DecisionAlias[],
): ToolDefinition {
  const only = aliases.length === 1 ? aliases[0] : undefined;
  const aliasNote = aliases
    .map(
      (alias) =>
        ` \`${alias.name}\`${alias.description ? `: ${alias.description}` : "."}`,
    )
    .join("");
  return defineTool({
    name: "decide",
    label: "Decide",
    description: only?.description
      ? `${DESCRIPTION} This model: ${only.description}`
      : DESCRIPTION,
    parameters: Type.Object({
      alias: Type.Optional(
        Type.Union(
          aliases.map((alias) => Type.Literal(alias.name)),
          {
            description: only
              ? "Leave it out: there is one decision model."
              : `Which decision model to ask.${aliasNote}`,
          },
        ),
      ),
      state: Type.Unknown({
        description:
          "JSON to judge. In an array, use strings for text and inline base64 parts for supported media (vision=image_url, audio_input=input_audio, video_input=video_url, file_input=file). Inputs by alias: " +
          aliases
            .map(
              (a) =>
                a.name +
                " (" +
                (a.capabilities?.join(", ") || "no media") +
                ")",
            )
            .join(", "),
      }),
      questions: Type.Unknown({
        description:
          "The questions. Each name is yours; its answer comes back under it.",
      }),
    }),
    async execute(_id, params, signal) {
      const args = parseJsonText(JSON.stringify(params));
      const record: JsonObject = isRecord(args) ? args : {};
      const alias = only?.name ?? readString(record.alias);
      if (!alias || !aliases.some((a) => a.name === alias))
        throw new Error(
          `alias must be one of ${aliases.map((a) => a.name).join(", ")}`,
        );
      const state = record.state;
      if (state === undefined) throw new Error("state is required");
      const decision = await decide(
        access,
        { alias, state, questions: questionsFrom(record.questions) },
        {
          signal: signal ?? AbortSignal.timeout(DECIDE_TIMEOUT_MS),
          timeoutMs: DECIDE_TIMEOUT_MS,
        },
      );
      const lines = Object.entries(decision.answers).map(([name, answer]) =>
        answerLine(name, answer),
      );
      const text = `${lines.join("\n")}\nanswers: ${JSON.stringify(decision.raw.answers ?? null)}`;
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}
