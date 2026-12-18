// Builds the aex kit: a zip that a person downloads, unzips, and installs
// at $AEX_HOME by running the aex-kit/install.sh inside it.
//
//   bun kit/make-kit.ts [--out <dir>]      (default: dist/kit)
//   bun kit/make-kit.ts --release           (kit/release, checked in)
//
// The kit holds aex, built from this repository, and a subset of 5d-tech/protocols
// (the vendor/protocols submodule) at the same paths, so a path in a spec or a
// skill means the same file in both. The SDK and the example agents are not
// in it: agents take the SDK from npm, and the examples are in 5d-tech/agents.
// Plus:
//   - aex/aex.mjs and aex/package.json: the CLI, built for Node, and its
//     external dependencies (microsandbox and playwright-core). The installer
//     runs `npm install` there.
//   - docs/out: the docs site's static export, which `aex docs` serves, built
//     from vendor/protocols/docs (this runs `bun install` there first).
//   - README.md, AGENTS.md (CLAUDE.md links to it), install.sh, VERSION.
//
// Only files that git tracks in vendor/protocols and that KIT_PATHS names are
// copied, so a new folder there stays out of the kit until it is added here.
// The kit carries the protocols commit the submodule is pinned at.
//
// Before zipping, the build scans the kit's text files for this repository's
// path, the home folder and the temp folder, and fails if any names them.
//
// Output in <out>: aex-kit-<version>.zip, and `latest`, which holds the
// version, so a host can find the zip.
//
// --release writes kit/release/aex-kit.zip and kit/release/VERSION instead,
// for checking in: a host that vendors this repository serves that file. It
// refuses a tree with uncommitted changes, so VERSION always names a commit.

import { spawnSync } from "node:child_process";
import {
  copyFile,
  cp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
  parseJsonObjectText,
} from "@portal-protocol/core/v1";
import { type JsonField, jsonString } from "../cli/src/cli/json.ts";

const repo = join(import.meta.dir, "..");
const protocols = join(repo, "vendor", "protocols");

/** Paths in 5d-tech/protocols (folders or files) copied into the kit as they are. */
const KIT_PATHS = [
  "LICENSE",
  "tsconfig.base.json",
  "portal/specs",
  "axe/specs",
  // The docs site's source: Markdown (MDX) to read offline.
  "docs/content/pages",
  ".agents/skills/build-agent",
  "bundle-skills",
  "tools/scene-host",
];

/** Files that never go in the kit: notes for contributors. */
function excluded(path: string): boolean {
  const base = path.split("/").pop() ?? "";
  return base === "AGENTS.md" || base === "CLAUDE.md";
}

