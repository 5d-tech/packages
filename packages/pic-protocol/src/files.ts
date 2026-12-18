// Default memory backend: bounded owner snapshots, atomic publication and lexical search.
import { join } from "node:path";
import { z } from "zod";
import type {
  CallContext,
  MemoryBackend,
  MemoryPage,
  MemoryPageRequest,
  MemoryReadScope,
  MemoryRecord,
  MemoryWriteScope,
} from "./contracts";
import { readPrivate, storageKey, withFileLock, writePrivate } from "./storage";

const MAX_RECORDS = 10_000;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const Record = z
  .object({
    id: z.string().min(1).max(256),
    content: z.string().trim().min(1).max(16_384),
    occurredAt: z.iso.datetime({ offset: true }),
    sourceAgentId: z.string().min(1).max(256).optional(),
  })
  .strict();
const Snapshot = z
  .object({ version: z.literal(1), records: z.array(Record).max(MAX_RECORDS) })
  .strict();
const Cursor = z
  .object({
    version: z.literal(1),
    owner: z.string(),
    order: z.enum(["newest_first", "oldest_first"]),
    since: z.string().optional(),
    until: z.string().optional(),
    time: z.string(),
    id: z.string(),
  })
  .strict();
const Page = z.object({
  order: z.enum(["newest_first", "oldest_first"]),
  limit: z.int().min(1).max(50),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  cursor: z.string().max(4096).optional(),
});

/** Compares canonical instants, then ids without locale-dependent ordering. */
function compare(a: MemoryRecord, b: MemoryRecord): number {
  const time = Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
  return time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
/** Applies the current scope on every read, including cursor reads. */
function visible(record: MemoryRecord, scope: MemoryReadScope): boolean {
  return (
    scope.visibility === "shared" || record.sourceAgentId === scope.agentId
  );
}
/** Constructs a memory backend with no service, credentials or background worker. */
export function fileMemory(options: { directory: string }): MemoryBackend {
  /** Locates the owner snapshot without using identities as paths. */
  function location(ownerId: string) {
    const directory = join(options.directory, storageKey(ownerId));
    return { directory, path: join(directory, "memories.json") };
  }
  /** Parses persisted records and treats malformed/duplicate data as corruption. */
  async function read(ownerId: string): Promise<MemoryRecord[]> {
    const text = await readPrivate(location(ownerId).path, MAX_SNAPSHOT_BYTES);
    if (text === undefined) return [];
    const result = Snapshot.safeParse(JSON.parse(text));
    if (!result.success)
      throw new Error("Memory snapshot is corrupt or unsupported");
    const records = result.data.records;
    if (new Set(records.map((record) => record.id)).size !== records.length)
      throw new Error("Duplicate memory ids in snapshot");
    return records;
  }
  return {
    async capture(
      context: CallContext,
      scope: MemoryWriteScope,
      input: Omit<MemoryRecord, "sourceAgentId">,
    ): Promise<MemoryRecord> {
      context.signal.throwIfAborted();
      const record = Record.parse({
        ...input,
        sourceAgentId: scope.agentId,
        occurredAt: new Date(input.occurredAt).toISOString(),
      });
      const target = location(scope.ownerId);
      return withFileLock(target.directory, async () => {
        context.signal.throwIfAborted();
        const records = await read(scope.ownerId);
        const existing = records.find(
          (candidate) => candidate.id === record.id,
        );
        if (existing) {
          if (JSON.stringify(existing) !== JSON.stringify(record))
            throw new Error("Memory id conflicts with an existing record");
          return existing;
        }
        if (records.length >= MAX_RECORDS)
          throw new Error("File memory record limit reached");
        records.push(record);
        const text = JSON.stringify({ version: 1, records });
        if (Buffer.byteLength(text) > MAX_SNAPSHOT_BYTES)
          throw new Error("File memory byte limit reached");
        context.signal.throwIfAborted();
        await writePrivate(target.path, text);
        return record;
      });
    },
    async search(context, scope, input): Promise<MemoryPage> {
      context.signal.throwIfAborted();
      const query = z.string().trim().min(1).max(4096).parse(input.query);
      const limit = z.int().min(1).max(50).parse(input.limit);
      const terms = query.toLowerCase().split(/\s+/u);
      const records = (await read(scope.ownerId)).filter((record) =>
        visible(record, scope),
      );
      const ranked = records.map((record) => ({
        record,
        score: terms.filter((term) =>
          record.content.toLowerCase().includes(term),
        ).length,
      }));
      ranked.sort((a, b) => b.score - a.score || compare(b.record, a.record));
      context.signal.throwIfAborted();
      return {
        memories: ranked
          .filter((entry) => entry.score > 0)
          .slice(0, limit)
          .map((entry) => entry.record),
      };
    },
    async list(
      context,
      scope,
      request: MemoryPageRequest,
    ): Promise<MemoryPage> {
      context.signal.throwIfAborted();
      const input = Page.parse(request);
      if (
        input.since &&
        input.until &&
        Date.parse(input.since) >= Date.parse(input.until)
      )
        throw new Error("Memory since must precede until");
      const cursor = input.cursor
        ? Cursor.parse(
            JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")),
          )
        : undefined;
      if (
        cursor &&
        (cursor.owner !== storageKey(scope.ownerId) ||
          cursor.order !== input.order ||
          cursor.since !== input.since ||
          cursor.until !== input.until)
      )
        throw new Error("Memory cursor does not match this query");
      const direction = input.order === "oldest_first" ? 1 : -1;
      const records = (await read(scope.ownerId)).filter(
        (record) =>
          visible(record, scope) &&
          (!input.since ||
            Date.parse(record.occurredAt) >= Date.parse(input.since)) &&
          (!input.until ||
            Date.parse(record.occurredAt) < Date.parse(input.until)) &&
          (!cursor ||
            direction *
              compare(record, {
                id: cursor.id,
                occurredAt: cursor.time,
                content: "",
              }) >
              0),
      );
      records.sort((a, b) => direction * compare(a, b));
      const memories = records.slice(0, input.limit);
      const last = memories.at(-1);
      context.signal.throwIfAborted();
      if (records.length <= input.limit || !last) return { memories };
      return {
        memories,
        nextCursor: Buffer.from(
          JSON.stringify({
            version: 1,
            owner: storageKey(scope.ownerId),
            order: input.order,
            since: input.since,
            until: input.until,
            time: last.occurredAt,
            id: last.id,
          }),
        ).toString("base64url"),
      };
    },
  };
}
