// Where `aex run` keeps a session on this computer.
//
// Each run serves one Portal session (axe/specs/agent-process.md, "One session
// per process"), and aex names that session itself, so the folder and the
// session share one id:
//
//   ~/.aex/sessions/<session-id>/
//     session.json    which agent the session runs: name, version, sha256
//     events.json     the session's durable event log, kept as it grows
//     state-root/     mounted at the guest's STATE_ROOT
//     files-root/     mounted at the guest's FILES_ROOT
//     run.lock        while a run serves the session: that run's pid
//
// So a session's files and history outlive its sandbox, a later run can
// resume it, and two sessions never share a folder. `AEX_HOME` moves
// `~/.aex`.

import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvent,
  isDurable,
  isJsonObject,
  isJsonString,
  type JsonObject,
  parseAgentEvent,
  parseJsonText,
} from "@portal-protocol/core/v1";

/** The names inside a session's folder. */
const STATE_ROOT_DIR = "state-root";
const FILES_ROOT_DIR = "files-root";
const META_FILE = "session.json";
const LOG_FILE = "events.json";
const LOCK_FILE = "run.lock";

/** A session id that is safe as one path segment: letters, digits, `.`,
 * `_` and `-`, not starting with a dot, at most 128 characters. */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

/** A session's folders and files on this computer. */
export interface SessionFolders {
  /** `~/.aex/sessions/<session-id>`. */
  root: string;
  /** Mounted at the guest's STATE_ROOT. */
  stateRoot: string;
  /** Mounted at the guest's FILES_ROOT. */
  filesRoot: string;
  /** `session.json`. */
  meta: string;
  /** `events.json`. */
  log: string;
  /** `run.lock`. */
  lock: string;
}

/** What `session.json` records: the agent that the session runs. */
export interface SessionMeta {
  sessionId: string;
  agent: {
    name: string;
    version: string;
    /** SHA-256 of the agent file the latest run served. */
    sha256: string;
  };
  /** What the run was given: an absolute path, or an index ref. */
  source: string;
  /** The id the agent gave the session, when it is not `sessionId`: an
   * agent that keeps its own sessions (card `hydration: "none"`) cannot
   * create one under aex's id, so it names the session itself. */
  agentSessionId?: string;
  createdAt: string;
  /** When a run last served the session. */
  updatedAt: string;
}

/** `$AEX_HOME`, or `~/.aex` when it is unset or blank. */
export function aexHomeDir(): string {
  return process.env.AEX_HOME?.trim() || join(homedir(), ".aex");
}

/** The folders of session `sessionId` under `home` (default: aexHomeDir()).
 * Throws when the id is not safe as a folder name. */
export function sessionFolders(
  sessionId: string,
  home: string = aexHomeDir(),
): SessionFolders {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw new Error(
      `${JSON.stringify(sessionId)} cannot name a session folder`,
    );
  }
  const root = join(home, "sessions", sessionId);
  return {
    root,
    stateRoot: join(root, STATE_ROOT_DIR),
    filesRoot: join(root, FILES_ROOT_DIR),
    meta: join(root, META_FILE),
    log: join(root, LOG_FILE),
    lock: join(root, LOCK_FILE),
  };
}

/** Makes a session's folders, readable only by this account. An existing
 * folder (a resumed session) keeps its contents. */
