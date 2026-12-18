// Source-directory walker for `pack`: lists every file that goes into a
// bundle, in the bytewise path order the container requires, with the one
// piece of filesystem metadata the container preserves (the executable bit).
//
// With a `files` allowlist (axe/specs/file-format.md §5.1) the walker also
// records a decision for every path it visits, so `aex pack` can report what
// the allowlist kept and dropped instead of the author discovering a missing
// prompt at launch. The order of checks matters: a symlink is rejected only
// AFTER the allowlist has decided it ships, so the `.claude/skills` links that
// `npx skills add` creates stop breaking pack once the author excludes them.

import { lstatSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import { EXCLUDED_FROM_LOCK, RESERVED_FILES } from "../layout";
import { compileFilesFilter, type FilesFilter } from "./files-filter";

export interface FileEntry {
  /** Path relative to bundle root, forward slashes. */
  path: string;
  /** Absolute filesystem path. */
  absPath: string;
  size: number;
  /**
   * True when the source file has any execute bit (`0o111`). The packer
   * stores such a file with mode `0755`, every other file with `0644`; no
   * other mode information survives packing (axe/specs/file-format.md §3.3).
   */
  executable: boolean;
}

/**
 * What the walker did with one path:
 * - `included`: a file that ships (matched by a pattern, or everything ships
 *   because no allowlist was given);
 * - `excluded`: a file or symlink the allowlist dropped;
 * - `reserved`: `agent.json`, which ships regardless of the allowlist;
 * - `skipped`: a built-in skip, `node_modules/` and `.git/` directories or a
 *   generated file (`ai.lock.json`, `SIGNATURE.sigstore`);
 * - `pruned`: a directory the allowlist cannot match below, not read.
 */
export type WalkDecisionKind =
  | "included"
  | "excluded"
  | "reserved"
  | "skipped"
  | "pruned";

/** One visited path and the decision taken for it. */
export interface WalkDecision {
  /** Path relative to bundle root, forward slashes. */
  path: string;
  kind: WalkDecisionKind;
  /**
   * Index into `files` of the pattern that decided an `included` or
   * `excluded` file; null when no pattern matched (excluded as "not
   * matched"), when no allowlist was given, and for every other kind.
   */
  patternIndex: number | null;
  /** True for a symbolic link. Only an excluded symlink is ever recorded; an included one throws. */
  symlink: boolean;
  /** True for a directory (`skipped` or `pruned`); files and symlinks are false. */
  directory: boolean;
}

export interface WalkBundleOptions {
  /**
   * The manifest's `files` allowlist. Undefined packs every file, as before
   * the allowlist existed; an empty list packs only the reserved files.
   */
  files?: readonly string[];
}

/** The walk result: the files that ship plus the decision for every path seen. */
export interface WalkBundleResult {
  entries: FileEntry[];
  decisions: WalkDecision[];
}

/** Directory names the walker never descends into, at any depth. */
const SKIPPED_DIRECTORY_NAMES = new Set(["node_modules", ".git"]);
/** Root files that ship regardless of the allowlist. */
const ALWAYS_INCLUDED = new Set<string>([RESERVED_FILES.manifest]);

/** Converts a host path to the forward-slash form used inside bundles. */
function toPosix(p: string): string {
  return p.split(sep).join(posix.sep);
}

/** Sorts entries by bytewise ascending path, the container's entry order. */
export function sortByPath<T extends { path: string }>(entries: T[]): T[] {
  return entries
    .slice()
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Walks a bundle source directory and returns its files sorted by path.
 * `node_modules` and `.git` are skipped, the generated reserved files are
 * excluded, and an allowlist in `options.files` is applied. A symlink that
 * would ship is rejected (the container has no safe representation for it);
 * an excluded symlink is ignored. See `walkBundleWithDecisions` for the
 * per-path record behind the pack report.
 */
export async function walkBundle(
  rootDir: string,
  options: WalkBundleOptions = {},
): Promise<FileEntry[]> {
  return (await walkBundleWithDecisions(rootDir, options)).entries;
}

/**
 * `walkBundle`, plus a `WalkDecision` for every path the walk touched: each
 * file, each excluded symlink, each skipped or pruned directory. The
 * decisions are in visit order (bytewise within a directory, parents before
 * children); the entries are sorted by path.
 */
export async function walkBundleWithDecisions(
  rootDir: string,
  options: WalkBundleOptions = {},
): Promise<WalkBundleResult> {
  const entries: FileEntry[] = [];
  const decisions: WalkDecision[] = [];
  const filter = compileFilter(rootDir, options.files);

  /** Appends one decision; `symlink` and `directory` default to false. */
  function decide(
    path: string,
    kind: WalkDecisionKind,
    patternIndex: number | null = null,
    flags: { symlink?: boolean; directory?: boolean } = {},
  ): void {
    decisions.push({
      path,
      kind,
      patternIndex,
      symlink: flags.symlink === true,
      directory: flags.directory === true,
    });
  }

  /**
   * Decides a directory: a built-in skip or a pruned subtree is recorded and
   * not read; anything else is descended into. Workspace examples and agent
   * projects may have local package installs and a git checkout. Neither is
   * a portable bundle file, and both often contain symlinks that must not
   * make packing fail.
   */
  function shouldDescend(name: string, rel: string): boolean {
    if (SKIPPED_DIRECTORY_NAMES.has(name)) {
      decide(rel, "skipped", null, { directory: true });
      return false;
    }
    if (filter?.prunes(rel)) {
      decide(rel, "pruned", null, { directory: true });
      return false;
    }
    return true;
  }

  /**
   * Decides one file or symlink: generated reserved files are skipped, the
   * always-included root files ship, and everything else is put to the
   * allowlist. Only a file that ships is ever stat'd, so an excluded symlink
   * may dangle or point anywhere; a symlink that would ship is an error.
   */
  async function decideFile(
    rel: string,
    abs: string,
    symlink: boolean,
  ): Promise<void> {
    if (EXCLUDED_FROM_LOCK.has(rel)) {
      decide(rel, "skipped", null, { symlink });
      return;
    }
    const match = ALWAYS_INCLUDED.has(rel) ? undefined : filter?.match(rel);
    if (match !== undefined && !match.included) {
      decide(rel, "excluded", match.patternIndex, { symlink });
      return;
    }
    if (symlink) throw symlinkError(rel);
    if (ALWAYS_INCLUDED.has(rel)) decide(rel, "reserved");
    else decide(rel, "included", match?.patternIndex ?? null);
    entries.push(await fileEntry(rel, abs));
  }

  async function walk(dir: string): Promise<void> {
    const items = await readdir(dir, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const item of items) {
      const abs = join(dir, item.name);
      const rel = toPosix(relative(rootDir, abs));
      if (item.isDirectory()) {
        if (shouldDescend(item.name, rel)) await walk(abs);
        continue;
      }
      const symlink = item.isSymbolicLink();
      if (symlink || item.isFile()) await decideFile(rel, abs, symlink);
    }
  }

  await walk(rootDir);
  return { entries: sortByPath(entries), decisions };
}

/** The error for a symlink that would ship. */
function symlinkError(rel: string): Error {
  return new Error(`Symlinks are not allowed in bundles: ${rel}`);
}

/** Reads the size and executable bit of one regular file. */
async function fileEntry(rel: string, abs: string): Promise<FileEntry> {
  const s = await stat(abs);
  return {
    path: rel,
    absPath: abs,
    size: s.size,
    executable: (s.mode & 0o111) !== 0,
  };
}

/**
 * Compiles the allowlist against the source tree, or returns undefined when
 * there is none. Directory expansion asks the disk with `lstat`, so a symlink
 * to a directory is NOT expanded: the pattern then names the link itself,
 * which the walk rejects as a symlink that would ship.
 */
function compileFilter(
  rootDir: string,
  files: readonly string[] | undefined,
): FilesFilter | undefined {
  if (files === undefined) return undefined;
  return compileFilesFilter(files, (relDir) => {
    try {
      return lstatSync(join(rootDir, relDir)).isDirectory();
    } catch {
      return false;
    }
  });
}