function run(cmd: string, args: string[], cwd: string): string {
  const result = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} (in ${cwd}) failed:\n${result.stderr}${result.stdout}`,
    );
  }
  return result.stdout;
}

/** Reads a package.json, which must hold a JSON object. */
async function readPackageJson(path: string): Promise<JsonObject> {
  const pkg = parseJsonObjectText(await readFile(path, "utf8"));
  if (!pkg) throw new Error(`${path} is not a JSON object`);
  return pkg;
}

/** A string field of a package.json that must be there, such as `version`. */
function requiredString(pkg: JsonObject, field: string, path: string): string {
  const value = jsonString(pkg[field]);
  if (value === undefined) throw new Error(`${path} has no string "${field}"`);
  return value;
}

/** A field that maps names to strings (dependencies, exports), as a Map. */
function stringMap(field: JsonField): Map<string, string> {
  const map = new Map<string, string>();
  if (!isJsonObject(field)) return map;
  for (const [key, value] of Object.entries(field)) {
    const text = jsonString(value);
    if (text !== undefined) map.set(key, text);
  }
  return map;
}

async function writeJson(path: string, value: JsonValue): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

const args = process.argv.slice(2);
const release = args.includes("--release");
const outIndex = args.indexOf("--out");
const out = release
  ? join(repo, "kit", "release")
  : ((outIndex >= 0 ? args[outIndex + 1] : undefined) ??
    join(repo, "dist", "kit"));

const sha = run("git", ["rev-parse", "--short", "HEAD"], repo).trim();
const dirty =
  run("git", ["status", "--porcelain", "--untracked-files=no"], repo).trim() !==
  "";
if (release && dirty) {
  throw new Error(
    "--release needs a tree with no uncommitted changes, so VERSION names a commit; commit or stash them first",
  );
}
const cliPkgPath = join(repo, "cli/package.json");
const cliPkg = await readPackageJson(cliPkgPath);
const stamp = `${sha}${dirty ? ".dirty" : ""}`;
const version = `${requiredString(cliPkg, "version", cliPkgPath)}-${stamp}`;

const work = join(out, ".work");
const kit = join(work, "aex-kit");
// A release folder is checked in with its README, so clear only the work
// folder there; any other output folder is the script's alone.
await rm(release ? work : out, { recursive: true, force: true });
await mkdir(kit, { recursive: true });

// 1. The CLI.
run("bun", ["run", "build"], join(repo, "cli"));
await mkdir(join(kit, "aex"));
await copyFile(join(repo, "cli/dist/aex.mjs"), join(kit, "aex/aex.mjs"));
await cp(join(repo, "cli/dist/scenes"), join(kit, "aex/scenes"), {
  recursive: true,
  filter: (source) => !source.endsWith("/raw/dist"),
});
const scenes = join(kit, "aex/scenes");
run("sh", ["raw/build-pixel.sh", "--kit"], scenes);
for (const name of ["install-scenes.sh", "electron.sha256"])
  await copyFile(join(repo, "kit", name), join(scenes, name));
await writeJson(join(kit, "aex/package.json"), {
  name: "aex-kit-cli",
  version,
  private: true,
  description:
    "aex, built for Node. The kit installer runs `npm install` here.",
  bin: { aex: "./aex.mjs" },
  engines: { node: ">=22" },
  dependencies: Object.fromEntries(stringMap(cliPkg.dependencies)),
  optionalDependencies: Object.fromEntries(
    stringMap(cliPkg.optionalDependencies),
  ),
});

// 2. The protocols files, at the same paths.
const tracked = run("git", ["ls-files", "-z", "--", ...KIT_PATHS], protocols)
  .split("\0")
  .filter((path) => path !== "" && !excluded(path));
if (tracked.length === 0) {
  throw new Error(
    `${protocols} holds none of the kit's files: run \`git submodule update --init\``,
  );
}
for (const path of tracked) {
  await mkdir(join(kit, dirname(path)), { recursive: true });
  await cp(join(protocols, path), join(kit, path), { verbatimSymlinks: true });
}

// The docs site, built: `aex docs` serves it on loopback, offline. The
// Markdown source ships above (docs/content/pages); this is the static export.
run("bun", ["install", "--frozen-lockfile"], protocols);
run("bun", ["run", "build"], join(protocols, "docs"));
await cp(join(protocols, "docs", "out"), join(kit, "docs", "out"), {
  recursive: true,
});

// 3. The kit's own files.
await copyFile(join(repo, "kit/README.md"), join(kit, "README.md"));
await copyFile(join(repo, "kit/AGENTS.md"), join(kit, "AGENTS.md"));
await symlink("AGENTS.md", join(kit, "CLAUDE.md"));
await copyFile(join(repo, "kit/install.sh"), join(kit, "install.sh"));
await writeFile(join(kit, "VERSION"), `${version}\n`);

// 4. Refuse to pack this machine's paths. Any text file that names the repo,
// the home folder or the temp folder leaked from the build, so the build fails.
const localPaths = [repo, homedir(), await realpath(tmpdir())];
const leaks: string[] = [];
for (const entry of await readdir(kit, {
  recursive: true,
  withFileTypes: true,
})) {
  if (!entry.isFile()) continue;
  const path = join(entry.parentPath, entry.name);
  const bytes = await readFile(path);
  if (bytes.includes(0)) continue; // a binary
  const text = bytes.toString("utf8");
  const found = localPaths.filter((local) => text.includes(local));
  if (found.length > 0) leaks.push(`${path.slice(kit.length + 1)}: ${found}`);
}
if (leaks.length > 0) {
  throw new Error(`the kit names paths of this machine:\n${leaks.join("\n")}`);
}

// 5. The zip, and the version beside it.
const zipName = release ? "aex-kit.zip" : `aex-kit-${version}.zip`;
const versionName = release ? "VERSION" : "latest";
// zip adds to an archive that exists, so a release replaces the old one.
await rm(join(out, zipName), { force: true });
run("zip", ["-qry", join(out, zipName), "aex-kit"], work);
await writeFile(join(out, versionName), `${version}\n`);
await rm(work, { recursive: true, force: true });

console.log(
  `aex kit ${version}${dirty ? " (built from uncommitted changes)" : ""}`,
);
for (const file of [zipName, versionName]) {
  console.log(`  ${join(out, file)}`);
}
