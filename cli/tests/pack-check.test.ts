// Pack + check round-trip and the reproducibility guarantee.
//
// `check` is an integrity check (checksums vs lockfile + structure), not
// signature verification — bundles are unsigned. Tampering that also rewrites
// the lockfile hashes would pass; these tests cover the corruption/edit cases
// that checksums DO catch.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentManifestInput,
  memorySource,
  packBundle,
  parseLockfile,
  RESERVED_FILES,
  RETIRED_NETWORK_LIST_WARNING,
  readDirectory,
  removedVisualsWarning,
  serializeLockfile,
  unpackBundle,
} from "@axe-protocol/core";
import { checkSummaryLines, runCheck } from "../src/cli/check";
import { missingEntrypointMessage } from "../src/cli/entrypointFiles";
import { runInspect } from "../src/cli/inspect";
import { runPack } from "../src/cli/pack";
import { overlongSummary } from "./fixtures/overlong-summary";

let workDir: string;
let sourceDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "aex-"));
  sourceDir = join(workDir, "src");
  await mkdir(sourceDir);
  await mkdir(join(sourceDir, "skills"));
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"test-agent","version":"0.1.0","manifestVersion":1,"entrypoint":"bun agent.js"}\n`,
  );
  await writeFile(join(sourceDir, "SOUL.md"), "the soul\n");
  await writeFile(join(sourceDir, "SYSTEM.md"), "the system\n");
  await writeFile(join(sourceDir, "skills", "one.md"), "skill one\n");
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

test("pack + check round-trip", async () => {
  const out = join(workDir, "agent.axe");
  const result = await runPack({ sourceDir, outputPath: out });
  expect(result.fileCount).toBe(4);

  const checked = await runCheck({ bundlePath: out });
  expect(checked.bundleName).toBe("test-agent");
  expect(checked.bundleVersion).toBe("0.1.0");
  expect(checked.fileCount).toBe(4);
});

test("pack writes ./<name>.axe when no output path is given", async () => {
  const previousCwd = process.cwd();
  process.chdir(workDir);
  try {
    const result = await runPack({ sourceDir });
    expect(result.outputPath).toBe("./test-agent.axe");
    const checked = await runCheck({
      bundlePath: join(workDir, "test-agent.axe"),
    });
    expect(checked.bundleName).toBe("test-agent");
  } finally {
    process.chdir(previousCwd);
  }
});

test("pack replaces a symlink at the output path instead of writing through it", async () => {
  const victim = join(workDir, "victim.txt");
  await writeFile(victim, "do not touch\n");
  const out = join(workDir, "agent.axe");
  await symlink(victim, out);

  await runPack({ sourceDir, outputPath: out });

  expect(await readFile(victim, "utf8")).toBe("do not touch\n");
  expect((await lstat(out)).isSymbolicLink()).toBe(false);
  expect((await runCheck({ bundlePath: out })).bundleName).toBe("test-agent");
  // The temporary sibling is gone after the rename.
  expect((await readdir(workDir)).sort()).toEqual(
    ["agent.axe", "src", "victim.txt"].sort(),
  );
});

test("check reads an agent file by path, whatever its name", async () => {
  // The extension is not data: check opens the path it is given.
  for (const name of ["release.zip", "no-extension", "renamed.bundle"]) {
    const out = join(workDir, name);
    await runPack({ sourceDir, outputPath: out });
    const checked = await runCheck({ bundlePath: out });
    expect(checked.bundleName).toBe("test-agent");
  }
});

test("pack produces byte-identical bundles across runs (reproducibility)", async () => {
  const outA = join(workDir, "a.axe");
  const outB = join(workDir, "b.axe");
  await runPack({ sourceDir, outputPath: outA });
  await runPack({ sourceDir, outputPath: outB });
  const a = await readFile(outA);
  const b = await readFile(outB);
  expect(a.equals(b)).toBe(true);
});

test("pack emits a deterministic zip (1980-01-01, no extra fields, EOCD intact)", async () => {
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const bytes = await readFile(out);

  // EOCD signature is the last 22 bytes (we never emit an archive comment).
  const eocdOffset = bytes.length - 22;
  expect(bytes.readUInt32LE(eocdOffset)).toBe(0x06054b50);
  const totalEntries = bytes.readUInt16LE(eocdOffset + 10);
  const cdSize = bytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = bytes.readUInt32LE(eocdOffset + 16);
  expect(bytes.readUInt16LE(eocdOffset + 20)).toBe(0); // no comment
  // 4 source files + ai.lock.json
  expect(totalEntries).toBe(5);

  // Walk the central directory and assert every entry uses the deterministic shape.
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    expect(bytes.readUInt32LE(p)).toBe(0x02014b50);
    expect(bytes.readUInt16LE(p + 8)).toBe(0x0800); // UTF-8 bit
    expect(bytes.readUInt16LE(p + 10)).toBe(8); // Deflate
    expect(bytes.readUInt16LE(p + 12)).toBe(0x0000); // 00:00:00
    expect(bytes.readUInt16LE(p + 14)).toBe(0x0021); // 1980-01-01
    const nameLen = bytes.readUInt16LE(p + 28);
    expect(bytes.readUInt16LE(p + 30)).toBe(0); // no extra field
    expect(bytes.readUInt16LE(p + 32)).toBe(0); // no comment
    p += 46 + nameLen;
  }
  expect(p - cdOffset).toBe(cdSize);
});

test("inspect inflates only the lockfile", async () => {
  // Corrupt the compressed bytes of SOUL.md. A reader that inflates every
  // entry fails on it; inspect reads only ai.lock.json, so it still works.
  await writeFile(join(sourceDir, "SOUL.md"), "the soul ".repeat(200));
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const bytes = await readFile(out);
  const directory = await readDirectory(memorySource(bytes));
  const soul = directory.entries.find((entry) => entry.path === "SOUL.md");
  if (!soul) throw new Error("SOUL.md missing from the packed fixture");
  bytes.fill(0xff, soul.dataOffset, soul.dataOffset + soul.compressedSize);
  await writeFile(out, bytes);
  await expect(unpackBundle(bytes)).rejects.toThrow(/SOUL\.md/);

  const info = await runInspect(out);
  expect(info.lockfile.bundle.name).toBe("test-agent");
  expect(info.lockfile.files.map((f) => f.path)).toContain("SOUL.md");
});

test("inspect prints lockfile metadata without checking", async () => {
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const info = await runInspect(out);
  expect(info.lockfile.bundle.name).toBe("test-agent");
  expect(info.lockfile.files.length).toBe(4);
  expect(info.lockfile.files.map((f) => f.path)).toEqual([
    "SOUL.md",
    "SYSTEM.md",
    "agent.json",
    "skills/one.md",
  ]);
});

/** Repack a bundle after mutating its extracted file map. */
async function repackMutated(
  out: string,
  mutate: (files: Map<string, Uint8Array>) => void,
): Promise<string> {
  const { files } = await unpackBundle(new Uint8Array(await readFile(out)));
  mutate(files);
  const tampered = await packBundle(
    [...files.entries()].map(([path, bytes]) => ({ path, bytes })),
  );
  const tamperedPath = join(workDir, "tampered.axe");
  await writeFile(tamperedPath, tampered);
  return tamperedPath;
}

/**
 * Repack a bundle with `manifestText` as its `agent.json`, and a lockfile
 * that matches it: a bundle as an older `aex pack` wrote it.
 */
async function repackWithManifest(
  out: string,
  manifestText: string,
): Promise<string> {
  return repackMutated(out, (entries) => {
    const bytes = new TextEncoder().encode(manifestText);
    entries.set(RESERVED_FILES.manifest, bytes);
    const lockBytes = entries.get(RESERVED_FILES.lockfile);
    if (!lockBytes) throw new Error("test setup: lockfile missing");
    const lock = parseLockfile(lockBytes);
    const entry = lock.files.find(
      (file) => file.path === RESERVED_FILES.manifest,
    );
    if (!entry) throw new Error("test setup: agent.json not locked");
    entry.sha256 = createHash("sha256").update(bytes).digest("hex");
    entry.size = bytes.length;
    entries.set(RESERVED_FILES.lockfile, serializeLockfile(lock));
  });
}

/** Writes the fixture manifest with a different entrypoint and extra keys. */
async function writeEntrypointManifest(
  entrypoint: string,
  extra: Partial<AgentManifestInput> = {},
): Promise<void> {
  await writeFile(
    join(sourceDir, "agent.json"),
    `${JSON.stringify({ name: "test-agent", version: "0.1.0", manifestVersion: 1, entrypoint, ...extra })}\n`,
  );
}

test("pack warns when the entrypoint file is not built, and still writes the bundle", async () => {
  await writeEntrypointManifest("node dist/agent.js");
  const out = join(workDir, "agent.axe");
  const packed = await runPack({ sourceDir, outputPath: out });
  expect(packed.warnings).toEqual([
    "dist/agent.js isn't built yet — run npm run build, then pack again",
  ]);
  const { files } = await unpackBundle(new Uint8Array(await readFile(out)));
  expect(files.has("dist/agent.js")).toBe(false);
  expect(files.has(RESERVED_FILES.manifest)).toBe(true);
});

test("pack does not warn about the entrypoint once it is built", async () => {
  await writeEntrypointManifest("node dist/agent.js");
  await mkdir(join(sourceDir, "dist"));
  await writeFile(join(sourceDir, "dist", "agent.js"), "// built\n");
  const packed = await runPack({
    sourceDir,
    outputPath: join(workDir, "agent.axe"),
  });
  expect(packed.warnings).toEqual([]);
});

test("pack does not warn about the entrypoint when setup builds it in the guest", async () => {
  await writeEntrypointManifest("node dist/agent.js", {
    setup: "npm run build",
  });
  const packed = await runPack({
    sourceDir,
    outputPath: join(workDir, "agent.axe"),
  });
  expect(packed.warnings).toEqual([]);
});

test("pack warns that files leaves out a built entrypoint file", async () => {
  await writeEntrypointManifest("node dist/agent.js", { files: ["SOUL.md"] });
  await mkdir(join(sourceDir, "dist"));
  await writeFile(join(sourceDir, "dist", "agent.js"), "// built\n");
  const packed = await runPack({
    sourceDir,
    outputPath: join(workDir, "agent.axe"),
  });
  expect(packed.warnings).toEqual([
    "agent.json: files leaves out dist/agent.js, which entrypoint runs; add it to files",
  ]);
});

test("pack and check warn about a retired network host list, which reads as *", async () => {
  const listed = `{"name":"test-agent","version":"0.1.0","manifestVersion":1,"entrypoint":"bun agent.js","network":["api.example.com"]}\n`;
  await writeFile(join(sourceDir, "agent.json"), listed);
  await writeFile(join(sourceDir, "agent.js"), "// built\n");
  const out = join(workDir, "agent.axe");
  const packed = await runPack({ sourceDir, outputPath: out });
  expect(packed.warnings).toEqual([RETIRED_NETWORK_LIST_WARNING]);
  // Pack writes the normalized manifest, so its own bundle carries "*".
  const { files } = await unpackBundle(new Uint8Array(await readFile(out)));
  const manifest = files.get(RESERVED_FILES.manifest);
  expect(JSON.parse(new TextDecoder().decode(manifest)).network).toBe("*");
  expect((await runCheck({ bundlePath: out })).warnings).toEqual([]);

  // A bundle published before the form was retired still carries the list:
  // it passes the check, with the warning.
  const legacyPath = await repackWithManifest(out, listed);
  const checked = await runCheck({ bundlePath: legacyPath });
  expect(checked.warnings).toEqual([RETIRED_NETWORK_LIST_WARNING]);
});

test("pack and check warn about the removed visuals keys, which pack drops", async () => {
  const old = `{"name":"test-agent","version":"0.1.0","manifestVersion":1,"entrypoint":"bun agent.js","visuals":{"creatorColor":"#3e6a53","agentTextColor":"blue","coverSeed":491}}\n`;
  const warning = removedVisualsWarning(["agentTextColor", "coverSeed"]);
  await writeFile(join(sourceDir, "agent.json"), old);
  await writeFile(join(sourceDir, "agent.js"), "// built\n");
  const out = join(workDir, "agent.axe");
  const packed = await runPack({ sourceDir, outputPath: out });
  expect(packed.warnings).toEqual([warning]);
  // Pack writes the parsed manifest, so its own bundle has no removed key.
  const { files } = await unpackBundle(new Uint8Array(await readFile(out)));
  const manifest = files.get(RESERVED_FILES.manifest);
  expect(JSON.parse(new TextDecoder().decode(manifest)).visuals).toEqual({
    creatorColor: "#3e6a53",
  });
  expect((await runCheck({ bundlePath: out })).warnings).toEqual([]);

  // A bundle packed before the keys were removed still carries them: it
  // passes the check, with the warning.
  const oldPath = await repackWithManifest(out, old);
  expect((await runCheck({ bundlePath: oldPath })).warnings).toEqual([warning]);
});

test("check rejects a tampered file (checksum mismatch)", async () => {
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const tamperedPath = await repackMutated(out, (files) =>
    files.set("SOUL.md", new TextEncoder().encode("TAMPERED\n")),
  );
  await expect(runCheck({ bundlePath: tamperedPath })).rejects.toThrow(
    /sha256 mismatch/,
  );
});

test("check rejects an extra undeclared file", async () => {
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const tamperedPath = await repackMutated(out, (files) =>
    files.set("stowaway.md", new TextEncoder().encode("sneaky\n")),
  );
  await expect(runCheck({ bundlePath: tamperedPath })).rejects.toThrow(
    /undeclared file/,
  );
});

test("check rejects a missing file", async () => {
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const tamperedPath = await repackMutated(out, (files) =>
    files.delete("SYSTEM.md"),
  );
  await expect(runCheck({ bundlePath: tamperedPath })).rejects.toThrow(
    /missing file/,
  );
});

test("check rejects a lockfile that lies about a file's digest", async () => {
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const tamperedPath = await repackMutated(out, (files) => {
    const lockBytes = files.get(RESERVED_FILES.lockfile);
    if (!lockBytes) throw new Error("test setup: lockfile missing");
    const lock = parseLockfile(lockBytes);
    const firstFile = lock.files[0];
    if (!firstFile) throw new Error("test setup: no files in lockfile");
    firstFile.sha256 = "0".repeat(64); // declare a wrong digest
    files.set(RESERVED_FILES.lockfile, serializeLockfile(lock));
  });
  await expect(runCheck({ bundlePath: tamperedPath })).rejects.toThrow(
    /sha256 mismatch/,
  );
});

test("pack preserves the executable bit as a 0755 entry and nothing else", async () => {
  await writeFile(join(sourceDir, "run.sh"), "#!/bin/sh\necho hi\n");
  await chmod(join(sourceDir, "run.sh"), 0o755);
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const { modes } = await unpackBundle(new Uint8Array(await readFile(out)));
  expect(modes.get("run.sh")).toBe(0o755);
  expect(modes.get("SOUL.md")).toBe(0o644);
  // The check accepts the executable entry like any other.
  const checked = await runCheck({ bundlePath: out });
  expect(checked.fileCount).toBe(5);
});

test("a mode change alone changes the packed bytes; unchanged source reproduces them", async () => {
  await writeFile(join(sourceDir, "run.sh"), "#!/bin/sh\n");
  await chmod(join(sourceDir, "run.sh"), 0o644);
  const plainA = join(workDir, "plain-a.axe");
  const plainB = join(workDir, "plain-b.axe");
  await runPack({ sourceDir, outputPath: plainA });
  await runPack({ sourceDir, outputPath: plainB });
  expect((await readFile(plainA)).equals(await readFile(plainB))).toBe(true);

  await chmod(join(sourceDir, "run.sh"), 0o755);
  const executable = join(workDir, "exec.axe");
  await runPack({ sourceDir, outputPath: executable });
  const plainBytes = await readFile(plainA);
  const executableBytes = await readFile(executable);
  expect(plainBytes.equals(executableBytes)).toBe(false);
  // Only the mode differs: same length, same lockfile (the mode is not hashed).
  expect(plainBytes.length).toBe(executableBytes.length);
  const lockA = (await unpackBundle(new Uint8Array(plainBytes))).files.get(
    RESERVED_FILES.lockfile,
  );
  const lockB = (await unpackBundle(new Uint8Array(executableBytes))).files.get(
    RESERVED_FILES.lockfile,
  );
  expect(lockA).toEqual(lockB);
});

test("pack refuses a non-SemVer version with a message naming the field", async () => {
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"test-agent","version":"1","manifestVersion":1,"entrypoint":"bun agent.js"}\n`,
  );
  await expect(
    runPack({ sourceDir, outputPath: join(workDir, "agent.axe") }),
  ).rejects.toThrow(/agent\.json: version "1" is not a SemVer version/);
});

