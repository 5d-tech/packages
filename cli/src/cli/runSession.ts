// The one Portal session that an `aex run` serves (axe/specs/agent-process.md,
// "One session per process"): which session it is (a new one, a saved one to
// resume, or a chat export's), opening it on the agent under aex's own id so
// the session and its folder share that id, and keeping its event log in the
// folder while the run lasts.

import {
  AgentClient,
  type AgentEvent,
  type AgentSession,
  newTimeOrderedId,
  PortalError,
  transcriptFromEvents,
} from "@portal-protocol/core/v1";
import type { PromptIO } from "./permissionPrompt";
import {
  findSessions,
  readSessionLog,
  readSessionMeta,
  type SessionFolders,
  type SessionMeta,
  sessionFolders,
  writeSessionLog,
} from "./sessionFolders";
import { formatRelativeTime, type PickItem } from "./termUi";

/** The session a run serves. */
export interface RunSession {
  sessionId: string;
  /** The durable log to open it with: empty for a new session. */
  events: AgentEvent[];
  /** True for a saved session or a chat export. */
  resumed: boolean;
  /** The agent's own id for the session, when a saved session has one (see
   * SessionMeta.agentSessionId). */
  agentSessionId?: string;
}

/** What the choice depends on. */
export interface RunSessionChoice {
  /** `--resume`: a session id, or true for the latest one. */
  resume?: string | true;
  /** `--new-session`: never offer a saved session. */
  newSession?: boolean;
  /** `--yes`: ask nothing; start a new session unless `--resume` says. */
  yes?: boolean;
  /** The agent's name and where it came from (an absolute path, or
   * `agency://agents/<id>`): a saved session matches both. */
  agent: { name: string; sha256: string };
  source: string;
  /** Where the session folders are (default: ~/.aex). */
  home?: string;
}

/** How many saved sessions the question lists. */
const OFFERED_SESSIONS = 5;

/** A new session, under a fresh id. */
function newRunSession(): RunSession {
  return { sessionId: newTimeOrderedId(), events: [], resumed: false };
}

/** The saved session `meta`, with its log. */
async function savedRunSession(
  meta: SessionMeta,
  home: string | undefined,
): Promise<RunSession> {
  const events = await readSessionLog(sessionFolders(meta.sessionId, home));
  const run: RunSession = { sessionId: meta.sessionId, events, resumed: true };
  if (meta.agentSessionId !== undefined)
    run.agentSessionId = meta.agentSessionId;
  return run;
}

/** The saved session that `--resume <id>` names. It must have run this
 * agent: the same source (renamed since, perhaps), or the same name (moved
 * since, perhaps). */
async function namedSession(
  sessionId: string,
  choice: RunSessionChoice,
): Promise<SessionMeta> {
  const meta = await readSessionMeta(sessionFolders(sessionId, choice.home));
  if (meta === undefined) throw new Error(`no saved session ${sessionId}`);
  if (meta.agent.name !== choice.agent.name && meta.source !== choice.source) {
    throw new Error(
      `session ${sessionId} ran the agent "${meta.agent.name}" from ${meta.source}, not "${choice.agent.name}" from ${choice.source}`,
    );
  }
  return meta;
}

/** Extracts a short preview of the first user message from a session log. */
export function sessionPreview(
  events: readonly AgentEvent[],
  maxLength = 44,
): string | undefined {
  for (const msg of transcriptFromEvents(events, [])) {
    if (msg.role !== "user") continue;
    const raw = msg.blocks
      .map((block) => (block.type === "text" ? block.text : ""))
      .join(" ");
    const compact = raw.replace(/\s+/g, " ").trim();
    if (!compact) continue;
    return compact.length > maxLength
      ? `${compact.slice(0, maxLength - 1)}…`
      : compact;
  }
  return undefined;
}

/** One line of the question for saved session `meta`. */
async function offerLine(
  index: number,
  meta: SessionMeta,
  choice: RunSessionChoice,
): Promise<string> {
  const events = await readSessionLog(
    sessionFolders(meta.sessionId, choice.home),
  ).catch(() => []);
  const changed =
    meta.agent.sha256 === choice.agent.sha256 ? "" : ", agent changed since";
  const preview = sessionPreview(events);
  const snippet = preview ? `  "${preview}"` : "";
  return `  ${index}) ${meta.sessionId}  last run ${meta.updatedAt}, ${events.length} events, v${meta.agent.version}${changed}${snippet}`;
}

