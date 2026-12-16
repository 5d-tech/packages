// The model's ways back to the person, as Portal carries them:
//
// - `ask_user` raises a `request` of kind `question` (Portal.md,
//   "Elicitation") and waits for the `respond`. One call may ask several
//   questions, one after another: `respond` carries one answer per request,
//   so each answer stays its own fact in the log. Declining ends the ask;
//   the result names the questions that went unasked.
// - `decline` ends the turn with the stop reason `declined`: a formal refusal
//   the model chose, not a provider's `refusal`.
// - `attach_file` publishes a file from the session files folder and puts its
//   `files:` reference on `turnEnd.artifacts`, the turn's return value.
//
// Options of a question are a hint the client may show as buttons; the
// person can always answer in their own words.

import { basename } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import {
  type AgentToolResult,
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type Artifact,
  contentText,
  fileResource,
  formatFileReference,
  type JsonObject,
  type RequestAnswer,
} from "@portal-protocol/core/v1";
import { publishFromRoot } from "./file-tools.ts";
import type { SceneSlot } from "./scenes.ts";

/** The most questions one `ask_user` call may ask. */
export const MAX_ASK_QUESTIONS = 5;
/** The most answer choices one question may offer. */
export const MAX_ASK_OPTIONS = 8;
/** The most characters one answer choice may have. */
export const MAX_ASK_OPTION_CHARS = 60;
/** The most files one turn may attach. */
export const MAX_TURN_ARTIFACTS = 16;
/** The `decision` a client sends when the person declines to answer. */
const DECLINE_DECISION = "decline";

/** A tool result with one text for the model. */
function said(text: string, terminate = false): AgentToolResult<undefined> {
  const result: AgentToolResult<undefined> = {
    content: [{ type: "text", text }],
    details: undefined,
  };
  if (terminate) result.terminate = true;
  return result;
}

/** One question to put to the person. */
type Question = { question: string; options: string[] };

/** Checks one question's text and options; throws a message the model can
 * act on. Blank options are dropped, not refused. */
function questionFrom(question: string, options: readonly string[] = []) {
  const text = question.trim();
  if (!text) throw new Error("question must be a non-empty string");
  const choices = [
    ...new Set(options.map((o) => o.trim()).filter((o) => o !== "")),
  ];
  if (choices.length > MAX_ASK_OPTIONS)
    throw new Error(
      `${choices.length} options were given; offer at most ${MAX_ASK_OPTIONS}, or ask an open question`,
    );
  const long = choices.find((o) => o.length > MAX_ASK_OPTION_CHARS);
  if (long !== undefined)
    throw new Error(
      `the option "${long.slice(0, 20)}…" is longer than ${MAX_ASK_OPTION_CHARS} characters`,
    );
  return { question: text, options: choices };
}

/** What one answer reads as to the model. */
function answerOf(question: string, answer: RequestAnswer): JsonObject {
  const entry: JsonObject = { question };
  if (answer.decision !== undefined) entry.decision = answer.decision;
  const text = answer.content ? contentText(answer.content) : "";
  if (text) entry.answer = text;
  if (answer.decision === undefined && !text)
    entry.answer = "the person acknowledged without an answer";
  return entry;
}

/**
 * `ask_user` and `decline`, and with `filesRoot` (the session files folder)
 * also `attach_file`. The tools write through `slot`, the session's slot.
 */