test("pack rewrites a legacy-shape manifest into the current shape", async () => {
  await writeFile(
    join(sourceDir, "agent.json"),
    `${JSON.stringify({
      name: "test-agent",
      version: "0.1.0",
      manifestVersion: 1,
      runtime: {
        harness: "custom",
        capabilities: { memory: ["owned"] },
        customConfig: { buildCommand: "make", entrypoint: "./run" },
      },
    })}\n`,
  );
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const { files } = await unpackBundle(new Uint8Array(await readFile(out)));
  const packed = JSON.parse(
    new TextDecoder().decode(files.get(RESERVED_FILES.manifest)),
  );
  expect(packed.runtime).toEqual({
    memory: ["owned"],
    mcp: {},
    web: [],
    userSummary: [],
    pay: [],
  });
  expect(packed.entrypoint).toBe("./run");
  expect(packed.setup).toBe("make");
  expect(packed.protocol).toBe("portal.v1");
  expect(packed).not.toHaveProperty("harness");
  // The check still passes: the lockfile was re-hashed over the rewritten bytes.
  await runCheck({ bundlePath: out });
});

test("pack fails when agent.json is missing", async () => {
  await rm(join(sourceDir, "agent.json"));
  await expect(
    runPack({ sourceDir, outputPath: join(workDir, "agent.axe") }),
  ).rejects.toThrow(/agent\.json/);
});

