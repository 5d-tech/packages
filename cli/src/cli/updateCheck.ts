// The update notice: before a command, an aex installed with npm says when npm
// has a newer version. It prints from the answer saved by an earlier run. When
// that answer is a day old or missing, it asks npm without holding up the
// start of the command, and the next command shows the result. The request
// sends no login, has a deadline, and every failure is silent.

import { Resolver } from "node:dns";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { get as httpGet, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { parseJsonObjectText } from "@portal-protocol/core/v1";
import { jsonNumber, jsonString } from "./json";
import { isQuietCommand } from "./kitNotice";
import { NPM_UPDATE_COMMAND } from "./upgrade";

/** How long one answer from npm stays fresh: a day. */
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** How long the request to npm may take. */
const TIMEOUT_MS = 1000;

const LATEST_URL = "https://registry.npmjs.org/@5d-tech%2Faex-cli/latest";

/** What `checkForUpdate` looks at; the defaults are this process and npm. */
export interface UpdateCheckOptions {
  version: string;
  args?: readonly string[];
  entry?: string;
  env?: Readonly<Record<string, string | undefined>>;
  stderrIsTerminal?: boolean;
  now?: () => number;
  url?: string;
}

/** The cache file of the last check. */
export function updateCheckPath(
  env: Readonly<Record<string, string | undefined>>,
): string {
  const cacheHome = env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(cacheHome, "aex", "update-check.json");
}

/** True when `latest` is a later MAJOR.MINOR.PATCH than `installed`. */
function isNewer(latest: string, installed: string): boolean {
  return (
    /^\d+\.\d+\.\d+$/.test(latest) &&
    latest.localeCompare(installed, "en", { numeric: true }) > 0
  );
}

/** The version npm calls latest. Throws when npm cannot be read in time. */
async function latestOnNpm(url: string): Promise<string | undefined> {
  // `fetch` is not used: an aborted one still holds the process for seconds
  // when the host does not answer.
  const get = url.startsWith("http:") ? httpGet : httpsGet;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  // The default `dns.lookup` cannot be cancelled, and a silent DNS server holds
  // the process on it for 10 s. A `Resolver` can be, but it asks for IPv4 only
  // and skips /etc/hosts, so some networks never see the notice.
  const resolver = new Resolver();
  signal.addEventListener("abort", () => resolver.cancel());
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      url,
      {
        signal,
        family: 4,
        lookup: (host, _options, done) =>
          resolver.resolve4(host, (error, found) =>
            done(error, found?.[0] ?? "", 4),
          ),
      },
      resolve,
    ).on("error", reject);
  });
  let body = "";
  for await (const chunk of response.setEncoding("utf8")) body += chunk;
  return response.statusCode === 200
    ? jsonString(parseJsonObjectText(body)?.version)
    : undefined;
}

/** Saves a check, failed ones included, so being offline costs once a day. */
async function save(
  path: string,
  checkedAt: number,
  latest: string | undefined,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp-${crypto.randomUUID()}`;
  await writeFile(tempPath, `${JSON.stringify({ checkedAt, latest })}\n`);
  await rename(tempPath, path);
}

/**
 * The line to print before this command, and the check this run started, if
 * any. Both are empty, with no request, unless a person at a terminal runs an
 * aex installed with npm.
 */
export async function checkForUpdate(
  options: UpdateCheckOptions,
): Promise<{ notice?: string; check?: Promise<void> }> {
  const {
    version,
    args = process.argv.slice(2),
    entry = process.argv[1],
    env = process.env,
    stderrIsTerminal = process.stderr.isTTY,
    now = Date.now,
    url = LATEST_URL,
  } = options;
  if (
    !stderrIsTerminal ||
    env.CI ||
    env.AEX_NO_UPDATE_CHECK ||
    isQuietCommand(args)
  )
    return {};
  // The bin is a link, and a clone or a kit is not an npm install.
  const file = entry ? await realpath(entry).catch(() => "") : "";
  if (!file.split(sep).join("/").includes("/node_modules/@5d-tech/aex-cli/"))
    return {};

  const path = updateCheckPath(env);
  const saved = parseJsonObjectText(
    await readFile(path, "utf8").catch(() => ""),
  );
  const latest = jsonString(saved?.latest);
  const time = now();
  const age = time - (jsonNumber(saved?.checkedAt) ?? 0);
  const fresh = age >= 0 && age < UPDATE_CHECK_INTERVAL_MS;
  return {
    notice:
      latest && isNewer(latest, version)
        ? `a new aex is available: ${latest} (you have ${version}). to update, run: ${NPM_UPDATE_COMMAND}`
        : undefined,
    check: fresh
      ? undefined
      : latestOnNpm(url)
          .catch(() => undefined)
          .then((found) => save(path, time, found))
          .catch(() => {}),
  };
}
