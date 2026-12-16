// The SDK packages an agent names, at the versions this aex was built and
// tested with. aex is built in the same workspace as the SDK, so those are
// the versions in each SDK package's own package.json, which this build
// inlines. Agents take them from npm.
//
// Agents made by earlier versions of aex took the SDK as npm tarballs in
// their `vendor/` folder, named as `file:` dependencies. `aex sdk update`
// moves such an agent to npm versions and removes those tarballs. It also
// moves the SDK's earlier, unscoped package names to the current ones.

import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isJsonObject, parseJsonObjectText } from "@portal-protocol/core/v1";
import agentCore from "../../../packages/agent-core/package.json" with {
  type: "json",
};
import axeProtocol from "../../../packages/axe-protocol/package.json" with {
  type: "json",
};
import portalProtocol from "../../../packages/portal-protocol/package.json" with {
  type: "json",
};
import sceneLoop from "../../../packages/scene-loop/package.json" with {
  type: "json",
};

/** The SDK packages, in dependency order. */
export const SDK_PACKAGES = [
  "@portal-protocol/core",
  "@axe-protocol/core",
  "@5d-tech/agent-core",
  "@5d-tech/scene-loop",
] as const;

export type SdkPackage = (typeof SDK_PACKAGES)[number];

/** The SDK's earlier package names, and what each is called now. */
export const RENAMED_SDK_PACKAGES = new Map<string, SdkPackage>([
  ["portal-protocol", "@portal-protocol/core"],
  ["axe-protocol", "@axe-protocol/core"],
  ["axe-kit", "@5d-tech/agent-core"],
]);

/** The SDK packages' versions in this workspace, by name. */
const VERSIONS = new Map(
  [portalProtocol, axeProtocol, agentCore, sceneLoop].map((pkg) => [
    pkg.name,
    pkg.version,
  ]),
);

/** The version of `name` that this aex was built with. */
export function sdkVersion(name: SdkPackage): string {
  const version = VERSIONS.get(name);
  if (version === undefined) {
    throw new Error(`aex was built without ${name}`);
  }
  return version;
}

/** The dependencies naming `packages` at the versions this aex pins. */
export function sdkDependencies(packages: readonly SdkPackage[]) {
  return Object.fromEntries(packages.map((name) => [name, sdkVersion(name)]));
}

/** The folder where earlier versions of aex put an agent's SDK tarballs. */
export const VENDOR_DIR = "vendor";

/**
 * Whether `file` is an SDK tarball as earlier versions of aex vendored them:
 * npm's file name for one of the SDK packages.
 */
function isSdkTarball(file: string): boolean {
  if (!file.endsWith(".tgz")) return false;
  return [...SDK_PACKAGES, ...RENAMED_SDK_PACKAGES.keys()].some((name) =>
    file.startsWith(`${name.replace(/^@/, "").replace("/", "-")}-`),
  );
}

/** What `aex sdk update` changed. */
export interface SdkUpdateResult {
  /** The SDK dependencies now in package.json, by package name. */
  dependencies: Record<string, string>;
  /** The tarballs removed from `vendor/`. */
  removed: string[];
  /** Earlier package names replaced, as [old, new]. Imports still name them. */
  renamed: [string, SdkPackage][];
}

/**
 * `aex sdk update`: points the SDK packages an agent names at the versions
 * this aex pins, and removes the SDK tarballs from its `vendor/` folder.
 * Only the SDK packages the agent already names are touched; one named by an
 * earlier name is renamed in place.
 */
export async function updateAgentSdk(
  agentDir: string,
): Promise<SdkUpdateResult> {
  const pkgPath = join(agentDir, "package.json");
  const pkg = parseJsonObjectText(await readFile(pkgPath, "utf8"));
  if (!pkg) throw new Error(`${pkgPath} is not a JSON object`);
  const dependencies: Record<string, string> = {};
  const renamed: [string, SdkPackage][] = [];
  for (const field of ["dependencies", "devDependencies"]) {
    const deps = pkg[field];
    if (!isJsonObject(deps)) continue;
    const entries = Object.entries(deps).map(([name, range]) => {
      const current = RENAMED_SDK_PACKAGES.get(name);
      if (current === undefined) return [name, range];
      renamed.push([name, current]);
      return [current, range];
    });
    if (renamed.length > 0) pkg[field] = Object.fromEntries(entries);
    const named = pkg[field];
    if (!isJsonObject(named)) continue;
    for (const name of SDK_PACKAGES) {
      if (!(name in named)) continue;
      named[name] = sdkVersion(name);
      dependencies[name] = sdkVersion(name);
    }
  }
  if (Object.keys(dependencies).length === 0) {
    throw new Error(
      `${pkgPath} names no SDK package (${SDK_PACKAGES.join(", ")})`,
    );
  }
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

  const vendor = join(agentDir, VENDOR_DIR);
  const removed = (await readdir(vendor).catch(() => [])).filter(isSdkTarball);
  for (const file of removed) await rm(join(vendor, file));
  if (removed.length > 0 && (await readdir(vendor)).length === 0) {
    await rm(vendor, { recursive: true });
  }
  return { dependencies, removed, renamed };
}