test("check accepts an already-published bundle whose summary is over the cap", async () => {
  const path = join(workDir, "old.axe");
  await writeFile(path, await overlongSummary());
  const checked = await runCheck({ bundlePath: path });
  expect(checked.bundleName).toBe("fixture-agent");
});

test("check of a built folder passes and writes no .axe", async () => {
  await writeFile(join(sourceDir, "agent.js"), "// built\n");
  const before = await readdir(workDir);
  const sourceBefore = await readdir(sourceDir);
  const checked = await runCheck({ bundlePath: sourceDir });
  expect(checked).toMatchObject({
    bundleName: "test-agent",
    bundleVersion: "0.1.0",
    fileCount: 5,
    folder: true,
  });
  expect(await readdir(workDir)).toEqual(before);
  expect(await readdir(sourceDir)).toEqual(sourceBefore);
});

test("check of a packed file does not report a folder", async () => {
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  expect((await runCheck({ bundlePath: out })).folder).toBeUndefined();
});

test("check summary on a folder names what it checks, not the checksum note", async () => {
  await writeFile(join(sourceDir, "agent.js"), "// built\n");
  const lines = checkSummaryLines(await runCheck({ bundlePath: sourceDir }));
  expect(lines).toEqual([
    "✓ integrity check passed: test-agent@0.1.0",
    "  files: 5",
    "  note: on a folder this checks structure, the manifest and the size caps",
  ]);
});