/** Asks which saved session to resume; undefined for a new one. */
async function askForSession(
  sessions: SessionMeta[],
  choice: RunSessionChoice,
  io: PromptIO,
): Promise<SessionMeta | undefined> {
  const shown = sessions.slice(0, OFFERED_SESSIONS);
  if (io.pick) {
    const items: PickItem[] = await Promise.all(
      shown.map(async (meta) => {
        const events = await readSessionLog(
          sessionFolders(meta.sessionId, choice.home),
        ).catch(() => []);
        const when = formatRelativeTime(meta.updatedAt);
        const preview = sessionPreview(events);
        const label = preview
          ? `${when.padEnd(8)}  "${preview}"`
          : `${when.padEnd(8)}  ${meta.sessionId.slice(0, 12)}…`;
        const changed =
          meta.agent.sha256 === choice.agent.sha256 ? "" : " · updated";
        return {
          value: meta.sessionId,
          label,
          detail: `${events.length} events · v${meta.agent.version}${changed}`,
        };
      }),
    );
    items.push({
      value: "__new__",
      label: "+ Start a new session",
      shortcut: "n",
    });
    const pickedId = await io.pick(`Resume ${choice.agent.name}?`, items);
    if (!pickedId || pickedId === "__new__") return undefined;
    return shown.find((meta) => meta.sessionId === pickedId);
  }
  io.say(`Saved sessions of ${choice.agent.name}:`);
  for (const [index, meta] of shown.entries())
    io.say(await offerLine(index + 1, meta, choice));
  io.say("  n) start a new session");
  for (;;) {
    const answer = (await io.ask("Resume which session? [1] ")).trim();
    if (answer === "" || answer === "1") return shown[0];
    if (answer.toLowerCase() === "n") return undefined;
    const picked = shown[Number(answer) - 1];
    if (Number.isInteger(Number(answer)) && picked) return picked;
    io.warn(`answer 1 to ${shown.length}, or n`);
  }
}

/**
 * Picks the session the run serves. `--resume` names one (or the latest);
 * `--new-session` and `--yes` start a new one; otherwise a terminal run of an
 * agent with saved sessions asks.
 */
export async function chooseRunSession(
  choice: RunSessionChoice,
  io: PromptIO,
): Promise<RunSession> {
  if (choice.resume !== undefined && choice.newSession) {
    throw new Error("--resume and --new-session cannot be used together");
  }
  if (choice.resume !== undefined && choice.resume !== true) {
    const meta = await namedSession(choice.resume, choice);
    return savedRunSession(meta, choice.home);
  }
  const sessions = await findSessions({ source: choice.source }, choice.home);
  if (choice.resume === true) {
    const latest = sessions[0];
    if (latest === undefined) {
      throw new Error(
        `no saved session of ${choice.agent.name} from ${choice.source}`,
      );
    }
    return savedRunSession(latest, choice.home);
  }
  if (choice.newSession || sessions.length === 0) return newRunSession();
  if (choice.yes || !io.isTTY) {
    io.say(
      `${sessions.length} saved session(s) of ${choice.agent.name}; starting a new one (resume the latest with --resume)`,
    );
    return newRunSession();
  }
  const picked = await askForSession(sessions, choice, io);
  return picked ? savedRunSession(picked, choice.home) : newRunSession();
}

/** How long the recorder waits after an event before it saves the log. */
const SAVE_DELAY_MS = 250;

/** An open session whose log the run keeps in its folder. */
export interface OpenRunSession {
  /** The session's id on the agent: the run's own, or the one an agent
   * that keeps its own sessions gave it. */
  sessionId: string;
  /** Saves the log one last time and lets go of the session. */
  close(): Promise<void>;
}

/**
 * Opens `run` on the agent at `agentUrl`, then keeps the session's log in
 * `folders` as events arrive, from this client or any other. An agent that
 * rebuilds sessions from their log gets the run's own id (a `PUT` with the
 * log, empty for a new session: the Portal "ensure this session exists"
 * form); one that keeps its own sessions names the session itself.
 */
export async function openRunSession(
  agentUrl: string,
  run: RunSession,
  folders: SessionFolders,
  bearerToken?: string,
): Promise<OpenRunSession> {
  const client = new AgentClient(
    bearerToken ? { baseUrl: agentUrl, bearerToken } : { baseUrl: agentUrl },
  );
  const card = await client.card();
  const session =
    card.endpoint.sessions.hydration === "events"
      ? await hydrateRunSession(client, run)
      : await openStatefulSession(client, run);
  return recordSession(client, session, folders);
}

