// The agent folders on a host that keeps them with the `agrt files`
// commands (axe/specs/agency.md, "Agent folders" and "Session files"): an
// agent with its own entrypoint pulls before it works on a turn, syncs after
// it, and publishes one session file at once. Each command runs the guest's
// `agrt` binary with a time limit; outside such a host there is no `agrt`,
// and the commands reject.

import { execFile } from "node:child_process";
import { parseJsonObjectText } from "@portal-protocol/core/v1";
import { readNumber, readString } from "./json.ts";

/** How long each command may take. */
const LIMIT_MS = { pull: 20_000, sync: 60_000, publish: 60_000 };

/** Runs one `agrt files` command. Rejects with its error output. */
function agrtFiles(
  args: readonly string[],
  timeout: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "agrt",
      ["files", ...args],
      // A large upload report must not kill the command.
      { timeout, signal, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) =>
        error
          ? reject(
              new Error(
                `agrt files ${args[0]} failed: ${stderr.trim() || error.message}`,
              ),
            )
          : resolve(stdout),
    );
  });
}

/** Takes what other sessions saved into the folders (`agrt files pull`). */
export async function agrtPull(): Promise<void> {
  await agrtFiles(["pull"], LIMIT_MS.pull);
}

/** Saves both folders (`agrt files sync`). */
export async function agrtSync(): Promise<void> {
  await agrtFiles(["sync"], LIMIT_MS.sync);
}

/** Publishes one session file at once (`agrt files publish <path>`): the
 * `publish` hook of `FilesRootStore`. */
export async function agrtPublish(path: string): Promise<void> {
  await agrtFiles(["publish", path], LIMIT_MS.publish);
}

/** A fresh marker must have been uploaded. Even a conflict or a disabled
 * storage service can exit zero. A partial upload cannot prove which file
 * made it, and an unchanged revision cannot acknowledge a fresh marker. */
export function checkpointRevision(output: string): string | undefined {
  const report = parseJsonObjectText(output);
  const uploaded = readNumber(report?.uploaded);
  if (
    !report ||
    report.pending !== 0 ||
    report.skipped !== undefined ||
    report.conflict ||
    report.disabled ||
    report.degraded ||
    report.unchanged ||
    uploaded === undefined ||
    !Number.isSafeInteger(uploaded) ||
    uploaded < 1
  )
    return undefined;
  return readString(report.revision)?.trim() || undefined;
}

/** Commit a fresh send marker against the guest's restored revision. */
export async function agrtCheckpoint(
  signal: AbortSignal,
): Promise<string | undefined> {
  return checkpointRevision(await agrtFiles(["sync"], LIMIT_MS.sync, signal));
}
