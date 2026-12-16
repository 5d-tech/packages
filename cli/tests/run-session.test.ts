// The session an `aex run` serves: which one it picks (new, saved, asked),
// and opening it on a real Portal agent under aex's id with its log kept
// in the session folder.
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentClient, createFixtureAgent } from "@portal-protocol/core/v1";
import type { PromptIO } from "../src/cli/permissionPrompt";
import {
  chooseRunSession,
  openRunSession,
  type RunSessionChoice,
} from "../src/cli/runSession";
import {
  makeSessionFolders,
  readSessionLog,
  recordAgentSessionId,
  sessionFolders,
  writeSessionMeta,
} from "../src/cli/sessionFolders";

import { rememberingTurn } from "./rememberingTurn";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0))
    await rm(dir, { recursive: true, force: true });
});

/** A fresh AEX_HOME for one test. */
async function newHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "aex-home-"));
  made.push(home);
  return home;
}

const SHA = "a".repeat(64);

/** A saved session of the notes agent from /src/notes. */
async function saveSession(
  home: string,
  sessionId: string,
  at: string,
  sha256 = SHA,
): Promise<void> {
  const folders = sessionFolders(sessionId, home);
  await makeSessionFolders(folders);
  await writeSessionMeta(
    folders,
    {
      sessionId,
      agent: { name: "notes", version: "1.0.0", sha256 },
      source: "/src/notes",
    },
    new Date(at),
  );
}

/** A terminal that answers with `answers`, in order, and records output. */
function terminal(answers: string[], isTTY = true) {
  const said: string[] = [];
  const asked: string[] = [];
  const io: PromptIO = {
    isTTY,
    ask: async (question) => {
      asked.push(question);
      return answers.shift() ?? "";
    },
    say: (message) => said.push(message),
    warn: (message) => said.push(message),
    close: () => {},
  };
  return { io, said, asked };
}

/** The choice for a local run of the notes agent. */
function choice(
  home: string,
  more: Partial<RunSessionChoice> = {},
): RunSessionChoice {
  return {
    agent: { name: "notes", sha256: SHA },
    source: "/src/notes",
    home,
    ...more,
  };
}

test("with no saved session, a run starts a new one without asking", async () => {
  const { io, asked } = terminal([]);
  const run = await chooseRunSession(choice(await newHome()), io);
  expect(run.resumed).toBe(false);
  expect(run.events).toEqual([]);
  expect(run.sessionId.length).toBeGreaterThan(0);
  expect(asked).toEqual([]);
});

test("a terminal run asks, newest first, and resumes the session picked", async () => {
  const home = await newHome();
  await saveSession(home, "s-old", "2026-11-01T00:00:00Z", "b".repeat(64));
  await saveSession(home, "s-new", "2026-11-03T00:00:00Z");
  const { io, said } = terminal(["2"]);
  const run = await chooseRunSession(choice(home), io);
  expect(run).toEqual({ sessionId: "s-old", events: [], resumed: true });
  expect(said[1]).toContain("1) s-new");
  expect(said[2]).toContain("2) s-old");
  expect(said[2]).toContain("agent changed since");
  expect(said.at(-1)).toBe("  n) start a new session");
});

test("an empty answer resumes the latest; n starts a new session", async () => {
  const home = await newHome();
  await saveSession(home, "s-1", "2026-11-01T00:00:00Z");
  expect(
    (await chooseRunSession(choice(home), terminal([""]).io)).sessionId,
  ).toBe("s-1");
  const fresh = await chooseRunSession(choice(home), terminal(["n"]).io);
  expect(fresh.resumed).toBe(false);
  expect(fresh.sessionId).not.toBe("s-1");
});

test("--yes, no terminal and --new-session never ask", async () => {
  const home = await newHome();
  await saveSession(home, "s-1", "2026-11-01T00:00:00Z");
  for (const [more, isTTY] of [
    [{ yes: true }, true],
    [{}, false],
    [{ newSession: true }, true],
  ] as const) {
    const { io, asked } = terminal([], isTTY);
    const run = await chooseRunSession(choice(home, more), io);
    expect(run.resumed).toBe(false);
    expect(asked).toEqual([]);
  }
});

test("--resume takes the latest, or the session it names", async () => {
  const home = await newHome();
  await saveSession(home, "s-1", "2026-11-01T00:00:00Z");
  await saveSession(home, "s-2", "2026-11-02T00:00:00Z");
  const { io } = terminal([]);
  expect(
    (await chooseRunSession(choice(home, { resume: true }), io)).sessionId,
  ).toBe("s-2");
  expect(
    (await chooseRunSession(choice(home, { resume: "s-1" }), io)).sessionId,
  ).toBe("s-1");
});

test("--resume refuses a missing session, another agent's, and --new-session", async () => {
  const home = await newHome();
  const { io } = terminal([]);
  await expect(
    chooseRunSession(choice(home, { resume: true }), io),
  ).rejects.toThrow(/no saved session of notes/);
  await expect(
    chooseRunSession(choice(home, { resume: "s-9" }), io),
  ).rejects.toThrow(/no saved session s-9/);
  await saveSession(home, "s-1", "2026-11-01T00:00:00Z");
  await expect(
    chooseRunSession(
      {
        ...choice(home, { resume: "s-1" }),
        agent: { name: "chess", sha256: SHA },
        source: "/src/chess",
      },
      io,
    ),
  ).rejects.toThrow(/ran the agent "notes" from \/src\/notes/);
  await expect(
    chooseRunSession(choice(home, { resume: true, newSession: true }), io),
  ).rejects.toThrow(/cannot be used together/);
});