/**
 * Opens `run` on an agent that keeps its own sessions (card `hydration:
 * "none"`). Such an agent cannot create a session under a given id or
 * rebuild one from a log: a new session is created with `POST /sessions`
 * under the agent's id, and a saved one is reattached under that id, which
 * works only while the agent still holds it (in its STATE_ROOT, say).
 */
async function openStatefulSession(
  client: AgentClient,
  run: RunSession,
): Promise<AgentSession> {
  if (!run.resumed) return client.createSession();
  if (run.agentSessionId === undefined) {
    throw new Error(
      'the agent keeps its own sessions (its card says hydration "none"), so it cannot take a chat history; resuming needs an agent that rebuilds a session from its event log',
    );
  }
  try {
    return await client.resumeSession(run.agentSessionId);
  } catch (error) {
    if (error instanceof PortalError && error.code === "session-not-found") {
      throw new Error(
        `the agent no longer holds session ${run.agentSessionId}, and it keeps its own sessions (hydration "none"), so it cannot rebuild it from the saved log; start a new one with --new-session`,
      );
    }
    throw error;
  }
}

/** Opens `run` on an agent that rebuilds sessions from their event log,
 * under the run's own id: `PUT` with the log, empty for a new session. */
async function hydrateRunSession(
  client: AgentClient,
  run: RunSession,
): Promise<AgentSession> {
  try {
    return await client.resumeSession(run.sessionId, run.events);
  } catch (error) {
    if (
      error instanceof PortalError &&
      error.code === "hydration-insufficient"
    ) {
      throw new Error(
        `the agent's current release cannot resume this session (409 hydration-insufficient: ${error.message})`,
      );
    }
    throw error;
  }
}

/** How long the last read of the log may take at the end of a run. */
const FINAL_READ_MS = 5_000;

/**
 * Reads the session's whole durable log from the agent: a plain reattach
 * (which reports the log's high-water mark), then a subscription from the
 * start until it reaches that mark. Undefined when it does not in time.
 */
async function readWholeLog(
  client: AgentClient,
  sessionId: string,
): Promise<readonly AgentEvent[] | undefined> {
  const reader = await client.resumeSession(sessionId);
  try {
    const target = reader.state.lastSequence;
    if (target === 0) return [];
    const reached = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), FINAL_READ_MS);
      reader.onEvent(() => {
        if (reader.lastSequence < target) return;
        clearTimeout(timer);
        resolve(true);
      });
    });
    void reader.connect();
    return (await reached) ? reader.log : undefined;
  } finally {
    reader.dispose();
  }
}

/**
 * Keeps `session`'s log in `folders` until closed. The live copy can miss
 * the first events of a new session (a subscription to an empty log starts
 * at the live edge), so closing reads the whole log from the agent once more.
 */
async function recordSession(
  client: AgentClient,
  session: AgentSession,
  folders: SessionFolders,
): Promise<OpenRunSession> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving = Promise.resolve();
  const save = (events: readonly AgentEvent[]) => {
    saving = saving
      .then(() => writeSessionLog(folders, events))
      .catch((error: Error) => {
        console.warn(`could not save the session log: ${error.message}`);
      });
  };
  await writeSessionLog(folders, session.log);
  const stop = session.onEvent(() => {
    timer ??= setTimeout(() => {
      timer = undefined;
      save(session.log);
    }, SAVE_DELAY_MS);
  });
  void session.connect();
  return {
    sessionId: session.id,
    async close() {
      stop();
      if (timer !== undefined) clearTimeout(timer);
      // The reattach that starts the read has no timeout of its own, so the
      // whole read is bounded here: an agent that stops answering must not
      // keep the run from shutting down.
      let giveUp: ReturnType<typeof setTimeout> | undefined;
      const whole = await Promise.race([
        readWholeLog(client, session.id).catch(() => undefined),
        new Promise<undefined>((resolve) => {
          giveUp = setTimeout(() => resolve(undefined), 2 * FINAL_READ_MS);
        }),
      ]);
      clearTimeout(giveUp);
      save(whole ?? session.log);
      await saving;
      session.dispose();
    },
  };
}
