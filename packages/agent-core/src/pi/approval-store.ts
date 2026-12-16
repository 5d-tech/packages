// Private retry state for Pi. The public Portal log identifies the call and
// its original block. Neither a replacement token nor the tool data goes into
// a new Portal event. Keep one atomic record per pending approval.
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { canonicalJson, parseJsonObjectText } from "@portal-protocol/core/v1";
import { readString } from "../json.ts";
import type { PendingApproval } from "./runtime-mcp.ts";

/** A snapshot host must acknowledge a new revision or refuse the send. */
export type Checkpoint = (signal: AbortSignal) => Promise<string | undefined>;

type Recovery =
  | { phase: "unknown"; attempt?: string }
  | { phase: "waiting"; requestState: string; attempt?: string };

/** Never use session IDs, provider state or tool arguments as path components. */
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// One agrt sync walks the whole root. A second writer must not change a
// marker until the first writer has verified its own acknowledgement.
const checkpoints = new Map<string, Promise<void>>();

/** Serialize the write and its acknowledgement across sessions sharing a
 * root. The network call to the tool runs outside this queue. */
async function withCheckpoint<T>(
  root: string,
  write: () => Promise<T>,
): Promise<T> {
  const previous = checkpoints.get(root);
  const next = Promise.withResolvers<void>();
  checkpoints.set(root, next.promise);
  try {
    await previous;
    return await write();
  } finally {
    next.resolve();
    if (checkpoints.get(root) === next.promise) checkpoints.delete(root);
  }
}

/** A missing acknowledgement and a lost one both prevent resumption. */
async function acknowledge(
  checkpoint: Checkpoint,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    return Boolean((await checkpoint(signal))?.trim());
  } catch {
    return false;
  }
}

/** Only an absent record can be treated as a legacy wait. */
function readRecord(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

/** One session's files under the host's state folder or Pi's private directory. */
export class ApprovalStore {
  readonly #root: string;
  readonly #directory: string;
  readonly #waiting = new Map<string, string>();
  #closed = false;
  readonly #storage: "local" | "unverified" | Checkpoint;
  constructor(
    root: string,
    sessionId: string,
    storage: "local" | "unverified" | Checkpoint = "local",
  ) {
    this.#storage = storage;
    this.#root = resolve(root);
    this.#directory = join(this.#root, ".axe-approvals", digest(sessionId));
  }

  /** Bind a replacement token to the original block and the same canonical call. */
  #path(call: PendingApproval): string {
    const key = canonicalJson([call.requestState, call.tool, call.arguments]);
    return join(this.#directory, digest(key));
  }

  /** Only a missing file means a legacy or never-retried block. An unreadable
   * or interrupted record cannot authorize a new attempt. */
  restore(call: PendingApproval): Recovery {
    // A snapshot can predate a send, even when it contains a valid waiting
    // token. Only a versioned write can reconcile a restored snapshot.
    if (this.#storage === "unverified") return { phase: "unknown" };
    try {
      const path = this.#path(call);
      const raw = readRecord(path);
      if (raw === undefined)
        return { phase: "waiting", requestState: call.requestState };
      const entry = parseJsonObjectText(raw);
      const requestState = readString(entry?.requestState);
      if (entry?.phase === "waiting" && requestState !== undefined) {
        this.#waiting.set(path, digest(raw));
        return { phase: "waiting", requestState };
      }
    } catch {
      return { phase: "unknown" };
    }
    return { phase: "unknown" };
  }

  /** A stale parked call may not overwrite a marker it never observed. */
  beforeSend(
    call: PendingApproval,
    signal: AbortSignal,
    attempt: string = randomUUID(),
  ) {
    return this.#commit(call, { phase: "unknown", attempt }, signal);
  }

  /** The pending answer may only replace this same attempt's send marker. */
  waiting(
    call: PendingApproval,
    signal: AbortSignal,
    attempt: string,
    requestState: string,
  ) {
    return this.#commit(
      call,
      { phase: "waiting", attempt, requestState },
      signal,
    );
  }

  /** A local write failure before dispatch can be retried. Once the marker
   * is written, missing confirmation leaves only the unknown outcome. */
  #commit(
    call: PendingApproval,
    record: Recovery & { attempt: string },
    signal: AbortSignal,
  ): Promise<undefined | "uncertain"> {
    return withCheckpoint(this.#root, async () => {
      if (this.#closed) return "uncertain";
      signal.throwIfAborted();
      const path = this.#path(call);
      const current = readRecord(path);
      const marker: Recovery = { phase: "unknown", attempt: record.attempt };
      const expected =
        record.phase === "waiting"
          ? digest(JSON.stringify(marker))
          : this.#waiting.get(path);
      if ((current === undefined ? undefined : digest(current)) !== expected)
        return "uncertain";
      this.save(call, record);
      this.#waiting.delete(path);
      const bytes = JSON.stringify(record);
      if (this.#storage !== "local" && this.#storage !== "unverified") {
        const confirmed = await acknowledge(this.#storage, signal);
        // Never overwrite a newer attempt, even on a failed checkpoint.
        try {
          if (this.#closed || readRecord(path) !== bytes) return "uncertain";
          if (!confirmed) {
            if (record.phase === "waiting") this.save(call, marker);
            return "uncertain";
          }
        } catch {
          return "uncertain";
        }
      }
      if (record.phase === "waiting") this.#waiting.set(path, digest(bytes));
      return undefined;
    });
  }

  /** Mark the call unknown before dispatch. Only a pending reply replaces
   * that marker, so an older copy of the log cannot replay a completed send. */
  save(call: PendingApproval, record: Recovery): void {
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    const temp = join(this.#directory, randomUUID());
    try {
      writeFileSync(temp, JSON.stringify(record), {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      renameSync(temp, this.#path(call));
    } finally {
      rmSync(temp, { force: true });
    }
  }

  /** Called only on explicit Portal session deletion, never on process exit. */
  close(): void {
    this.#closed = true;
    this.#waiting.clear();
    rmSync(this.#directory, { recursive: true, force: true });
  }
}
