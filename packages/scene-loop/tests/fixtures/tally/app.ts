// A copy of tally/app.ts from 5d-tech/agents, so these tests do not depend on
// that repository. Change the example there; refresh this copy if a test needs it.
//
// The smallest scene-loop app: a tally. The buttons are events that change
// state in code, never the model; the count is a view; "ask" is the one
// event that costs a model turn, and the model can change the tally with
// the same events, as tools. In a sandbox the model also has a shell, so
// "add the Fibonacci numbers every 5 seconds" is a bash loop that prints
// __EVENT= lines: one model call, then no more.

import { sceneApp } from "@5d-tech/scene-loop";
import { Type } from "typebox";
import scene from "./scene.html" with { type: "text" };

// Bun imports the file as text; its types call every .html a bundle.
const HTML = String(scene);

export const tally = sceneApp({
  title: "Tally",
  description: "A tally you keep with the agent.",
  html: HTML,
  // One count for the app, shared by every chat. A real app saves it.
  state: { app: { load: () => ({ count: 0 }) } },
  // The model reads the count too: at the start of a turn, and again
  // whenever it changes during one.
  views: { count: { of: ({ app }) => app.count, model: true } },
  events: (on) => ({
    add: on({
      description: "Adds to the tally; a negative number takes away.",
      args: Type.Object({ by: Type.Integer() }),
      run: ({ args, app }) => {
        app.count += args.by;
        return app.count;
      },
    }),
    reset: on({
      description: "Sets the tally to zero.",
      run: ({ app }, loop) => {
        app.count = 0;
        loop.note("The person reset the tally.");
      },
    }),
    ask: on({
      args: Type.Object({ question: Type.String({ minLength: 1 }) }),
      run: ({ args }, loop) => {
        loop.turn(args.question);
      },
    }),
  }),
  turns: {
    model: "default",
    system: "You keep a tally with the person. Answer in one or two sentences.",
    tools: ["add", "reset"],
    shell: true,
  },
});
