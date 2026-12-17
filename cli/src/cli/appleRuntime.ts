// The installed file selects a complete Apple VM runtime for each prepared OCI index.
// The first entry is the default. An empty marker belongs to the original flat layout.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const catalog = z
  .array(
    z.object({
      digest: z.string().regex(/^[a-f0-9]{64}$/u),
      directory: z.string().regex(/^runtime-[A-Za-z0-9]{6}$/u),
    }),
  )
  .min(1);

/** Read one immutable snapshot. A missing marker also supports manual AEX_VZ_HOME setups. */
export function installedRuntimes(home: string): z.infer<typeof catalog> {
  let raw: string;
  try {
    raw = readFileSync(join(home, "installed"), "utf8");
  } catch (error) {
    if (Object(error).code === "ENOENT") return [];
    throw error;
  }
  if (raw === "") return [];
  return catalog.parse(JSON.parse(raw));
}

/** Pin all paths for this run before reading its index, receipt, kernel or helper. */
export function runtimeDirectory(home: string, configured?: string | null) {
  const versions = installedRuntimes(home);
  const version =
    configured == null
      ? versions[0]
      : versions.find(({ digest }) => configured.endsWith(`@sha256:${digest}`));
  // Older explicitly prepared indices remain usable with their original flat helper.
  return version ? join(home, version.directory) : home;
}
