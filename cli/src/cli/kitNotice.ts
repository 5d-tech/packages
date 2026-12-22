// The kit deprecation line: every run of an aex that runs from a kit
// (findKitRoot) prints it once on stderr before commander parses the
// arguments, so `--help`, `--version` and parse errors print it too. It is local, with
// no request, and shows with no terminal, in CI and with `--json` (stdout is
// untouched). `upgrade` prints the full steps instead, and `completion` prints
// a script that a shell reads, so those two stay quiet.

import { findKitRoot } from "./kit";

/** The one line a kit prints before each command. */
export const KIT_DEPRECATION_NOTICE =
  "the aex kit is deprecated — run aex upgrade to see how to switch to npm";

/** Commands that never print a notice. */
const QUIET_COMMANDS = new Set(["upgrade", "completion"]);

/** True when the first argument that is not an option is a quiet command. */
export function isQuietCommand(args: readonly string[]): boolean {
  return QUIET_COMMANDS.has(args.find((arg) => !arg.startsWith("-")) ?? "");
}

/**
 * The line to print before `aex <args>` runs, or undefined when aex does not
 * run from a kit or the command is `upgrade` or `completion`. The command is
 * the first argument that is not an option; with none (`--help`, `--version`)
 * the notice prints.
 */
export async function kitDeprecationNotice(
  args: readonly string[],
  entry: string | undefined = process.argv[1],
): Promise<string | undefined> {
  if (isQuietCommand(args)) return undefined;
  return (await findKitRoot(entry)) === undefined
    ? undefined
    : KIT_DEPRECATION_NOTICE;
}
