// Builds the npm tarball of aex (@5d-tech/aex-cli) into dist/npm, without changing the
// private Bun workspace. pack-npm.mjs runs it after the SDK packages.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const out = join(root, "dist/npm");
const source = join(root, "cli");
const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));

const work = mkdtempSync(join(tmpdir(), "aex-npm-"));
try {
  const stage = join(work, "cli");
  mkdirSync(stage);
  execFileSync("bun", ["run", "build"], { cwd: source, stdio: "inherit" });
  cpSync(join(source, "dist"), join(stage, "dist"), { recursive: true });
  // The build leaves the skill out when vendor/protocols is missing.
  if (!existsSync(join(stage, "dist/skills/build-agent/SKILL.md"))) {
    throw new Error(
      "dist has no build-agent skill: clone protocols beside this repository and run `bun install` first",
    );
  }
  // CI transfers the signed helper from the Mac job. Local Mac packs build it in place.
  if (process.env.AEX_PACK_HELPER) {
    copyFileSync(process.env.AEX_PACK_HELPER, join(stage, "dist/aex-vz"));
  } else if (process.platform === "darwin" && process.arch === "arm64") {
    const home = join(work, "apple");
    for (const script of ["build.sh", "check-disk.sh"]) {
      execFileSync("/bin/bash", [join(source, "prototype/vz", script)], {
        env: { ...process.env, AEX_VZ_HOME: home },
        stdio: "inherit",
      });
    }
    copyFileSync(join(home, "aex-vz"), join(stage, "dist/aex-vz"));
  }
  const manifest = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    type: pkg.type,
    license: "Apache-2.0",
    engines: pkg.engines,
    repository: {
      type: "git",
      url: "git+https://github.com/5d-tech/packages.git",
      directory: "cli",
    },
    publishConfig: { access: "public" },
    // The build inlines everything else, the SDK included.
    dependencies: pkg.dependencies,
    optionalDependencies: pkg.optionalDependencies,
    bin: pkg.bin,
    files: pkg.files,
  };
  writeFileSync(
    join(stage, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  copyFileSync(join(root, "LICENSE"), join(stage, "LICENSE"));
  copyFileSync(join(source, "README.md"), join(stage, "README.md"));
  const file = execFileSync(
    "npm",
    ["pack", "--silent", "--ignore-scripts", "--pack-destination", work],
    { cwd: stage, encoding: "utf8" },
  ).trim();
  mkdirSync(out, { recursive: true });
  copyFileSync(join(work, file), join(out, file));
  console.log(join(out, file));
} finally {
  rmSync(work, { recursive: true, force: true });
}
