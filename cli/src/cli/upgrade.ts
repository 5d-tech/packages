// `aex upgrade`: replaces the installed aex kit with the platform's current
// one. It asks the platform for the kit's version (HEAD), stops when that is
// the installed version, and otherwise downloads the zip, unzips it with the
// system `unzip` (the kit is made with `zip`), and runs the kit's own
// `install.sh` in the foreground. Calls carry the `aex login` access token as
// a bearer; a 401 gets one forced refresh and one retry.

import { spawn } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTokenSafePlatformUrl } from "./hostLocal";
import { findKitRoot, KIT_VERSION, readKitVersion } from "./kit";
import { getAccessToken } from "./rpcClient";

/** What `runUpgrade` did. */
export type UpgradeResult =
  | {
      status: "up-to-date" | "installed";
      /** The kit version now installed. */
      version: string;
    }
  // No kit: this aex came from npm, which `npm i -g` updates.
  | { status: "no-kit" }
  // $AEX_HOME names a folder that holds no kit (the path as given).
  | { status: "aex-home-no-kit"; path: string };

/** What `aex upgrade` prints when there is no kit, so an npm install is told how to update. */
export const NPM_UPDATE_MESSAGE =
  "this aex was installed with npm. to update it, run:\n  npm i -g @5d-tech/aex-cli@latest";

/** What `aex upgrade` prints to stderr when $AEX_HOME is set but holds no kit. */
export function aexHomeNoKitMessage(path: string): string {
  return `AEX_HOME is set to ${path}, but there's no aex kit there.

the aex kit is deprecated. to switch to npm, run:
  unset AEX_HOME
  npm i -g @5d-tech/aex-cli

then remove AEX_HOME from your shell profile (~/.zshrc or similar).`;
}

/** Where `runUpgrade` looks and talks. */
export interface UpgradeOptions {
  platformUrl: string;
  /** Finds the kit (`$AEX_HOME`) and is passed on to the installer. */
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
}

/** Runs a program with inherited stdio; rejects when it fails. */
function run(command: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", env });
    child.on("error", (error) =>
      reject(new Error(`could not run ${command}: ${error.message}`)),
    );
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${command} exited with status ${code}`)),
    );
  });
}

/**
 * Upgrades the installed kit. Returns `no-kit` when there is none (an npm
 * install). Throws an error whose message says what to do when there is no
 * login or the platform cannot serve a kit.
 */
export async function runUpgrade(
  options: UpgradeOptions,
): Promise<UpgradeResult> {
  const { platformUrl, env = process.env, fetchImpl = fetch } = options;
  // Before any token is read or request sent: a bearer and an installer
  // download must not cross plain text.
  if (!isTokenSafePlatformUrl(platformUrl)) {
    throw new Error(
      `${platformUrl} is not https: aex upgrade only talks to an https platform (or one on this machine)`,
    );
  }
  const kitRoot = await findKitRoot(env);
  if (kitRoot === undefined) {
    const home = env.AEX_HOME;
    return home?.trim()
      ? { status: "aex-home-no-kit", path: home }
      : { status: "no-kit" };
  }
  // install.sh replaces this folder, so it must be a kit: findKitRoot checks
  // only for the aex/ folder.
  if (
    !(await stat(join(kitRoot, "aex", "aex.mjs")).catch(() => null))?.isFile()
  ) {
    throw new Error(
      `${kitRoot} has no aex/aex.mjs, so it is not an aex kit; not replacing it`,
    );
  }
  const installed = await readKitVersion(kitRoot);
  const url = `${platformUrl}/aex/kit/download`;

  /** Sends one request with the bearer; a 401 refreshes once and retries. */
  const send = async (method: "HEAD" | "GET"): Promise<Response> => {
    for (const force of [false, true]) {
      const token = await getAccessToken(platformUrl, { force, fetchImpl });
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method,
          redirect: "manual",
          headers: { authorization: `Bearer ${token}` },
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`could not reach ${platformUrl}: ${reason}`);
      }
      if (response.status !== 401) return response;
      await response.body?.cancel();
    }
    throw new Error("the platform rejected your login — run `aex login`");
  };

  const head = await send("HEAD");
  if (head.status >= 300 && head.status < 400) {
    throw new Error(
      "the platform sent the kit download to its sign-in page — run `aex login`",
    );
  }
  if (head.status === 503) {
    throw new Error("the platform has no kit release to download yet (503)");
  }
  if (head.status !== 200) {
    throw new Error(`the kit download answered status ${head.status}`);
  }
  const version = head.headers.get("x-aex-kit-version") ?? "";
  if (!KIT_VERSION.test(version)) {
    throw new Error(
      "the platform sent no valid X-Aex-Kit-Version; not installing",
    );
  }
  if (version === installed) return { status: "up-to-date", version };

  const work = await mkdtemp(join(tmpdir(), "aex-upgrade-"));
  try {
    const get = await send("GET");
    if (get.status !== 200) {
      await get.body?.cancel();
      throw new Error(`the kit download answered status ${get.status}`);
    }
    const zip = join(work, `aex-kit-${version}.zip`);
    await writeFile(zip, Buffer.from(await get.arrayBuffer()));
    const unpacked = join(work, "unpacked");
    // The installer replaces $AEX_HOME (default ~/.aex). Point it at the kit
    // whose VERSION was compared, which `findKitRoot` may have found from
    // the running aex rather than from AEX_HOME.
    const childEnv = { ...process.env, ...env, AEX_HOME: kitRoot };
    await run("unzip", ["-q", zip, "-d", unpacked], childEnv);
    await run("bash", [join(unpacked, "aex-kit", "install.sh")], childEnv);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
  return { status: "installed", version };
}
