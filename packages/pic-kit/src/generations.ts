// Durable image idempotency records with separate bounded response files and explicit crash outcomes.
import { createHash } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readPrivate, withFileLock, writePrivate } from "./storage";

export type GenerationClaim =
  | { kind: "started" | "pending" | "conflict" | "expired" }
  | { kind: "complete"; status: number; body: string };
export interface GenerationStore {
  claim(runId: string, key: string, digest: string): Promise<GenerationClaim>;
  finish(
    runId: string,
    key: string,
    digest: string,
    response: { status: number; body: string },
  ): Promise<void>;
}
const Entry = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  digest: z.string(),
  started: z.number(),
  completed: z.number().optional(),
  status: z.number().optional(),
});
const Index = z.array(Entry).max(1024);
/** Hashes run-scoped opaque keys into filenames, never incorporating request content. */
function recordId(runId: string, key: string): string {
  return createHash("sha256").update(`${runId}\0${key}`).digest("hex");
}
/** Keeps results at least an hour and tombstones a day; uncertain work is never started twice. */
export function fileGenerationStore(directory: string): GenerationStore {
  const indexPath = join(directory, "index.json");
  /** Reads the bounded journal; malformed or incomplete records fail closed. */
  async function readIndex() {
    return Index.parse(
      JSON.parse((await readPrivate(indexPath, 1024 * 1024)) ?? "[]"),
    );
  }
  return {
    async claim(runId, key, digest) {
      return withFileLock(directory, async () => {
        const now = Date.now();
        const entries = await readIndex();
        const id = recordId(runId, key);
        const entry = entries.find((item) => item.id === id);
        if (entry) {
          if (entry.digest !== digest) return { kind: "conflict" };
          if (entry.completed === undefined) {
            if (now - entry.started < 300_000) return { kind: "pending" };
            return {
              kind: "complete",
              status: 504,
              body: JSON.stringify({
                error: {
                  type: "upstream_timeout",
                  message: "Generation outcome unavailable after interruption",
                },
              }),
            };
          }
          if (now - entry.completed > 3_600_000) return { kind: "expired" };
          const body = await readPrivate(
            join(directory, `${id}.json`),
            32 * 1024 * 1024,
          );
          if (body === undefined || entry.status === undefined)
            throw new Error("Generation result unavailable");
          return { kind: "complete", status: entry.status, body };
        }
        const retained: z.infer<typeof Entry>[] = [];
        for (const item of entries) {
          if (now - (item.completed ?? item.started) > 86_400_000)
            await unlink(join(directory, `${item.id}.json`)).catch(() => {});
          else retained.push(item);
        }
        if (retained.length >= 1024)
          throw new Error("Generation journal capacity reached");
        retained.push({ id, digest, started: now });
        await writePrivate(indexPath, JSON.stringify(retained));
        return { kind: "started" };
      });
    },
    async finish(runId, key, digest, response) {
      if (Buffer.byteLength(response.body) > 32 * 1024 * 1024)
        throw new Error("Generation result exceeds byte limit");
      await withFileLock(directory, async () => {
        const entries = await readIndex();
        const id = recordId(runId, key);
        const entry = entries.find(
          (item) => item.id === id && item.digest === digest,
        );
        if (!entry || entry.completed !== undefined)
          throw new Error("Generation is not pending");
        await writePrivate(join(directory, `${id}.json`), response.body);
        entry.completed = Date.now();
        entry.status = response.status;
        await writePrivate(indexPath, JSON.stringify(entries));
      });
    },
  };
}
