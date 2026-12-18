// The aex kit: the folder that the kit installer unpacks (by default at
// ~/.aex, or at $AEX_HOME, which is also where aex keeps its data). It holds
// this CLI (`aex/aex.mjs`), the specs, the docs and the skills. `kit/README.md` in the protocols repository describes the
// layout; `kit/make-kit.ts` builds it. The SDK is not in the kit: agents
// take it from npm (sdk.ts).

import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** The characters the host allows in a kit version (so one is safe in a path). */
export const KIT_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

/**
 * The version of the kit at `kitRoot`, from its `VERSION` file, or "" when
 * the file is missing or does not hold a valid kit version.
 */
export async function readKitVersion(kitRoot: string): Promise<string> {
  const version = (
    await readFile(join(kitRoot, "VERSION"), "utf8").catch(() => "")
  ).trim();
  return KIT_VERSION.test(version) ? version : "";
}

/**
 * What `aex --version` prints: the CLI's own version, and the installed kit's
 * version when aex runs from a kit that has one.
 */
export async function aexVersionText(
  cliVersion: string,
  entry: string | undefined = process.argv[1],
  json = false,
): Promise<string> {
  const kitRoot = await findKitRoot(entry);
  const kit = kitRoot ? await readKitVersion(kitRoot) : "";
  if (json)
    return JSON.stringify(
      { version: cliVersion, kitVersion: kit || null },
      null,
      2,
    );
  return kit ? `${cliVersion} (aex kit ${kit})` : cliVersion;
}

async function isDirectory(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null))?.isDirectory() ?? false;
}

/**
 * The root of the kit this CLI runs from, or undefined when it is not running
 * from one (an npm install, or a clone). Only the running file decides: the
 * kit is the folder above the real path of `entry` (`<kit>/aex/aex.mjs`).
 * `$AEX_HOME` is not read: it says where aex keeps its data, and an npm aex
 * can have it set to an old kit's folder.
 */
export async function findKitRoot(
  entry: string | undefined = process.argv[1],
): Promise<string | undefined> {
  if (!entry) return undefined;
  let real: string;
  try {
    real = realpathSync(entry);
  } catch {
    return undefined;
  }
  // Not just any `<root>/aex/` folder: the file must be `aex/aex.mjs` itself.
  if (basename(real) !== "aex.mjs" || basename(dirname(real)) !== "aex")
    return undefined;
  const root = dirname(dirname(real));
  return (await isDirectory(join(root, "aex"))) ? root : undefined;
}
