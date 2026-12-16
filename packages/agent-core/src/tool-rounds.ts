// The tool loop of one turn: ask the model, answer every tool call it makes,
// and ask again with the results, until it gives a usable output, asks for
// nothing, or runs out of rounds. Each agent supplies how its
// calls are answered; the loop is the same for all of them.

import type { ChatMessage, PendingToolCall } from "./model.ts";

/** The part of a model reply the loop reads. */
export interface ToolRoundReply {
  calls: PendingToolCall[];
  /** The model's message as the service wants it back, when it called tools. */
  echo: ChatMessage | undefined;
}

/** What one agent's loop is made of. */
export interface ToolRoundsOptions<R extends ToolRoundReply> {
  /** The turn's cancellation. */
  signal: AbortSignal;
  complete(messages: ChatMessage[], signal: AbortSignal): Promise<R>;
  /** The conversation so far. The loop appends each round to it. */
  messages: ChatMessage[];
  /** Rounds of tool calls the model may use before it must answer. */
  maxRounds: number;
  /** The agent's output tool (for example `perform`). Its calls are not
   * asks: a reply whose only calls are to it ends the loop. */
  outputTool: string;
  /** True when the reply carries a usable output: the agent parsed its
   * output tool's arguments. Such a reply ends the loop, even when it also
   * asks for other tools. An output call whose arguments did not parse does
   * not end it, so the model gets its other results and can try again. */
  isFinal(reply: R): boolean;
  /** The result text for one call that is not the output tool. The agent
   * records each call it answers as a tool card; the loop does not. */
  answer(call: PendingToolCall): Promise<string>;
}

/** Asks the model until it answers without asking for a tool, at most
 * `maxRounds` rounds, and returns the last reply. */
export async function completeWithToolRounds<R extends ToolRoundReply>(
  options: ToolRoundsOptions<R>,
): Promise<R> {
  const { signal, messages } = options;
  let reply = await options.complete(messages, signal);
  for (let round = 0; round < options.maxRounds; round += 1) {
    const asks = reply.calls.filter((call) => call.name !== options.outputTool);
    if (asks.length === 0 || options.isFinal(reply) || !reply.echo) break;
    messages.push(reply.echo);
    for (const call of reply.calls)
      messages.push({
        role: "tool",
        tool_call_id: call.callId,
        content: await options.answer(call),
      });
    reply = await options.complete(messages, signal);
  }
  return reply;
}
