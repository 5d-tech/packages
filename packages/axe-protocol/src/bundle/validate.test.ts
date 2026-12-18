// Conformance tests for the streaming validator against the hostile-zip corpus.
//
// `validateBundle` is the single integrity checker. Each fixture is asserted
// through it (expecting a typed issue code); the memory and file source adapters
// are both exercised so they agree.

import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fx from "../../fixtures/generators";
import { fileSource, memorySource } from "./reader";
import { type BundleIssueCode, validateBundle } from "./validate";

function codes(result: {
  issues: { code: BundleIssueCode }[];
}): BundleIssueCode[] {
  return result.issues.map((i) => i.code);
}

async function withTempFile<T>(
  bytes: Uint8Array,
  fn: (path: string) => Promise<T>,
): Promise<T> {
  const path = join(
    tmpdir(),
    `axe-fixture-${bytes.byteLength}-${bytes[0] ?? 0}.axe`,
  );
  await writeFile(path, bytes);
  try {
    return await fn(path);
  } finally {
    await rm(path, { force: true });
  }
}

describe("validateBundle: enforceSummaryLimit", () => {
  test("false accepts a 141-character summary; the default refuses it", async () => {
    const bytes = await fx.overlongSummary();
    const relaxed = await validateBundle(memorySource(bytes), {
      enforceSummaryLimit: false,
    });
    expect(relaxed.ok).toBe(true);
    const strict = await validateBundle(memorySource(bytes));
    expect(strict.issues.map((i) => i.code)).toEqual([
      "ABOUT_SUMMARY_TOO_LONG",
    ]);
  });
});

describe("validateBundle — valid bundles", () => {
  test("accepts a well-formed small bundle (memory + file adapters agree)", async () => {
    const bytes = await fx.validSmall();
    const mem = await validateBundle(memorySource(bytes));
    expect(mem.ok).toBe(true);
    expect(mem.issues).toEqual([]);
    expect(mem.manifest?.name).toBe("fixture-agent");
    expect(mem.archiveSha256).toMatch(/^[0-9a-f]{64}$/);

    const fileResult = await withTempFile(bytes, (p) =>
      validateBundle(fileSource(p)),
    );
    expect(fileResult.ok).toBe(true);
    expect(fileResult.archiveSha256).toBe(mem.archiveSha256);
  });

  test("accepts a valid bundle with a multi-megabyte file", async () => {
    const result = await validateBundle(memorySource(await fx.validLarge()));
    expect(result.ok).toBe(true);
  });

  test("accepts a large ZIP64 bundle (>65534 entries)", async () => {
    const result = await validateBundle(
      memorySource(await fx.zip64ManyEntries()),
    );
    expect(result.ok).toBe(true);
    expect(result.entryCount).toBeGreaterThan(0xffff);
  }, 30_000);

  test("accepts a 0755 executable entry", async () => {
    const result = await validateBundle(
      memorySource(await fx.executableEntry()),
    );
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  test("accepts the S_IFREG-tagged attribute forms other tools write", async () => {
    const result = await validateBundle(
      memorySource(await fx.regularFileTaggedEntries()),
    );
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });
});

describe("validateBundle — hostile bundles", () => {
  const cases: Array<{
    name: string;
    make: () => Promise<Uint8Array>;
    code: BundleIssueCode;
  }> = [
    { name: "path traversal", make: fx.traversalPath, code: "ZIP_TRAVERSAL" },
    { name: "absolute path", make: fx.absolutePath, code: "ZIP_TRAVERSAL" },
    { name: "symlink attrs", make: fx.symlinkEntry, code: "ZIP_SYMLINK" },
    {
      name: "setuid mode",
      make: fx.unusualModeEntry,
      code: "ZIP_ENTRY_MODE",
    },
    {
      name: "directory mode",
      make: fx.directoryModeEntry,
      code: "ZIP_ENTRY_MODE",
    },
    {
      name: "non-SemVer version",
      make: fx.nonSemverVersion,
      code: "MANIFEST_VERSION_NOT_SEMVER",
    },
    {
      name: "summary over 140 characters",
      make: fx.overlongSummary,
      code: "ABOUT_SUMMARY_TOO_LONG",
    },
    { name: "zip bomb", make: fx.zipBomb, code: "BOMB_SUSPECTED" },
    {
      name: "undeclared file",
      make: fx.undeclaredFile,
      code: "UNDECLARED_FILE",
    },
    { name: "missing file", make: fx.missingFile, code: "MISSING_FILE" },
    { name: "hash mismatch", make: fx.hashMismatch, code: "HASH_MISMATCH" },
    { name: "size mismatch", make: fx.sizeMismatch, code: "SIZE_MISMATCH" },
    {
      name: "lying EOCD count",
      make: fx.lyingEocdCount,
      code: "ZIP_STRUCTURE",
    },
    { name: "comment trick", make: fx.commentTrick, code: "ZIP_STRUCTURE" },
    { name: "lying CD size", make: fx.lyingCdSize, code: "ZIP_STRUCTURE" },
    {
      name: "encrypted entry",
      make: fx.encryptedEntry,
      code: "ZIP_UNSUPPORTED",
    },
    {
      name: "overlapping entries",
      make: fx.overlappingEntries,
      code: "ZIP_OVERLAP",
    },
    { name: "path too long", make: fx.pathTooLong, code: "LIMIT_EXCEEDED" },
  ];

  for (const c of cases) {
    test(`validator flags ${c.name} as ${c.code}`, async () => {
      const bytes = await c.make();
      const result = await validateBundle(memorySource(bytes));
      expect(result.ok).toBe(false);
      expect(codes(result)).toContain(c.code);
    });
  }
});

describe("validateBundle — duplicate lockfile paths", () => {
  test("rejects a path listed twice before it reads any file data", async () => {
    const bytes = await fx.duplicateLockPaths(2000);
    const plain = memorySource(bytes);
    let reads = 0;
    const counted = {
      size: () => plain.size(),
      read: (offset: number, length: number) => {
        reads += 1;
        return plain.read(offset, length);
      },
    };
    const result = await validateBundle(counted);
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      {
        code: "LOCKFILE_INVALID",
        path: "ai.lock.json",
        message: "ai.lock.json lists SOUL.md more than once",
      },
    ]);
    // The directory walk and the two reserved files take a handful of reads;
    // inflating SOUL.md once per copy would take thousands.
    expect(reads).toBeLessThan(100);
  });
});

describe("validateBundle — zip-bomb budget", () => {
  test("aborts at the declared size, reporting the offending entry", async () => {
    const result = await validateBundle(memorySource(await fx.zipBomb()));
    const bomb = result.issues.find((i) => i.code === "BOMB_SUSPECTED");
    expect(bomb?.path).toBe("bomb.bin");
  });
});
