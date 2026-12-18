// Deterministic in-memory fixture agent for tests and the conformance suite.
//
// The fixture's "brain" is a tiny command language keyed on the prompt's
// leading word, chosen so every protocol feature has a deterministic trigger:
//
//   echo <text>   stream <text> back in several deltas
//   slow          long cancellable turn (many deltas) that honors steering
//   think         reasoning deltas, then a visible reply — the message closes
//                 with a durable thinkingEnd before its messageEnd
//   tool <q>      message + toolCall pending→inProgress→completed + message
//   ask           elicitation: request("question"), answer shapes the reply
//   decline       end the turn with stopReason "declined" and no message
//   artifact      reply and attach a named artifact to turnEnd
//   error         throw (terminal turnEnd stopReason "error")
//   toolcrash     start a tool call, then throw — exercises the server's
//                 terminal-status cleanup for abandoned tool calls
//   count         reply with the number of prompt echoes in the durable
//                 history — proves events-mode hydration preserved context
//   scene <id>    install a deterministic scene (fresh turn ID by default)
//                 Its custom inputs: `slow` waits for cancellation, `remove`
//                 removes it, `view` with data "chat" or "scene" changes its
//                 view, and anything else echoes as `fixture.result` output.
//   anything else "You said: <text>"

import { commandFromEventPayload } from "./checkpoint.ts";
import {
  type AgentServer,
  type AgentServerOptions,
  type CustomTurnContext,
  createAgentServer,
  promptText,
  type TurnContext,
  type TurnResult,
} from "./server.ts";
import { textBlock } from "./types.ts";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolveWait) => setTimeout(resolveWait, ms));

/** Streams `text` through `ctx` in `chunks` transient deltas. */
async function streamText(
  ctx: TurnContext,
  text: string,
  chunks = 3,
  delayMs = 5,
): Promise<void> {
  const message = ctx.message();
  const size = Math.max(1, Math.ceil(text.length / chunks));
  for (let i = 0; i < text.length; i += size) {
    if (ctx.signal.aborted) break;
    message.text(text.slice(i, i + size));
    if (delayMs > 0) await sleep(delayMs);
  }
  message.end();
}

/** One trigger-word handler: receives the context and the prompt remainder. */
type TriggerHandler = (
  ctx: TurnContext,
  rest: string,
) => Promise<TurnResult | undefined>;

async function runSlow(ctx: TurnContext): Promise<undefined> {
  const message = ctx.message();
  for (let i = 0; i < 20; i += 1) {
    if (ctx.signal.aborted) return undefined;
    for (const steer of ctx.takeSteering()) {
      const steerText = steer
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("");
      message.text(` (steered: ${steerText})`);
    }
    message.text(`tick${i} `);
    await sleep(30);
  }
  message.end();
  return undefined;
}

/** Two reasoning deltas, then a visible reply. */
async function runThink(ctx: TurnContext): Promise<undefined> {
  const message = ctx.message();
  message.thinking("fixture reasoning step 1; ");
  message.thinking("fixture reasoning step 2");
  message.text("thinking scenario complete");
  message.end();
  return undefined;
}

async function runTool(ctx: TurnContext, rest: string): Promise<undefined> {
  await streamText(ctx, "Let me look that up.", 2, 0);
  const call = ctx.toolCall("lookup", { query: rest }, "Looking up");
  call.inProgress();
  await sleep(10);
  call.complete({ answer: `result for ${rest}` });
  await streamText(ctx, `The tool says: result for ${rest}`, 2, 0);
  return undefined;
}

async function runAsk(ctx: TurnContext): Promise<undefined> {
  const answer = await ctx.request("question", {
    question: "Proceed with the plan?",
    options: ["yes", "no"],
  });
  await streamText(
    ctx,
    `You decided: ${answer.decision ?? "unanswered"}`,
    2,
    0,
  );
  return undefined;
}

async function runArtifact(ctx: TurnContext): Promise<TurnResult> {
  await streamText(ctx, "Result attached.", 1, 0);
  return {
    artifacts: [
      {
        name: "result",
        description: "structured output of the turn",
        content: [textBlock(JSON.stringify({ answer: 42 }))],
      },
    ],
  };
}

async function runToolCrash(ctx: TurnContext): Promise<never> {
  const call = ctx.toolCall("lookup", { query: "doomed" });
  call.inProgress();
  throw new Error("crashed mid-tool-call");
}

