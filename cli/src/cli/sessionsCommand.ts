// `aex sessions` command handlers: list, remove, and prune local session
// folders saved under `~/.aex/sessions` (or `$AEX_HOME/sessions`).

import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { sessionPreview } from "./runSession";
import {
  aexHomeDir,
  readSessionLog,
  readSessionMeta,
  type SessionMeta,
  sessionFolders,
} from "./sessionFolders";
import { formatBytes, formatRelativeTime, style } from "./termUi";

/** Summary of one saved local session on disk. */
export interface ListedSession {
  meta: SessionMeta;
  eventCount: number;
  preview?: string;
  sizeBytes: number;
  root: string;
}

/** Recursively computes total byte size of a directory (best-effort). */
async function dirSizeBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await dirSizeBytes(full);
    } else if (entry.isFile()) {
      const info = await stat(full).catch(() => undefined);
      if (info) total += info.size;
    }
  }
  return total;
}

/** Lists all saved sessions under `home` (newest first). */
export async function listSavedSessions(
  home: string = aexHomeDir(),
): Promise<ListedSession[]> {
  const dir = join(home, "sessions");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const found: ListedSession[] = [];
  for (const name of names) {
    let folders: ReturnType<typeof sessionFolders>;
    try {
      folders = sessionFolders(name, home);
    } catch {
      continue;
    }
    const meta = await readSessionMeta(folders);
    if (!meta) continue;
    const [events, sizeBytes] = await Promise.all([
      readSessionLog(folders).catch(() => []),
      dirSizeBytes(folders.root),
    ]);
    found.push({
      meta,
      eventCount: events.length,
      preview: sessionPreview(events),
      sizeBytes,
      root: folders.root,
    });
  }
  found.sort((a, b) => b.meta.updatedAt.localeCompare(a.meta.updatedAt));
  return found;
}

/** Resolves a full session id or unambiguous prefix to a saved session. */
export async function resolveSessionByIdOrPrefix(
  idOrPrefix: string,
  home: string = aexHomeDir(),
): Promise<ListedSession> {
  const sessions = await listSavedSessions(home);
  const exact = sessions.find((s) => s.meta.sessionId === idOrPrefix);
  if (exact) return exact;
  const matches = sessions.filter((s) =>
    s.meta.sessionId.startsWith(idOrPrefix),
  );
  const single = matches[0];
  if (matches.length === 1 && single) return single;
  if (matches.length > 1) {
    throw new Error(
      `session prefix ${JSON.stringify(idOrPrefix)} is ambiguous (${matches.length} matches); pass more characters`,
    );
  }
  throw new Error(`no saved session matching ${JSON.stringify(idOrPrefix)}`);
}

/** Removes one saved session by full id or unambiguous prefix. */
export async function removeSavedSession(
  idOrPrefix: string,
  home: string = aexHomeDir(),
): Promise<ListedSession> {
  const target = await resolveSessionByIdOrPrefix(idOrPrefix, home);
  await rm(target.root, { recursive: true, force: true });
  return target;
}

/** Removes saved sessions older than `days` (or all when `all` is true). */
export async function pruneSavedSessions(
  opts: { days?: number; all?: boolean; home?: string; now?: number } = {},
): Promise<{ removed: ListedSession[]; reclaimedBytes: number }> {
  const home = opts.home ?? aexHomeDir();
  const now = opts.now ?? Date.now();
  const days = opts.days ?? 30;
  const cutoffMs = now - days * 24 * 60 * 60 * 1000;
  const sessions = await listSavedSessions(home);
  const removed: ListedSession[] = [];
  let reclaimedBytes = 0;
  for (const session of sessions) {
    const updatedMs = new Date(session.meta.updatedAt).getTime();
    if (opts.all || (Number.isFinite(updatedMs) && updatedMs < cutoffMs)) {
      await rm(session.root, { recursive: true, force: true });
      removed.push(session);
      reclaimedBytes += session.sizeBytes;
    }
  }
  return { removed, reclaimedBytes };
}

/** Formats saved sessions as a clean human-readable table. */
export function formatSessionTable(
  sessions: readonly ListedSession[],
  now: number = Date.now(),
): string {
  if (sessions.length === 0) {
    return style.dim("No saved sessions.");
  }
  const lines: string[] = [];
  const nameWidth = Math.min(
    24,
    Math.max(5, ...sessions.map((s) => s.meta.agent.name.length)),
  );
  for (const s of sessions) {
    const id = style.cyan(s.meta.sessionId.slice(0, 12));
    const agent = style.bold(s.meta.agent.name.padEnd(nameWidth));
    const when = formatRelativeTime(s.meta.updatedAt, now).padEnd(9);
    const meta = style.dim(
      `${String(s.eventCount).padStart(3)} events · ${formatBytes(s.sizeBytes).padStart(8)}`,
    );
    const snippet = s.preview ? `  "${s.preview}"` : "";
    lines.push(`${id}  ${agent}  ${when}  ${meta}${snippet}`);
  }
  return lines.join("\n");
}
