import { expect, test } from "bun:test";
import {
  type Lockfile,
  parseLockfile,
  serializeLockfile,
} from "@axe-protocol/core";

const sample: Lockfile = {
  lockfile_version: 1,
  bundle: { name: "demo", version: "1.2.3", manifest_version: 1 },
  files: [
    {
      path: "SOUL.md",
      sha256: "a".repeat(64),
      size: 10,
    },
    {
      path: "agent.json",
      sha256: "b".repeat(64),
      size: 42,
    },
    {
      path: "skills/one.md",
      sha256: "c".repeat(64),
      size: 1024,
    },
  ],
};

test("serialize is stable across runs", () => {
  const a = serializeLockfile(sample);
  const b = serializeLockfile(sample);
  expect(new TextDecoder().decode(a)).toEqual(new TextDecoder().decode(b));
});

test("serialize sorts files by path", () => {
  const scrambled: Lockfile = {
    ...sample,
    files: [...sample.files].reverse(),
  };
  const serialized = new TextDecoder().decode(serializeLockfile(scrambled));
  const soulIdx = serialized.indexOf("SOUL.md");
  const manifestIdx = serialized.indexOf("agent.json");
  const skillIdx = serialized.indexOf("skills/one.md");
  expect(soulIdx).toBeGreaterThan(-1);
  expect(manifestIdx).toBeGreaterThan(soulIdx);
  expect(skillIdx).toBeGreaterThan(manifestIdx);
});

test("parse round-trips serialize", () => {
  const bytes = serializeLockfile(sample);
  const parsed = parseLockfile(bytes);
  expect(parsed).toEqual(sample);
});

test("parse rejects wrong lockfile_version", () => {
  const bad = new TextEncoder().encode(
    JSON.stringify({
      lockfile_version: 999,
      bundle: { name: "x", version: "1", manifest_version: 1 },
      files: [],
    }),
  );
  expect(() => parseLockfile(bad)).toThrow(/unsupported lockfile_version/);
});

test("parse rejects non-hex digest", () => {
  const bad = new TextEncoder().encode(
    JSON.stringify({
      lockfile_version: 1,
      bundle: { name: "x", version: "1", manifest_version: 1 },
      files: [{ path: "a", sha256: "not-hex", size: 0 }],
    }),
  );
  expect(() => parseLockfile(bad)).toThrow(/sha256/);
});

test("round-trips special characters in strings", () => {
  const lock: Lockfile = {
    ...sample,
    files: [{ path: 'quote"and\\slash', sha256: "d".repeat(64), size: 1 }],
  };
  const bytes = serializeLockfile(lock);
  const round = parseLockfile(bytes);
  expect(round.files[0]?.path).toBe('quote"and\\slash');
});
