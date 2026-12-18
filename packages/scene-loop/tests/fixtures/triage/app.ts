// A copy of triage/app.ts from 5d-tech/agents, so these tests do not depend on
// that repository. Change the example there; refresh this copy if a test needs it.
//
// A to-do inbox whose input is routed by a decision model (Jev, a
// `systemone` alias). Whatever the person types, in the chat or in the
// scene's capture box, goes through `route`:
//   - Jev picks what it is (a to-do, a tick, or something to talk about)
//     and how urgent, with probabilities;
//   - when it is sure, code acts at once and says what it did: no model
//     turn;
//   - "done" asks Jev a second question whose options are the open to-dos
//     themselves, so no text matching in code;
//   - anything else, or anything Jev is unsure of, becomes a turn of the
//     conversation model, first in line when it is urgent.

import { type Loop, sceneApp } from "@5d-tech/scene-loop";
import type { JsonValue } from "@portal-protocol/core/v1";
import { type Static, Type } from "typebox";
import scene from "./scene.html" with { type: "text" };

// Bun imports the file as text; its types call every .html a bundle.
const HTML = String(scene);

const Todo = Type.Object({
  id: Type.String(),
  text: Type.String(),
  done: Type.Boolean(),
});
type Todo = Static<typeof Todo>;
type Inbox = { todos: Todo[] };

/** The questions Jev answers about one line of free text. */
const TRIAGE = {
  kind: {
    type: "choice",
    instructions: "What does the person want?",
    criteria: {
      todo: "To note something to do later.",
      done: "To say one of their open to-dos is finished.",
      chat: "To ask a question or talk; anything else.",
    },
  },
  urgent: {
    type: "score",
    instructions: "How soon do they need an answer?",
    criteria: ["whenever", "today", "within the hour", "now"],
  },
} as const;

/** How sure Jev must be before code acts without the model. */
export const SURE = 0.75;

const sure = (answer: {
  choice: string;
  probabilities: Record<string, number>;
}) => (answer.probabilities[answer.choice] ?? 0) >= SURE;

/** Free text from the chat box or the capture box: act in code when Jev is
 * sure what it is, otherwise give it to the conversation model. Returns
 * what code did, or undefined when the model will answer. */
async function route(
  text: string,
  inbox: Inbox,
  loop: Loop<Inbox, undefined>,
): Promise<string | undefined> {
  const open = inbox.todos.filter((todo) => !todo.done);
  const { kind, urgent } = await loop.decide(
    "triage",
    `Open to-dos: ${open.map((todo) => todo.text).join("; ") || "none"}\nInput: ${text}`,
    TRIAGE,
  );
  const toModel = () => {
    if (urgent.score >= 2.5)
      loop.turn(text, {
        mode: "interrupt",
        context: "The router scored this as urgent: answer it first, briefly.",
      });
    else loop.turn(text);
    return undefined;
  };
  if (kind.choice === "chat" || !sure(kind)) return toModel();
  if (kind.choice === "todo") {
    await loop.emit("todo.add", { text });
    return `Added "${text}".`;
  }
  // "done": which one? The options are the open to-dos themselves.
  if (open.length === 0) return toModel();
  const { todo } = await loop.decide("triage", `Input: ${text}`, {
    todo: {
      type: "choice",
      instructions: "Which open to-do does the person say is finished?",
      criteria: Object.fromEntries(open.map((item) => [item.id, item.text])),
    },
  });
  const ticked = open.find((item) => item.id === todo.choice);
  if (!ticked || !sure(todo)) return toModel();
  await loop.emit("todo.done", { id: ticked.id });
  return `Ticked off "${ticked.text}".`;
}

export function createTriage() {
  return sceneApp<Inbox, undefined>({
    title: "Inbox",
    description:
      "A to-do inbox that routes what you type: to-dos and ticks in code, questions to the assistant.",
    html: HTML,
    state: { app: { load: () => ({ todos: [] }) } },
    views: {
      todos: { of: ({ app }) => app.todos.filter((todo) => !todo.done) },
      done: { of: ({ app }) => app.todos.filter((todo) => todo.done).length },
    },

    // The chat box: a string reply costs no model call.
    prompt: ({ text, app }, loop) => route(text, app, loop),

    events: (on) => ({
      // The scene's capture box: the same routing.
      capture: on({
        args: Type.Object({ text: Type.String({ minLength: 1 }) }),
        run: async ({ args, app }, loop): Promise<JsonValue> => {
          const did = await route(args.text, app, loop);
          return did ?? "Asked the assistant.";
        },
      }),
      "todo.add": on({
        description: "Adds a to-do.",
        args: Type.Object({ text: Type.String({ minLength: 1 }) }),
        run: ({ args, app }, loop) => {
          const todo = { id: loop.id, text: args.text, done: false };
          app.todos.push(todo);
          return todo;
        },
      }),
      "todo.done": on({
        description: "Ticks off a to-do, by its id.",
        args: Type.Object({ id: Type.String() }),
        run: ({ args, app }) => {
          const todo = app.todos.find((item) => item.id === args.id);
          if (!todo) throw new Error("there is no such to-do");
          todo.done = true;
        },
      }),
    }),

    turns: {
      model: "default",
      system:
        "You help the person with their to-do inbox. Be brief. You can add to-dos and tick them off with your tools.",
      context: ({ app }) =>
        `# Open to-dos (id: text)\n${
          app.todos
            .filter((todo) => !todo.done)
            .map((todo) => `${todo.id}: ${todo.text}`)
            .join("\n") || "none"
        }`,
      tools: ["todo.add", "todo.done"],
    },
  });
}
