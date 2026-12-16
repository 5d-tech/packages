// The directory aex keeps its configuration and credentials in, and the
// one-time move from the directory earlier versions used.
//
// The directory is `$XDG_CONFIG_HOME/aex` (default `~/.config/aex`). Earlier
// versions used `~/.config/silver`. The first time aex reads or writes its
// configuration and the new directory does not exist yet, it copies the old
// `config.json` and `credentials/*.json` into the new directory, so a login
// made by an earlier version keeps working. It never deletes the old
// directory. After that, aex uses only the new directory.
//
// The copy is built in a temporary sibling directory and renamed into place,
// so two aex processes that start at the same time never see a half-copied
// directory: one rename wins, and the other process discards its copy.

import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Name of the configuration directory under the XDG config home. */
const CONFIG_DIR_NAME = "aex";

/** Name of the directory that versions before the rename used. */
const LEGACY_CONFIG_DIR_NAME = "silver";

/** Returns `$XDG_CONFIG_HOME`, or `~/.config` when it is unset or blank. */
function configHome(): string {
  return process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
}

/** Returns the aex configuration directory (`~/.config/aex` by default). */
export function aexConfigDir(): string {
  return join(configHome(), CONFIG_DIR_NAME);
}

/** Returns the directory earlier versions used (`~/.config/silver`). */
export function legacyConfigDir(): string {
  return join(configHome(), LEGACY_CONFIG_DIR_NAME);
}

/** Returns true when `path` exists (any kind of entry, links not followed). */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Returns true when `path` is a regular file (a link is not followed). */
async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

/** Copies one file and gives the copy owner-only permissions (0600). */
async function copyPrivateFile(from: string, to: string): Promise<void> {
  await copyFile(from, to);
  await chmod(to, 0o600);
}

/**
 * Copies `config.json` and every `credentials/*.json` from `legacyDir` into
 * `stagingDir`. Only regular files are copied, and temporary files that an
 * interrupted write left behind (`*.tmp-*`) are skipped.
 */
async function copyLegacyFiles(
  legacyDir: string,
  stagingDir: string,
): Promise<void> {
  const legacyConfig = join(legacyDir, "config.json");
  if (await isRegularFile(legacyConfig)) {
    await copyPrivateFile(legacyConfig, join(stagingDir, "config.json"));
  }

  const legacyCredentials = join(legacyDir, "credentials");
  let names: string[];
  try {
    names = await readdir(legacyCredentials);
  } catch {
    return;
  }
  const credentialFiles = names.filter((name) => name.endsWith(".json"));
  if (credentialFiles.length === 0) return;
  const stagingCredentials = join(stagingDir, "credentials");
  await mkdir(stagingCredentials, { mode: 0o700 });
  await chmod(stagingCredentials, 0o700);
  for (const name of credentialFiles) {
    const from = join(legacyCredentials, name);
    if (await isRegularFile(from)) {
      await copyPrivateFile(from, join(stagingCredentials, name));
    }
  }
}

/**
 * Makes sure the aex configuration directory is ready to use. When it does
 * not exist and the legacy directory does, copies the legacy configuration
 * and credentials into it first. Call this before every read or write of a
 * file in the directory. It does nothing after the new directory exists.
 */
export async function prepareConfigDir(): Promise<void> {
  const dir = aexConfigDir();
  if (await exists(dir)) return;
  const legacyDir = legacyConfigDir();
  if (!(await exists(legacyDir))) return;

  await mkdir(configHome(), { recursive: true });
  const stagingDir = await mkdtemp(join(configHome(), ".aex-migrate-"));
  try {
    await chmod(stagingDir, 0o700);
    await copyLegacyFiles(legacyDir, stagingDir);
    await rename(stagingDir, dir);
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true });
    // Another aex process moved its copy into place first: use that one.
    if (await exists(dir)) return;
    throw error;
  }
}
