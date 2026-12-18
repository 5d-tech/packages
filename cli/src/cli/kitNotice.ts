// The kit deprecation line: every command of an aex that runs from a kit
// (findKitRoot) prints it once on stderr before it starts. It is local, with
// no request, and shows with no terminal, in CI and with `--json` (stdout is
// untouched). `upgrade` prints the full steps instead, and `completion` prints
// a script that a shell reads, so those two stay quiet.

import { findKitRoot } from "./kit";

/** The one line a kit prints before each command. */
export const KIT_DEPRECATION_NOTICE =
  "the aex kit is deprecated — run aex upgrade to see how to switch to npm";

/** Commands that never print the notice. */
const QUIET_COMMANDS = new Set(["upgrade", "completion"]);

/**
 * The line to print before `command`, or undefined when aex does not run from
 * a kit or the command is `upgrade` or `completion`.
 */
export async function kitDeprecationNotice(
  command: string,
  entry: string | undefined = process.argv[1],
): Promise<string | undefined> {
  if (QUIET_COMMANDS.has(command)) return undefined;
  return (await findKitRoot(entry)) === undefined
    ? undefined
    : KIT_DEPRECATION_NOTICE;
}
