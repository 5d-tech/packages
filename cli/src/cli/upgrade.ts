// `aex upgrade`. The aex kit is deprecated, so on a kit it prints the steps to
// switch to npm and downloads nothing; on an npm install it says how to update
// with npm. Only the running file decides which it is (findKitRoot). Neither
// path makes a request.

import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { findKitRoot } from "./kit";

/** What `runUpgrade` found. */
export type UpgradeResult =
  // Running from a kit: `message` holds the steps to switch to npm.
  | { status: "kit"; message: string }
  // Not running from a kit: this aex came from npm, which `npm install --global` updates.
  | { status: "no-kit" };

/** What `aex upgrade` prints when there is no kit, so an npm install is told how to update. */
export const NPM_UPDATE_MESSAGE =
  "this aex was installed with npm. to update it, run:\n  npm install --global @5d-tech/aex-cli@latest";

/** Shows `path` with `~` for the home folder, as a person would type it. */
function tildePath(path: string, home: string): string {
  return home !== "" && path.startsWith(`${home}/`)
    ? `~${path.slice(home.length)}`
    : path;
}

/**
 * The steps to leave the kit. `rm` comes first, because `npm install --global`
 * fails with EEXIST while the kit's link is in the way. It names the link aex
 * was started from, and only when that is a link: run as the kit's own
 * `aex.mjs`, `rm` would delete the kit's entry file, so the line is left out.
 */
export function kitSwitchMessage(
  link: string,
  options: { home?: string; isLink?: boolean } = {},
): string {
  const { home = homedir(), isLink = true } = options;
  return [
    "the aex kit is deprecated. to switch to npm, run:",
    "",
    ...(isLink ? [`  rm ${tildePath(link, home)}`] : []),
    "  npm install --global @5d-tech/aex-cli",
    "",
    "then open a new terminal and run:",
    "",
    "  aex skills install",
    "",
    "your login, settings and sessions carry over.",
    "keep ~/.aex: aex keeps your sessions and local memory there.",
  ].join("\n");
}

/** Where `runUpgrade` looks. */
export interface UpgradeOptions {
  /** The running aex, which decides whether this is a kit. */
  entry?: string;
  /** The home folder, shown as `~` in the link. */
  home?: string;
}

/** Says whether this aex runs from a kit, and if so how to switch to npm. */
export async function runUpgrade(
  options: UpgradeOptions = {},
): Promise<UpgradeResult> {
  const { entry = process.argv[1], home } = options;
  if ((await findKitRoot(entry)) === undefined) return { status: "no-kit" };
  const link = entry ?? "aex";
  const isLink = await lstat(link).then(
    (info) => info.isSymbolicLink(),
    () => false,
  );
  return { status: "kit", message: kitSwitchMessage(link, { home, isLink }) };
}
