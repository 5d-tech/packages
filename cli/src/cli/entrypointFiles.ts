// The files an agent's `entrypoint` runs, and the ones its bundle lacks.
//
// `entrypoint` is a shell command (`sh -c`, in the bundle root), so it cannot
// be read exactly. This module picks only the words that are clearly bundle
// files: a command given as a relative path (`bin/serve`), and an argument
// that is a relative path ending in a script extension (`dist/agent.js`). A
// bundle that lacks one of them cannot start: the host boots it and the
// process exits before it serves its card. The usual cause is a publish
// before the build, which leaves the `files` allowlist matching nothing.

/** Extensions that mark an argument as a script the command runs. */
const SCRIPT_EXTENSIONS = /\.(?:[cm]?[jt]sx?|py|rb|sh|wasm)$/;

/** Shell words that are operators, not commands or arguments. */
const OPERATORS = new Set(["&&", "||", ";", "|", "&"]);

/**
 * A word as a bundle-relative path, or undefined when the word is not a plain
 * relative path: an option, an assignment, a variable, a glob, a URL, or a
 * path that is absolute, home-relative or leaves the bundle root.
 */
function relativePath(word: string): string | undefined {
  if (word === "" || word.startsWith("-")) return undefined;
  if (/[$=*?~`{}<>]/.test(word) || word.includes("://")) return undefined;
  if (word.startsWith("/")) return undefined;
  const path = word.replace(/^(?:\.\/)+/, "");
  if (path === "" || path.endsWith("/")) return undefined;
  if (path.split("/").some((part) => part === ".." || part === ""))
    return undefined;
  return path;
}

/** The bundle files that `entrypoint` runs, in the order it names them. */
export function entrypointFiles(entrypoint: string): string[] {
  const words = entrypoint
    .replace(/(&&|\|\||[;|&])/g, " $1 ")
    .split(/\s+/)
    .map((word) => word.replace(/^["']|["']$/g, ""));
  const found: string[] = [];
  let commandPosition = true;
  for (const word of words) {
    if (word === "") continue;
    if (OPERATORS.has(word)) {
      commandPosition = true;
      continue;
    }
    const isCommand = commandPosition;
    commandPosition = false;
    const path = relativePath(word);
    if (path === undefined) continue;
    const named = isCommand ? word.includes("/") : SCRIPT_EXTENSIONS.test(path);
    if (named && !found.includes(path)) found.push(path);
  }
  return found;
}

/**
 * The files that `entrypoint` runs and the bundle does not hold. Empty when
 * the manifest has a `setup` command, which may build them in the guest.
 */
export function missingEntrypointFiles(
  manifest: { entrypoint: string; setup?: string },
  bundlePaths: Iterable<string>,
): string[] {
  if (manifest.setup !== undefined) return [];
  const present = new Set(bundlePaths);
  return entrypointFiles(manifest.entrypoint).filter(
    (path) => !present.has(path),
  );
}

/** The publish error for a bundle that lacks files its entrypoint runs. */
export function missingEntrypointMessage(
  entrypoint: string,
  missing: readonly string[],
): string {
  const list = missing.join(", ");
  return [
    `the bundle does not hold ${list}, which entrypoint "${entrypoint}" runs, so the agent would exit as soon as it started.`,
    'Build the agent first (for example bun run build), and check that agent.json "files" admits the built files.',
  ].join("\n");
}