export async function makeSessionFolders(
  folders: SessionFolders,
): Promise<void> {
  for (const dir of [folders.stateRoot, folders.filesRoot]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await chmod(folders.root, 0o700);
}

/** Writes `text` to `path` through a temporary name, so a reader never sees
 * part of it. */
async function writeAtomically(path: string, text: string): Promise<void> {
  const temp = `${path}.tmp-${process.pid}`;
  await writeFile(temp, text, { mode: 0o600 });
  await rename(temp, path);
}

/** Records which agent the session runs. Keeps `createdAt` from an earlier
 * run of the session. */
export async function writeSessionMeta(
  folders: SessionFolders,
  meta: Omit<SessionMeta, "createdAt" | "updatedAt">,
  now: Date = new Date(),
): Promise<SessionMeta> {
  const earlier = await readSessionMeta(folders);
  const stamp = now.toISOString();
  const written: SessionMeta = {
    ...meta,
    createdAt: earlier?.createdAt ?? stamp,
    updatedAt: stamp,
  };
  await writeAtomically(folders.meta, `${JSON.stringify(written, null, 2)}\n`);
  return written;
}

/** Records the id the agent gave the session (SessionMeta.agentSessionId). */
export async function recordAgentSessionId(
  folders: SessionFolders,
  agentSessionId: string,
): Promise<void> {
  const meta = await readSessionMeta(folders);
  if (meta === undefined) throw new Error(`${folders.meta} is missing`);
  await writeAtomically(
    folders.meta,
    `${JSON.stringify({ ...meta, agentSessionId }, null, 2)}\n`,
  );
}

/** A string field of `object`, or undefined. */
function text(object: JsonObject, key: string): string | undefined {
  const value = object[key];
  return isJsonString(value) ? value : undefined;
}

/** Reads `session.json`; undefined when it is missing or not one. */
export async function readSessionMeta(
  folders: SessionFolders,
): Promise<SessionMeta | undefined> {
  const raw = await readFile(folders.meta, "utf8").catch(() => undefined);
  const value = raw === undefined ? undefined : parseJsonText(raw);
  if (value === undefined || !isJsonObject(value)) return undefined;
  const agent = value.agent;
  if (agent === undefined || !isJsonObject(agent)) return undefined;
  const fields = {
    sessionId: text(value, "sessionId"),
    name: text(agent, "name"),
    version: text(agent, "version"),
    sha256: text(agent, "sha256"),
    source: text(value, "source"),
    createdAt: text(value, "createdAt"),
    updatedAt: text(value, "updatedAt"),
  };
  if (Object.values(fields).some((field) => field === undefined))
    return undefined;
  const meta: SessionMeta = {
    sessionId: fields.sessionId ?? "",
    agent: {
      name: fields.name ?? "",
      version: fields.version ?? "",
      sha256: fields.sha256 ?? "",
    },
    source: fields.source ?? "",
    createdAt: fields.createdAt ?? "",
    updatedAt: fields.updatedAt ?? "",
  };
  const agentSessionId = text(value, "agentSessionId");
  if (agentSessionId !== undefined) meta.agentSessionId = agentSessionId;
  return meta;
}

/** Saves the session's durable event log. */
export async function writeSessionLog(
  folders: SessionFolders,
  events: readonly AgentEvent[],
): Promise<void> {
  await writeAtomically(
    folders.log,
    `${JSON.stringify({ events: events.filter(isDurable) })}\n`,
  );
}

/** Reads the saved event log; empty when there is none. Throws on a log
 * that is not one, so a resume never starts from half a history. */
export async function readSessionLog(
  folders: SessionFolders,
): Promise<AgentEvent[]> {
  const raw = await readFile(folders.log, "utf8").catch(() => undefined);
  if (raw === undefined) return [];
  const value = parseJsonText(raw);
  const list =
    value !== undefined && isJsonObject(value) ? value.events : undefined;
  if (!Array.isArray(list)) {
    throw new Error(`${folders.log} is not a saved event log`);
  }
  return list.map((entry, index) => {
    const event = parseAgentEvent(entry, { stored: true });
    if (event === undefined) {
      throw new Error(`${folders.log}: event ${index} is not a Portal event`);
    }
    return event;
  });
}

/** True when process `pid` is running. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Takes the session for this run, so two runs never serve one session (both
 * would mount its folders and save its log over each other's). Returns the
 * release. A lock left by a run that is no longer running is taken over.
 */
export async function lockSession(
  folders: SessionFolders,
): Promise<() => Promise<void>> {
  await mkdir(folders.root, { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await writeFile(folders.lock, `${process.pid}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      return () => rm(folders.lock, { force: true });
    } catch (error) {
      const held = await readFile(folders.lock, "utf8").catch(() => undefined);
      if (held === undefined) throw error;
      const pid = Number.parseInt(held, 10);
      if (pid > 0 && isRunning(pid)) {
        throw new Error(
          `session ${folders.root} is in use by another aex run (pid ${pid})`,
        );
      }
      await rm(folders.lock, { force: true });
    }
  }
}

/** The saved sessions of the agent that ran from `source` (an absolute
 * path, or `agency://agents/<id>`), whatever its name was then, newest
 * first. A folder without a readable `session.json` is skipped. */
export async function findSessions(
  match: { source: string },
  home: string = aexHomeDir(),
): Promise<SessionMeta[]> {
  const ids = await readdir(join(home, "sessions")).catch(() => []);
  const found: SessionMeta[] = [];
  for (const id of ids) {
    if (!SAFE_SESSION_ID.test(id)) continue;
    const meta = await readSessionMeta(sessionFolders(id, home));
    if (meta?.sessionId === id && meta.source === match.source)
      found.push(meta);
  }
  return found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
