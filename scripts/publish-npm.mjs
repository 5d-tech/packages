// Publishes the tarballs that pack-npm.mjs wrote to dist/npm, in dependency
// order, skipping any name and version npm already has.
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const dist = join(import.meta.dirname, "../dist/npm");
// pack-npm.mjs packs in dependency order; the file names keep it only by
// chance, so the order is spelled out here.
const order = [
  "@portal-protocol/core",
  "@axe-protocol/core",
  "@5d-tech/agent-core",
  "@5d-tech/scene-loop",
  "@pic-protocol/core",
  "@5d-tech/aex-cli",
];
const files = readdirSync(dist).filter((file) => file.endsWith(".tgz"));

for (const name of order) {
  const prefix = `${name.replace("@", "").replace("/", "-")}-`;
  const file = files.find(
    (f) => f.startsWith(prefix) && /^\d/.test(f.slice(prefix.length)),
  );
  if (!file) throw new Error(`dist/npm has no tarball for ${name}`);
  const version = file.slice(prefix.length, -".tgz".length);
  const seen = spawnSync("npm", ["view", `${name}@${version}`, "version"], {
    encoding: "utf8",
  });
  if (seen.status === 0 && seen.stdout.trim() === version) {
    console.log(`${name}@${version} is already on npm`);
    continue;
  }
  execFileSync("npm", ["publish", join(dist, file), "--access", "public"], {
    stdio: "inherit",
  });
}