test("a session is found after the agent is renamed, and resumed by id after it moves", async () => {
  const home = await newHome();
  await saveSession(home, "s-1", "2026-11-01T00:00:00Z");
  const renamed = choice(home, {
    resume: true,
    agent: { name: "notes-2", sha256: SHA },
  });
  expect((await chooseRunSession(renamed, terminal([]).io)).sessionId).toBe(
    "s-1",
  );
  const moved = { ...choice(home, { resume: "s-1" }), source: "/new/notes" };
  expect((await chooseRunSession(moved, terminal([]).io)).sessionId).toBe(
    "s-1",
  );
});

test("a session opens under aex's id, its log is saved, and a later run resumes it", async () => {
  const home = await newHome();
  const folders = sessionFolders("s-live", home);
  await makeSessionFolders(folders);

  // The first run: a new session, one turn from a client of its own.
  const first = Bun.serve({
    port: 0,
    fetch: createFixtureAgent({ runTurn: rememberingTurn }).fetch,
  });
  const url = `http://localhost:${first.port}`;
  try {
    const opened = await openRunSession(
      url,
      { sessionId: "s-live", events: [], resumed: false },
      folders,
    );
    const chat = await new AgentClient({ baseUrl: url }).resumeSession(
      "s-live",
    );
    await chat.promptAndWait("my name is Ada");
    chat.dispose();
    await opened.close();
  } finally {
    first.stop(true);
  }
  const saved = await readSessionLog(folders);
  expect(saved.every((event) => event.sessionId === "s-live")).toBe(true);
  expect(saved.some((event) => event.payload.type === "turnEnd")).toBe(true);

  // A later run, on a new agent process: the saved log hydrates it.
  const second = Bun.serve({
    port: 0,
    fetch: createFixtureAgent({ runTurn: rememberingTurn }).fetch,
  });
  const secondUrl = `http://localhost:${second.port}`;
  try {
    const opened = await openRunSession(
      secondUrl,
      { sessionId: "s-live", events: saved, resumed: true },
      folders,
    );
    const chat = await new AgentClient({ baseUrl: secondUrl }).resumeSession(
      "s-live",
    );
    const reply = await chat.promptAndWait("and I like tea");
    chat.dispose();
    await opened.close();
    expect(reply.text).toBe("I remember: my name is Ada | and I like tea");
  } finally {
    second.stop(true);
  }
  expect((await readSessionLog(folders)).length).toBeGreaterThan(saved.length);
});

test("an agent that keeps its own sessions names a new one, and a later run reattaches it while the agent holds it", async () => {
  const home = await newHome();
  const folders = sessionFolders("s-stateful", home);
  await makeSessionFolders(folders);
  const agent = Bun.serve({
    port: 0,
    fetch: createFixtureAgent({ hydration: "none", runTurn: rememberingTurn })
      .fetch,
  });
  const url = `http://localhost:${agent.port}`;
  try {
    // A PUT under aex's id would be refused (404): the agent mints the id.
    const opened = await openRunSession(
      url,
      { sessionId: "s-stateful", events: [], resumed: false },
      folders,
    );
    expect(opened.sessionId).not.toBe("s-stateful");
    const chat = await new AgentClient({ baseUrl: url }).resumeSession(
      opened.sessionId,
    );
    await chat.promptAndWait("my name is Ada");
    chat.dispose();
    await opened.close();
    const saved = await readSessionLog(folders);
    expect(saved.some((event) => event.payload.type === "turnEnd")).toBe(true);

    // The same agent process still holds it: a resume reattaches.
    const again = await openRunSession(
      url,
      {
        sessionId: "s-stateful",
        events: saved,
        resumed: true,
        agentSessionId: opened.sessionId,
      },
      folders,
    );
    expect(again.sessionId).toBe(opened.sessionId);
    await again.close();

    // One that the agent does not hold, or no agent id at all, is refused.
    await expect(
      openRunSession(
        url,
        {
          sessionId: "s-stateful",
          events: saved,
          resumed: true,
          agentSessionId: "gone",
        },
        folders,
      ),
    ).rejects.toThrow(/no longer holds session gone/);
    await expect(
      openRunSession(
        url,
        { sessionId: "s-stateful", events: saved, resumed: true },
        folders,
      ),
    ).rejects.toThrow(/cannot take a chat history/);
  } finally {
    agent.stop(true);
  }
});

test("the agent's own session id is kept in session.json across runs", async () => {
  const home = await newHome();
  const folders = sessionFolders("s-named", home);
  await makeSessionFolders(folders);
  await writeSessionMeta(folders, {
    sessionId: "s-named",
    agent: { name: "notes", version: "1.0.0", sha256: SHA },
    source: "/src/notes",
  });
  await recordAgentSessionId(folders, "agent-7");
  const run = await chooseRunSession(
    choice(home, { resume: "s-named" }),
    terminal([]).io,
  );
  expect(run.agentSessionId).toBe("agent-7");
});