async function runCount(ctx: TurnContext): Promise<undefined> {
  const prompts = ctx.history.filter(
    (e) => commandFromEventPayload(e.payload)?.type === "prompt",
  ).length;
  await streamText(ctx, `seen ${prompts} prompts`, 1, 0);
  return undefined;
}

/** Installs a small self-contained document and ends the turn with a message. */
async function runScene(ctx: TurnContext, sceneId: string): Promise<undefined> {
  ctx.setScene({
    sceneId: sceneId || `fixture-${ctx.turnId}`,
    html: "<!doctype html><title>Fixture scene</title><p>Fixture scene</p>",
    title: "Fixture scene",
    initialState: { count: 0 },
  });
  await streamText(ctx, "Fixture scene offered.", 1, 0);
  return undefined;
}

/** Installs a small bundle: an entry that loads a module by relative URL,
 * which imports a second module. */
async function runBundle(
  ctx: TurnContext,
  sceneId: string,
): Promise<undefined> {
  ctx.setScene({
    sceneId: sceneId || `fixture-${ctx.turnId}`,
    entry: "index.html",
    files: {
      "index.html": {
        text: '<!doctype html><title>Fixture bundle</title><script type="module" src="assets/app.js"></script>',
      },
      "assets/app.js": {
        text: 'import { label } from "./label.js";\ndocument.body.textContent = label;',
      },
      "assets/label.js": { text: 'export const label = "Fixture bundle";' },
    },
    title: "Fixture bundle",
  });
  await streamText(ctx, "Fixture bundle offered.", 1, 0);
  return undefined;
}

/** Handles deterministic scene updates, view changes, removal, and
 * cancellable custom work. */
async function fixtureRunCustomTurn(
  ctx: CustomTurnContext,
): Promise<undefined> {
  if (ctx.input.name === "slow") {
    await new Promise<void>((resolve) => {
      if (ctx.signal.aborted) resolve();
      else
        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return undefined;
  }
  if (ctx.input.name === "remove") ctx.removeScene(ctx.input.sceneId);
  else if (ctx.input.name === "view")
    ctx.setSceneView(
      ctx.input.sceneId,
      ctx.input.data === "chat" ? "chat" : "scene",
    );
  else ctx.custom(ctx.input.sceneId, "fixture.result", ctx.input.data);
  return undefined;
}

/** Trigger-word dispatch table (see the file header for what each covers). */
const TRIGGERS = new Map<string, TriggerHandler>([
  [
    "echo",
    async (ctx, rest) => {
      await streamText(ctx, rest.length > 0 ? rest : "echo");
      return undefined;
    },
  ],
  ["slow", runSlow],
  ["think", runThink],
  ["tool", runTool],
  ["ask", runAsk],
  ["decline", async () => ({ stopReason: "declined" })],
  ["artifact", runArtifact],
  [
    "error",
    async () => {
      throw new Error("fixture asked to fail");
    },
  ],
  ["toolcrash", runToolCrash],
  ["count", runCount],
  ["scene", runScene],
  ["bundle", runBundle],
]);

/** The fixture's turn function — exported so the prototype can reuse it. */
export async function fixtureRunTurn(
  ctx: TurnContext,
): Promise<TurnResult | undefined> {
  const prompt = promptText(ctx);
  const [word = "", ...restParts] = prompt.split(" ");
  const handler = TRIGGERS.get(word);
  if (handler) return handler(ctx, restParts.join(" "));
  await streamText(ctx, `You said: ${prompt}`);
  return undefined;
}

/** Builds the fixture agent server. Options override the defaults (e.g. set
 * `bearerToken` to exercise the auth challenge, or `hydration: "none"`). */
export function createFixtureAgent(
  overrides: Partial<AgentServerOptions> = {},
): AgentServer {
  return createAgentServer({
    name: "fixture",
    description: "Deterministic fixture agent for portal.v1 tests.",
    features: ["scene.v1"],
    hydration: "events",
    runTurn: fixtureRunTurn,
    runCustomTurn: fixtureRunCustomTurn,
    onSceneRejected(ctx) {
      // A delayed decision must not remove a replacement installation.
      if (ctx.currentSceneId === ctx.input.sceneId)
        ctx.removeScene(ctx.input.sceneId);
    },
    ...overrides,
  });
}
