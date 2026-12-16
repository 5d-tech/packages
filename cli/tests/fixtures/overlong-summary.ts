// An agent file whose `about.summary` is over the 140 code point cap
// (axe/specs/file-format.md §5.1), and is otherwise valid: the lockfile
// matches its entries.

import { hashBytes, packBundle } from "@axe-protocol/core";

const encoder = new TextEncoder();

export async function overlongSummary(): Promise<Uint8Array> {
  const manifest = `{\n  "name": "fixture-agent",\n  "version": "1.0.0",\n  "manifestVersion": 1,\n  "about": { "summary": "${"a".repeat(141)}" },\n  "entrypoint": "bun agent.js"\n}\n`;
  const files = [
    { path: "SOUL.md", bytes: encoder.encode("be kind\n") },
    { path: "agent.json", bytes: encoder.encode(manifest) },
  ];
  const lockfile = `${JSON.stringify(
    {
      lockfile_version: 1,
      bundle: { name: "fixture-agent", version: "1.0.0", manifest_version: 1 },
      files: files.map(({ path, bytes }) => ({
        path,
        sha256: hashBytes(bytes),
        size: bytes.byteLength,
      })),
    },
    null,
    2,
  )}\n`;
  return await packBundle([
    ...files,
    { path: "ai.lock.json", bytes: encoder.encode(lockfile) },
  ]);
}
