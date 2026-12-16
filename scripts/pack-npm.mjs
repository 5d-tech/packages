// Build publishable tarballs without changing the private Bun workspaces.
import { execFileSync } from "node:child_process";
import {
  accessSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";

const root = join(import.meta.dirname, "..");
const out = join(root, "dist/npm");
// In dependency order: npm publish runs through this list.
// Folder names under packages/.
const order = [
  "portal-protocol",
  "axe-protocol",
  "agent-core",
  "scene-loop",
  "pic-protocol",
];
const packages = order.map((folder) => {
  const directory = `packages/${folder}`;
  const source = join(root, directory);
  const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  return { source, directory, pkg };
});
const versions = new Map(packages.map(({ pkg }) => [pkg.name, pkg.version]));

function dependencies(ranges) {
  if (!ranges) return;
  return Object.fromEntries(
    Object.entries(ranges).map(([name, range]) => {
      if (!range.startsWith("workspace:")) return [name, range];
      const version = versions.get(name);
      if (!version) throw new Error(`No release version for ${name}`);
      return [name, version];
    }),
  );
}

// tsc preserves extensionless specifiers and .ts paths in declarations.
// Resolve only module references, leaving string literals in examples alone.
function nodeImports(dist) {
  for (const file of readdirSync(dist, { recursive: true })) {
    if (!file.endsWith(".js") && !file.endsWith(".d.ts")) continue;
    const path = join(dist, file);
    const original = readFileSync(path, "utf8");
    let text = original;
    const imports = ts.preProcessFile(original, true, true).importedFiles;
    for (const { fileName, pos, end } of imports.reverse()) {
      if (!fileName.startsWith(".")) continue;
      // A JSON module keeps its name: buildLibrary copied it beside the code.
      if (fileName.endsWith(".json")) {
        if (!existsSync(join(dirname(path), fileName))) {
          throw new Error(`Cannot resolve ${fileName} in ${path}`);
        }
        continue;
      }
      const stem = fileName.replace(/\.[jt]sx?$/, "");
      const target = [`${stem}.js`, `${stem}/index.js`].find((p) =>
        existsSync(join(dirname(path), p)),
      );
      if (!target || original.slice(pos + 1, end + 1) !== fileName) {
        throw new Error(`Cannot resolve ${fileName} in ${path}`);
      }
      text = text.slice(0, pos + 1) + target + text.slice(end + 1);
    }
    if (text !== original) writeFileSync(path, text);
  }
}

function buildLibrary(source, stage, pkg) {
  const dist = join(stage, "dist");
  execFileSync("bunx", ["tsc", "-p", "tsconfig.build.json", "--outDir", dist], {
    cwd: source,
    stdio: "inherit",
  });
  // tsc emits no JSON modules; copy the ones in src/ to the same place.
  for (const file of readdirSync(join(source, "src"), { recursive: true })) {
    if (!file.endsWith(".json")) continue;
    mkdirSync(dirname(join(dist, file)), { recursive: true });
    copyFileSync(join(source, "src", file), join(dist, file));
  }
  nodeImports(dist);
  const exports = {};
  for (const [key, path] of Object.entries(pkg.exports)) {
    const stem = path.replace(/^\.\/src\//, "./dist/").replace(/\.tsx?$/, "");
    const entry = { types: `${stem}.d.ts`, default: `${stem}.js` };
    for (const file of Object.values(entry)) accessSync(join(stage, file));
    exports[key] = entry;
  }
  return {
    files: ["dist"],
    exports,
    main: exports["."]?.default,
    types: exports["."]?.types,
  };
}

const work = mkdtempSync(join(tmpdir(), "aex-npm-"));
try {
  const tarballs = [];
  for (const { source, directory, pkg } of packages) {
    const stage = join(work, directory);
    mkdirSync(stage, { recursive: true });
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
        directory,
      },
      publishConfig: { access: "public" },
      dependencies: dependencies(pkg.dependencies),
      optionalDependencies: dependencies(pkg.optionalDependencies),
      peerDependencies: dependencies(pkg.peerDependencies),
      peerDependenciesMeta: pkg.peerDependenciesMeta,
      ...buildLibrary(source, stage, pkg),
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
    tarballs.push(file);
  }
  mkdirSync(out, { recursive: true });
  for (const file of tarballs) {
    copyFileSync(join(work, file), join(out, file));
    console.log(join(out, file));
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
