// Finds the files in a folder that name a path of the machine that built them,
// so the kit build can refuse to pack them. Only text files count: a file with
// a NUL byte is a binary and is skipped.

import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

/** A file under the folder, by its relative name, and which of the paths it names. */
export interface LocalPathHit {
  file: string;
  paths: string[];
}

/** Scans every text file under `dir` for each of `paths`; returns the files that name any. */
export async function findLocalPaths(
  dir: string,
  paths: string[],
): Promise<LocalPathHit[]> {
  const hits: LocalPathHit[] = [];
  for (const entry of await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const bytes = await readFile(path);
    if (bytes.includes(0)) continue;
    const text = bytes.toString("utf8");
    const found = paths.filter((local) => text.includes(local));
    if (found.length > 0)
      hits.push({ file: relative(dir, path), paths: found });
  }
  return hits;
}
