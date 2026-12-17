// Older packers inserted an AMD64 requirement into portable scripts. Only an
// explicit terminal choice can create a separate local agent from a release.
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BUNDLE_LIMITS,
  hashBytes,
  memorySource,
  packBundle,
  parseLockfile,
  RESERVED_FILES,
  serializeLockfile,
  type UnpackedBundle,
  validateBundle,
  ZIP_ENTRY_MODE_EXECUTABLE,
} from "@axe-protocol/core";
import { isJsonObject, parseJsonObjectText } from "@portal-protocol/core/v1";
import type { StagedBundle } from "./bundleStaging";
import type { PromptIO } from "./permissionPrompt";
import type { RunLocalAgentOptions } from "./run";

// This optional in-memory conversion needs room for the input, files and new archive.
const copyLimit = 64 * 1024 * 1024;

/** Restrict the offer to simple Bun releases with a possible native fast path. */
function candidate(opts: RunLocalAgentOptions, { manifest }: StagedBundle) {
  return (
    opts.tui &&
    !opts.yes &&
    !opts.appleVz &&
    !opts.fromExport &&
    opts.resume === undefined &&
    manifest.network === "*" &&
    manifest.env.target === "linux/amd64-glibc" &&
    !manifest.setup &&
    /^bun [\w./-]+\.[cm]?[jt]s$/u.test(manifest.entrypoint) &&
    manifest.env.requires.every((tool) => tool.split("@")[0] === "bun")
  );
}

/** Rebuild the manifest and its lock entry. Preserve all other file bytes and modes. */
async function repack({ files, modes }: UnpackedBundle) {
  const original = files.get(RESERVED_FILES.manifest);
  const lockBytes = files.get(RESERVED_FILES.lockfile);
  if (!original || !lockBytes) throw new Error("Missing bundle metadata.");
  const raw = parseJsonObjectText(new TextDecoder().decode(original));
  if (
    !raw?.env ||
    !isJsonObject(raw.env) ||
    raw.env.target !== "linux/amd64-glibc"
  )
    throw new Error("Missing AMD64 declaration in agent.json.");
  delete raw.env.target;
  const updated = Buffer.from(`${JSON.stringify(raw, null, 2)}\n`);
  const lock = parseLockfile(lockBytes);
  const record = lock.files.find(
    (entry) => entry.path === RESERVED_FILES.manifest,
  );
  if (!record) throw new Error("Missing agent.json lock entry.");
  record.size = updated.length;
  record.sha256 = hashBytes(updated);
  files.set(RESERVED_FILES.manifest, updated);
  files.set(RESERVED_FILES.lockfile, serializeLockfile(lock));
  return packBundle(
    Array.from(files, ([path, bytes]) => ({
      path,
      bytes,
      executable: modes.get(path) === ZIP_ENTRY_MODE_EXECUTABLE,
    })),
  );
}

/** Replace only the disposable staged file. The caller must drop the published identity. */
export async function offerPortableCopy(
  opts: RunLocalAgentOptions,
  staged: StagedBundle,
  digest: string,
  io: Pick<PromptIO, "isTTY" | "pick" | "warn">,
) {
  if (!candidate(opts, staged) || !io.isTTY || !io.pick) return;
  const path = join(staged.hostDir, staged.fileName);
  if ((await stat(path)).size > copyLimit) return;
  const input = await readFile(path);
  if (hashBytes(input) !== digest)
    throw new Error("The staged release changed after download.");
  const source = memorySource(input);
  const limits = { ...BUNDLE_LIMITS, maxTotalDecompressedBytes: copyLimit };
  const verified = await validateBundle(source, {
    limits,
    collectUnsignedUpToBytes: copyLimit,
    computeArchiveSha256: false,
    enforceSummaryLimit: false,
  });
  const bundle = verified.unpacked;
  if (!verified.ok || verified.signed || !bundle) return;
  // The absence of native libraries is a useful screen, never proof of portability.
  for (const [name, bytes] of bundle.files) {
    if (
      /\.(?:node|so(?:\.\d+)*|dylib|dll|exe)$/iu.test(name) ||
      (bytes[0] === 127 &&
        bytes[1] === 69 &&
        bytes[2] === 76 &&
        bytes[3] === 70)
    )
      return;
  }
  io.warn(
    "The published AMD64 release runs with Rosetta and filtered internet access.",
  );
  io.warn(
    "A local copy removes env.target and uses separate sessions and grants.",
  );
  io.warn("Native dependencies may fail on ARM64.");
  const selected = await io.pick("Which version should run?", [
    { value: "original", label: "Run the published release with Rosetta" },
    { value: "stop", label: "Stop" },
    { value: "copy", label: "Run a local ARM64 copy with internet" },
  ]);
  if (selected === "original") return;
  if (selected !== "copy")
    throw new Error("Run cancelled. The published bundle is unchanged.");
  const bytes = await repack(bundle);
  const result = await validateBundle(memorySource(bytes), {
    enforceSummaryLimit: false,
  });
  if (
    !result.ok ||
    !result.archiveSha256 ||
    !result.manifest ||
    result.manifest.env.target
  )
    throw new Error("Could not validate the local copy.");
  await writeFile(path, bytes);
  return { manifest: result.manifest, sha256: result.archiveSha256 };
}
