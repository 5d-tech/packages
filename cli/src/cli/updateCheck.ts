// The update notice: after a command, aex says when the platform offers an
// aex kit other than the installed one, so that a person learns of a new
// release without running `aex upgrade` to find out. It asks the platform at
// most once an hour, with a HEAD request to the platform's public
// `/aex/kit/version`, which needs no login, and keeps the answer in
// `$XDG_CACHE_HOME/aex`, so the notice also shows between checks. A missing
// kit, a network failure, an older platform without that route, or a slow or
// odd answer is silent. The version lookup has a deadline and never fails a
// command.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseJsonObjectText } from "@portal-protocol/core/v1";
import { isTokenSafePlatformUrl } from "./hostLocal";
import { jsonNumber, jsonString } from "./json";
import { findKitRoot, KIT_VERSION, readKitVersion } from "./kit";

/** How long one answer from the platform stays fresh: an hour. */
export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** How long the version lookup may take. */
const UPDATE_CHECK_TIMEOUT_MS = 2000;

/** Commands that never show the notice: they install, or sign in and out. */
const QUIET_COMMANDS = new Set(["upgrade", "login", "logout"]);

/** The last check, as kept in the cache file. */
interface UpdateCheckRecord {
  /** The platform that was asked. */
  platform: string;
  /** When it was asked, in ms since the epoch. */
  checkedAt: number;
  /** Its kit version, or null when the check failed. */
  latest: string | null;
}

/** Where `kitUpdateNotice` looks and talks. */
export interface UpdateCheckOptions {
  platformUrl: string;
  /** Finds the kit (`$AEX_HOME`) and the cache (`$XDG_CACHE_HOME`). */
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
  /** The clock, in ms since the epoch. */
  now?: () => number;
  /** The running aex, to find the kit it came from. */
  entry?: string;
  timeoutMs?: number;
}

/** The cache file of the last check: `$XDG_CACHE_HOME/aex/update-check.json`. */
export function updateCheckPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const cacheHome = env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(cacheHome, "aex", "update-check.json");
}

/** True when a variable is set to something other than "", "0" or "false". */
function isOn(value: string | undefined): boolean {
  const text = value?.trim().toLowerCase() ?? "";
  return text !== "" && text !== "0" && text !== "false";
}

/**
 * Whether a run of `command` should look for a new kit: only for a person at
 * a terminal, never in CI or with `AEX_NO_UPDATE_CHECK` set, and never for a
 * command that installs the kit or signs in or out.
 */
export function wantsUpdateNotice(
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  stderrIsTerminal: boolean,
): boolean {
  return (
    stderrIsTerminal &&
    !QUIET_COMMANDS.has(command) &&
    !isOn(env.AEX_NO_UPDATE_CHECK) &&
    !isOn(env.CI)
  );
}

/** Reads the last check, or undefined when there is none or it is damaged. */
async function readRecord(
  path: string,
): Promise<UpdateCheckRecord | undefined> {
  const value = parseJsonObjectText(
    await readFile(path, "utf8").catch(() => ""),
  );
  if (!value) return undefined;
  const platform = jsonString(value.platform);
  const checkedAt = jsonNumber(value.checkedAt);
  if (platform === undefined || checkedAt === undefined) return undefined;
  if (value.latest === null) return { platform, checkedAt, latest: null };
  const latest = jsonString(value.latest);
  if (latest === undefined || !KIT_VERSION.test(latest)) return undefined;
  return { platform, checkedAt, latest };
}

/** Saves the last check; a failure to save is ignored. */
async function writeRecord(
  path: string,
  record: UpdateCheckRecord,
): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.tmp-${crypto.randomUUID()}`;
    await writeFile(temp, `${JSON.stringify(record)}\n`);
    await rename(temp, path);
  } catch {
    // The next command checks again; nothing else depends on the file.
  }
}

/** Resolves `work`, or null once `ms` pass; the timer never holds the process. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/** Looks up the kit version, or null on any failure; no login is sent. */
async function fetchKitVersion(
  platformUrl: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string | null> {
  const ask = async (): Promise<string | null> => {
    const response = await fetchImpl(`${platformUrl}/aex/kit/version`, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel();
    if (response.status !== 200) return null;
    const version = response.headers.get("x-aex-kit-version") ?? "";
    return KIT_VERSION.test(version) ? version : null;
  };
  return withDeadline(ask(), timeoutMs);
}

/**
 * The notice to print when the platform offers a kit other than the installed
 * one, or undefined. It asks the platform only when the last answer for that
 * platform is an hour old or more, and saves each answer, failures included,
 * so a platform that does not answer is asked again an hour later, not on
 * every command.
 */
export async function kitUpdateNotice(
  options: UpdateCheckOptions,
): Promise<string | undefined> {
  const {
    platformUrl,
    env = process.env,
    fetchImpl = fetch,
    now = Date.now,
    entry,
    timeoutMs = UPDATE_CHECK_TIMEOUT_MS,
  } = options;
  // The check sends no token, but the notice points to `aex upgrade`, which
  // refuses a platform that fails this test.
  if (!isTokenSafePlatformUrl(platformUrl)) return undefined;
  const kitRoot = await findKitRoot(env, entry);
  if (!kitRoot) return undefined;
  const installed = await readKitVersion(kitRoot);
  if (!installed) return undefined;

  const path = updateCheckPath(env);
  const time = now();
  const last = await readRecord(path);
  let latest: string | null;
  if (
    last &&
    last.platform === platformUrl &&
    last.checkedAt <= time &&
    time - last.checkedAt < UPDATE_CHECK_INTERVAL_MS
  ) {
    latest = last.latest;
  } else {
    latest = await fetchKitVersion(platformUrl, fetchImpl, timeoutMs);
    await writeRecord(path, { platform: platformUrl, checkedAt: time, latest });
  }
  if (!latest || latest === installed) return undefined;
  return `A new aex kit is available: ${latest} (installed: ${installed}). Run \`aex upgrade\` to install it.`;
}