test("check summary on a packed file keeps the checksum note", async () => {
  const out = join(workDir, "agent.axe");
  await runPack({ sourceDir, outputPath: out });
  const lines = checkSummaryLines(await runCheck({ bundlePath: out }));
  expect(lines).toEqual([
    "✓ integrity check passed: test-agent@0.1.0",
    "  files: 4",
    "  note: checks checksums against the lockfile; not tamper-proof (bundles are unsigned)",
  ]);
});

test("check of a folder without agent.json gives run's error", async () => {
  await rm(join(sourceDir, "agent.json"));
  await expect(runCheck({ bundlePath: sourceDir })).rejects.toThrow(
    `Missing agent.json in ${sourceDir}`,
  );
});

test("check of a missing path gives run's sentence", async () => {
  const missing = join(workDir, "nope.axe");
  await expect(runCheck({ bundlePath: missing })).rejects.toThrow(
    `No such bundle or directory: ${missing}`,
  );
});

test("check keeps the real error when stat fails for a reason other than a missing path", async () => {
  // A symlink that points at itself makes stat fail with ELOOP on every OS,
  // without needing root-only permission tricks.
  const loop = join(workDir, "loop");
  await symlink(loop, loop);
  const err = await runCheck({ bundlePath: loop }).then(
    () => undefined,
    (e) => e,
  );
  expect(err).toMatchObject({ code: "ELOOP" });
  expect(err.message).not.toContain("No such bundle");
});

