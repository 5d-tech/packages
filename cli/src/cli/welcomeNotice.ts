// The welcome-credit message `aex login` prints after sign-in.
//
// A new account gets welcome credit. When none of it is spent, `aex login`
// says so and what to do with it, then notes that a public or open publish
// gives an invite link and links the Discord. The lookup is best effort: an
// older backend refuses aex tokens for `GetAllocation` (PermissionDenied),
// and a slow or failing call must never change what login prints or returns.

import { createAuthenticatedAppClient } from "./rpcClient";
import { style } from "./termUi";

/** How long login waits for the allocation before it prints nothing extra. */
const WELCOME_TIMEOUT_MS = 3000;

/** `$10` for whole dollars, otherwise `$12.50`. */
function formatUsd(amount: number): string {
  const cents = Math.round(amount * 100);
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

/**
 * The notice lines, or `undefined` when there is nothing to say. Shown only
 * when the welcome credit is entirely unspent: granted above 0 and equal to
 * remaining. Amounts arrive as decimal strings and are compared as numbers.
 * Styles follow `stream` (stdout by default), so `NO_COLOR` and a non-TTY
 * stdout give plain text.
 */
export function formatWelcomeNotice(
  allocation: { welcomeGrantedUsd: string; welcomeRemainingUsd: string },
  stream: { isTTY?: boolean } = process.stdout,
): string[] | undefined {
  const granted = Number(allocation.welcomeGrantedUsd);
  const remaining = Number(allocation.welcomeRemainingUsd);
  if (!Number.isFinite(granted) || !Number.isFinite(remaining)) {
    return undefined;
  }
  if (!(granted > 0) || granted !== remaining) return undefined;
  const amount = style.orange(style.bold(formatUsd(granted), stream), stream);
  const rows: [label: string, command: string][] = [
    ["build agents", "aex init"],
    ["run agents", "aex run"],
    ["explore agents", "https://app.agency"],
  ];
  const width = Math.max(...rows.map(([label]) => label.length)) + 3;
  return [
    `${style.bold("welcome to Agency!", stream)} we've gifted you ${amount} of credits.`,
    "you can use them to:",
    "",
    ...rows.map(
      ([label, command]) =>
        `  ${style.dim(label, stream)}${" ".repeat(width - label.length)}${style.bold(command, stream)}`,
    ),
    "",
    "publish with --public or --open to get an invite link",
    "(whoever signs up with it skips the waitlist).",
    "",
    "share what you're building: https://discord.gg/7GGDJJB7h3",
    // Trailing blank line, so the shell prompt does not follow the notice.
    "",
  ];
}

export interface FetchWelcomeNoticeOptions {
  platformUrl: string;
  fetchImpl?: typeof fetch;
  /** Overrides the 3 s default; tests use a short one. */
  timeoutMs?: number;
  stream?: { isTTY?: boolean };
}

/**
 * Looks up the caller's allocation with the stored login and returns the
 * notice lines, or `undefined` when there is nothing to show or the lookup
 * failed for any reason.
 */
export async function fetchWelcomeNotice(
  options: FetchWelcomeNoticeOptions,
): Promise<string[] | undefined> {
  try {
    const client = createAuthenticatedAppClient(
      options.platformUrl,
      options.fetchImpl,
    );
    const allocation = await client.getAllocation(
      {},
      { signal: AbortSignal.timeout(options.timeoutMs ?? WELCOME_TIMEOUT_MS) },
    );
    return formatWelcomeNotice(allocation, options.stream);
  } catch {
    return undefined;
  }
}
