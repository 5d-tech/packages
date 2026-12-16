// Retries model requests whose stream was cut off. Through the broker a long
// silent stretch in a stream (a model writing a large tool call, say) can end
// the request with "The operation was aborted" while nobody cancelled it.
// Pi retries transient transport errors itself, with backoff, after leaving
// the failed attempt out of the model's view; it just does not recognize this
// message as one. This extension relabels it, so Pi's own retry handles it.
// A cancelled request is not touched: Pi marks that one "aborted", not
// "error".

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CUT_OFF = /operation was aborted/i;

/** The message relabeled as a connection error when its stream was cut
 * off, or undefined to keep it as it is. */
export function relabelCutOffStream(
  message: AssistantMessage,
): AssistantMessage | undefined {
  if (
    message.stopReason !== "error" ||
    !message.errorMessage ||
    !CUT_OFF.test(message.errorMessage)
  )
    return undefined;
  return {
    ...message,
    errorMessage: `connection error: the model stream was cut off (${message.errorMessage})`,
  };
}

/** A Pi extension that makes cut-off model streams retryable. */
export function brokerStreamRetry(): (pi: ExtensionAPI) => void {
  return (pi) => {
    pi.on("message_end", (event) => {
      if (event.message.role !== "assistant") return undefined;
      const relabeled = relabelCutOffStream(event.message);
      return relabeled ? { message: relabeled } : undefined;
    });
  };
}