export function interactionTools(
  slot: SceneSlot,
  filesRoot?: string,
): ToolDefinition[] {
  const askUser = defineTool({
    name: "ask_user",
    label: "Ask",
    description:
      "Ask the person something and wait for the answer, when you need a decision or facts only they have. Pass `question`, or `questions` for several you need together (asked one at a time). Give `options` for a choice among a few known answers; they may still answer in their own words, or decline, which ends the ask.",
    parameters: Type.Object({
      question: Type.Optional(Type.String()),
      options: Type.Optional(
        Type.Array(Type.String(), {
          description: `Short answer choices for \`question\`, at most ${MAX_ASK_OPTIONS}.`,
        }),
      ),
      questions: Type.Optional(
        Type.Array(
          Type.Object({
            question: Type.String(),
            options: Type.Optional(Type.Array(Type.String())),
          }),
          { description: `At most ${MAX_ASK_QUESTIONS}, asked in order.` },
        ),
      ),
    }),
    async execute(_id, params) {
      const turn = slot.activeTurn();
      // Every question is checked before the first is shown: one on the
      // person's screen cannot be taken back.
      let questions: Question[];
      if (params.question !== undefined && params.questions !== undefined)
        throw new Error("pass either question or questions, not both");
      if (params.question !== undefined)
        questions = [questionFrom(params.question, params.options)];
      else if (params.questions !== undefined) {
        if (params.questions.length === 0)
          throw new Error("questions is empty: ask at least one");
        if (params.questions.length > MAX_ASK_QUESTIONS)
          throw new Error(
            `${params.questions.length} questions were given; ask at most ${MAX_ASK_QUESTIONS} now, and the rest after`,
          );
        questions = params.questions.map((q) =>
          questionFrom(q.question, q.options),
        );
      } else throw new Error("question is required");

      const answers: JsonObject[] = [];
      for (const ask of questions) {
        const payload: JsonObject = { question: ask.question };
        if (ask.options.length > 0) payload.options = ask.options;
        let answer: RequestAnswer;
        try {
          answer = await turn.request("question", payload);
        } catch {
          // The turn ended while waiting: report what was answered.
          throw new Error(
            JSON.stringify({
              error: "the turn ended before the person answered",
              answers,
            }),
          );
        }
        answers.push(answerOf(ask.question, answer));
        // Declining the question in front of them is not consent to the rest.
        if (answer.decision === DECLINE_DECISION) break;
      }
      const result: JsonObject =
        questions.length === 1 ? { ...answers[0] } : { answers };
      delete result.question;
      const unasked = questions.length - answers.length;
      if (unasked > 0)
        result.note = `the person declined; the remaining ${unasked} question(s) were not asked`;
      return said(JSON.stringify(result));
    },
  });

  const decline = defineTool({
    name: "decline",
    label: "Decline",
    description:
      "Formally decline the current task when your instructions or policy require refusing it. State the reason. This ends the turn as declined.",
    parameters: Type.Object({
      reason: Type.Optional(Type.String({ description: "Why." })),
    }),
    async execute(_id, params) {
      slot.activeTurn();
      slot.outcome.stopReason = "declined";
      return said(
        params.reason ? `Declined: ${params.reason}` : "Declined.",
        true,
      );
    },
  });

  if (filesRoot === undefined) return [askUser, decline];

  const attachFile = defineTool({
    name: "attach_file",
    label: "Attach file",
    description: `Attach a file you wrote under ${filesRoot} to this turn's result: it is published as a session file, and the person and any automation get it as the turn's output. Use it for a deliverable, not for every file you touch.`,
    parameters: Type.Object({
      path: Type.String({
        description: `The file's path inside ${filesRoot}, or its absolute path.`,
      }),
      name: Type.Optional(Type.String({ description: "A name to show." })),
      description: Type.Optional(Type.String()),
      mimeType: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      const turn = slot.activeTurn();
      if (slot.outcome.artifacts.length >= MAX_TURN_ARTIFACTS)
        throw new Error(
          `this turn has ${MAX_TURN_ARTIFACTS} attachments already, the most one turn may have`,
        );
      const { path, mimeType } = await publishFromRoot(
        turn,
        filesRoot,
        params.path,
        params.mimeType,
      );
      const reference = formatFileReference(path);
      const attached = slot.outcome.artifacts.some((artifact) =>
        artifact.content.some(
          (block) => block.type === "resource" && block.uri === reference,
        ),
      );
      if (!attached) {
        const artifact: Artifact = {
          name: params.name ?? basename(path),
          content: [fileResource(path, { mimeType })],
        };
        if (params.description) artifact.description = params.description;
        slot.outcome.artifacts.push(artifact);
      }
      return said(
        `Attached ${reference} to this turn's result${attached ? " (it was attached already; the newest version is published)" : ""}.`,
      );
    },
  });
  return [askUser, decline, attachFile];
}
