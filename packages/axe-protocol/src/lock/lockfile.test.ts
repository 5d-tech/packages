// Unit tests for the bundle lockfile: hashing, deterministic JSON
// serialization, parsing/validation, and the disk-walking `buildLockfile`.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCKFILE_VERSION } from "../layout";
import {
  buildLockfile,
  hashBytes,
  hashFile,
  type Lockfile,
  parseLockfile,
  serializeLockfile,
} from "./lockfile";

const sample: Lockfile = {
  lockfile_version: LOCKFILE_VERSION,
  bundle: { name: "demo", version: "1.2.3", manifest_version: 1 },
  files: [
    { path: "SOUL.md", sha256: "a".repeat(64), size: 10 },
    { path: "agent.json", sha256: "b".repeat(64), size: 42 },
    { path: "skills/one.md", sha256: "c".repeat(64), size: 1024 },
  ],
};

describe("hashBytes", () => {
  test("is the well-known SHA-256 of the empty input", () => {
    expect(hashBytes(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test("accepts strings and is deterministic", () => {
    expect(hashBytes("hello")).toBe(hashBytes("hello"));
    expect(hashBytes("hello")).not.toBe(hashBytes("world"));
  });
});

describe("serializeLockfile", () => {
  test("is valid JSON, stable across runs, with a trailing newline", () => {
    const a = new TextDecoder().decode(serializeLockfile(sample));
    const b = new TextDecoder().decode(serializeLockfile(sample));
    expect(a).toBe(b);
    expect(a.endsWith("\n")).toBe(true);
    expect(() => JSON.parse(a)).not.toThrow();
  });

  test("sorts files by path regardless of input order", () => {
    const scrambled: Lockfile = {
      ...sample,
      files: [...sample.files].reverse(),
    };
    const text = new TextDecoder().decode(serializeLockfile(scrambled));
    const soulIdx = text.indexOf("SOUL.md");
    const manifestIdx = text.indexOf("agent.json");
    const skillIdx = text.indexOf("skills/one.md");
    expect(soulIdx).toBeGreaterThan(-1);
    expect(manifestIdx).toBeGreaterThan(soulIdx);
    expect(skillIdx).toBeGreaterThan(manifestIdx);
  });
});

describe("parseLockfile", () => {
  test("round-trips a serialized lockfile (accepts string or bytes)", () => {
    const bytes = serializeLockfile(sample);
    expect(parseLockfile(bytes)).toEqual(sample);
    expect(parseLockfile(new TextDecoder().decode(bytes))).toEqual(sample);
  });

  test("round-trips paths with special characters", () => {
    const lock: Lockfile = {
      ...sample,
      files: [{ path: 'quote"and\\slash', sha256: "d".repeat(64), size: 1 }],
    };
    expect(parseLockfile(serializeLockfile(lock)).files[0]?.path).toBe(
      'quote"and\\slash',
    );
  });

  test("rejects invalid JSON", () => {
    expect(() => parseLockfile("{ nope")).toThrow(
      /ai\.lock\.json: invalid JSON/,
    );
  });

  test("rejects an unsupported lockfile_version", () => {
    const bad = JSON.stringify({
      lockfile_version: 999,
      bundle: { name: "x", version: "1", manifest_version: 1 },
      files: [],
    });
    expect(() => parseLockfile(bad)).toThrow(/unsupported lockfile_version/);
  });

  test("rejects a missing bundle object", () => {
    const bad = JSON.stringify({
      lockfile_version: LOCKFILE_VERSION,
      files: [],
    });
    expect(() => parseLockfile(bad)).toThrow(/missing bundle/);
  });

  test("rejects a non-hex file digest", () => {
    const bad = JSON.stringify({
      lockfile_version: LOCKFILE_VERSION,
      bundle: { name: "x", version: "1", manifest_version: 1 },
      files: [{ path: "a", sha256: "not-hex", size: 0 }],
    });
    expect(() => parseLockfile(bad)).toThrow(/sha256/);
  });

  test("rejects a negative file size", () => {
    const bad = JSON.stringify({
      lockfile_version: LOCKFILE_VERSION,
      bundle: { name: "x", version: "1", manifest_version: 1 },
      files: [{ path: "a", sha256: "a".repeat(64), size: -1 }],
    });
    expect(() => parseLockfile(bad)).toThrow(/size/);
  });

  test("rejects a missing files array", () => {
    const bad = JSON.stringify({
      lockfile_version: LOCKFILE_VERSION,
      bundle: { name: "x", version: "1", manifest_version: 1 },
    });
    expect(() => parseLockfile(bad)).toThrow(/files array/);
  });
});

describe("buildLockfile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "axe-lock-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("hashes every walked file and sorts entries by path", async () => {
    await writeFile(join(dir, "agent.json"), "{}\n");
    await writeFile(join(dir, "SOUL.md"), "soul\n");
    await mkdir(join(dir, "skills"));
    await writeFile(join(dir, "skills", "one.md"), "one\n");

    const { lockfile, entries } = await buildLockfile({
      sourceDir: dir,
      bundle: { name: "demo", version: "1.0.0", manifest_version: 1 },
    });

    expect(lockfile.lockfile_version).toBe(LOCKFILE_VERSION);
    expect(lockfile.files.map((f) => f.path)).toEqual([
      "SOUL.md",
      "agent.json",
      "skills/one.md",
    ]);
    // The digest in the lockfile matches a direct hash of the file bytes.
    const soul = lockfile.files.find((f) => f.path === "SOUL.md");
    expect(soul?.sha256).toBe(await hashFile(join(dir, "SOUL.md")));
    expect(entries.length).toBe(3);
  });
});
