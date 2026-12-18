// Declared file access for a scene: the folder prefixes a `setScene` may name
// in `fileAccess`, so that the scene reads the session's current files under
// them at the relative URL `files/<path>` (Portal.md, "Declared file
// access"). The shared vectors in portal/specs/scene-wire-vectors.json
// check these rules.
//
// Pure and runtime-neutral: the wire reader, a scene host, and the bridge use
// it. A host serves only the files this module says a scene may read.

import { encodeFilePath, isUploadPath, validFilePath } from "./files.ts";
import type { JsonValue } from "./types.ts";

/** Most prefixes one `fileAccess` may declare. */
export const SCENE_FILE_ACCESS_MAX_PREFIXES = 16;

/** The URL folder, relative to an installation's base, of the session files
 * a scene reads. No bundle path starts with it. */
export const SCENE_FILES_URL_FOLDER = "files";

/**
 * True for one declared prefix: a valid file path followed by `/`, at most
 * 1,024 bytes in all. A prefix in the upload folder must be exactly
 * `uploads/`, so a scene reads either every upload or none.
 */
export function validSceneFileAccessPrefix(
  value: JsonValue | undefined,
): value is string {
  if (String(value) !== value || !value.endsWith("/")) return false;
  const folder = value.slice(0, -1);
  if (!validFilePath(folder)) return false;
  if (new TextEncoder().encode(value).byteLength > 1024) return false;
  return !isUploadPath(value) || value === "uploads/";
}

/**
 * Parses a `fileAccess` value: an array of at most
 * `SCENE_FILE_ACCESS_MAX_PREFIXES` valid prefixes, each once. Returns a copy,
 * or undefined when any rule is broken (which makes the whole event invalid).
 * An empty array is valid and declares nothing.
 */
export function parseSceneFileAccess(
  value: JsonValue | undefined,
): string[] | undefined {
  if (!Array.isArray(value) || value.length > SCENE_FILE_ACCESS_MAX_PREFIXES)
    return undefined;
  const prefixes: string[] = [];
  for (const item of value) {
    if (!validSceneFileAccessPrefix(item) || prefixes.includes(item))
      return undefined;
    prefixes.push(item);
  }
  return prefixes;
}

/** True when a file path is under one of the prefixes, compared as bytes. */
export function sceneFileAccessAllows(
  prefixes: readonly string[] | undefined,
  path: string,
): boolean {
  return (prefixes ?? []).some((prefix) => path.startsWith(prefix));
}

/** True when the declaration lets the scene read the user's uploads. A host
 * says so plainly in the approval question. */
export function sceneFileAccessIncludesUploads(
  prefixes: readonly string[] | undefined,
): boolean {
  return (prefixes ?? []).includes("uploads/");
}

/** The URL path, relative to the installation's base, at which a scene reads
 * a session file: `files/` and the canonically encoded path. */
export function sceneFileUrlPath(path: string): string {
  return `${SCENE_FILES_URL_FOLDER}/${encodeFilePath(path)}`;
}
