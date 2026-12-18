// Shared Portal turn handler for the session and upgrade tests.

import {
  type TurnContext,
  transcriptFromEvents,
} from "@portal-protocol/core/v1";

/** Answers with every user prompt so far, so a resumed session shows. */
export async function rememberingTurn(ctx: TurnContext): Promise<undefined> {
  const prompts = transcriptFromEvents(ctx.history, ctx.fileBase)
    .filter((message) => message.role === "user")
    .flatMap((message) =>
      message.blocks.flatMap((block) =>
        block.type === "text" ? [block.text] : [],
      ),
    );
  const message = ctx.message();
  message.text(`I remember: ${prompts.join(" | ")}`);
  message.end();
  return undefined;
}