test("check of a path under a regular file is still a missing path", async () => {
  const under = join(sourceDir, "SOUL.md", "x");
  await expect(runCheck({ bundlePath: under })).rejects.toThrow(
    `No such bundle or directory: ${under}`,
  );
});

test("check of a folder whose entrypoint is not packed is refused as run refuses it", async () => {
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"test-agent","version":"0.1.0","manifestVersion":1,"entrypoint":"bun dist/agent.js","files":["SOUL.md"]}\n`,
  );
  await expect(runCheck({ bundlePath: sourceDir })).rejects.toThrow(
    "dist/agent.js",
  );
});

test("check of an unbuilt folder with no files list is refused as publish refuses it", async () => {
  // The default fixture has no `files` and no agent.js: nothing built it.
  await expect(runCheck({ bundlePath: sourceDir })).rejects.toThrow(
    missingEntrypointMessage("bun agent.js", ["agent.js"]),
  );
});

test("check of a folder with a setup command may build the entrypoint later", async () => {
  await writeFile(
    join(sourceDir, "agent.json"),
    `{"name":"test-agent","version":"0.1.0","manifestVersion":1,"entrypoint":"bun agent.js","setup":"bun run build"}\n`,
  );
  expect((await runCheck({ bundlePath: sourceDir })).folder).toBe(true);
});
