// Minimal Portal card poller for a locally-booted agent. The Agency platform
// has an equivalent health check for its hosted sandboxes, but it is not
// importable from the CLI, so `aex run` reimplements the small piece it needs. Every Portal server serves its card
// at GET /portal.v1/ once it is up; run.ts composes two polls of this around a
// budget.

import { setTimeout as sleep } from "node:timers/promises";
import { parseAgentCard, parseJsonObjectText } from "@portal-protocol/core/v1";

/** Options controlling how {@link pollHealth} retries. */
export interface PollHealthOptions {
  /** Number of Portal card attempts before giving up. Default 50. */
  maxAttempts?: number;
  /** Fixed delay between attempts, in milliseconds. Default 100. */
  delayMs?: number;
  /** Fetch implementation, injectable so tests can drive it without a daemon. */
  fetch?: typeof fetch;
}

/**
 * Polls the Portal card until it responds with a valid card or the attempt
 * budget is exhausted. Network errors, non-200 statuses, and malformed cards
 * are treated as "not ready yet" and retried. The cadence is fixed (not
 * exponential) because localhost probes are cheap and we want the fast path
 * observed promptly, mirroring the backend's microsandbox health loop.
 */
export async function pollHealth(
  url: string,
  options: PollHealthOptions = {},
): Promise<boolean> {
  const maxAttempts = options.maxAttempts ?? 50;
  const delayMs = options.delayMs ?? 100;
  const doFetch = options.fetch ?? fetch;
  const base = url.replace(/\/+$/, "");
  // An agent built before the rename to Portal serves only the deprecated
  // root, so after a 404 at the new root the card counts at the old one
  // (Portal.md, "Protocol root").
  const cardUrls = [`${base}/portal.v1/`, `${base}/agentrpc.v1/`];

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      for (const cardUrl of cardUrls) {
        const res = await doFetch(cardUrl, {
          method: "GET",
          headers: { accept: "application/json" },
        });
        if (res.status === 200 && isAgentCard(await res.text())) {
          return true;
        }
        if (res.status !== 404) break;
      }
    } catch {
      // Connection refused / DNS / reset while the agent is still booting —
      // swallow and retry until the budget is spent.
    }
    if (attempt < maxAttempts - 1) {
      await sleep(delayMs);
    }
  }
  return false;
}

/**
 * Returns whether the response body is a valid Portal card: the block shape,
 * or the deprecated flat shape of an agent built before it (Portal.md,
 * "Agent card"), with a non-empty agent name.
 *
 * Takes the raw text rather than a pre-parsed value: the card is another
 * process's output, so the parse and the shape check belong together, and a
 * body that is not JSON at all answers false instead of throwing.
 */
function isAgentCard(body: string): boolean {
  const card = parseAgentCard(parseJsonObjectText(body) ?? null);
  return card !== undefined && card.agent.name.length > 0;
}
