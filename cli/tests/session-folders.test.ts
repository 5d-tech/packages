// Where `aex run` keeps a session's STATE_ROOT and FILES_ROOT on this
// computer: one pair of folders per session, under ~/.aex/sessions.
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@portal-protocol/core/v1";
import {
  aexHomeDir,
  findSessions,
  lockSession,
  makeSessionFolders,
  readSessionLog,
  readSessionMeta,
  sessionFolders,
  writeSessionLog,
  writeSessionMeta,
} from "../src/cli/sessionFolders";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0))
    await rm(dir, { recursive: true, force: true });
});

test("a session's folders are state-root and files-root under its id", () => {
  expect(sessionFolders("s-1", "/home/a/.aex")).toEqual({
    root: "/home/a/.aex/sessions/s-1",
    stateRoot: "/home/a/.aex/sessions/s-1/state-root",
    filesRoot: "/home/a/.aex/sessions/s-1/files-root",
    meta: "/home/a/.aex/sessions/s-1/session.json",
    log: "/home/a/.aex/sessions/s-1/events.json",
    lock: "/home/a/.aex/sessions/s-1/run.lock",
  });
});

test("AEX_HOME moves ~/.aex", () => {
  const previous = process.env.AEX_HOME;
  process.env.AEX_HOME = "/elsewhere";
  try {
    expect(aexHomeDir()).toBe("/elsewhere");
  } finally {
    if (previous === undefined) delete process.env.AEX_HOME;
    else process.env.AEX_HOME = previous;
  }
});

test("an id that is not one safe path segment is refused", () => {
  for (const id of ["", "..", "../x", "a/b", ".hidden", "a b"])
    expect(() => sessionFolders(id, "/h")).toThrow();
});

test("making the folders keeps a resumed session's files, owner only", async () => {
  const home = await mkdtemp(join(tmpdir(), "aex-home-"));
  made.push(home);
  const folders = sessionFolders("s-2", home);
  await makeSessionFolders(folders);
  await writeFile(join(folders.filesRoot, "report.md"), "kept");
  await makeSessionFolders(folders);
  expect(await Bun.file(join(folders.filesRoot, "report.md")).text()).toBe(
    "kept",
  );
  expect((await stat(folders.root)).mode & 0o777).toBe(0o700);
});

/** A fresh AEX_HOME for one test. */
async function newHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "aex-home-"));
  made.push(home);
  return home;
}

const AGENT = { name: "notes", version: "1.0.0", sha256: "a".repeat(64) };

test("session.json records the agent, and a later run keeps createdAt", async () => {
  const folders = sessionFolders("s-3", await newHome());
  await makeSessionFolders(folders);
  const first = await writeSessionMeta(
    folders,
    { sessionId: "s-3", agent: AGENT, source: "/src/notes" },
    new Date("2026-11-01T00:00:00Z"),
  );
  await writeSessionMeta(
    folders,
    {
      sessionId: "s-3",
      agent: { ...AGENT, version: "1.1.0" },
      source: "/src/notes",
    },
    new Date("2026-11-02T00:00:00Z"),
  );
  expect(await readSessionMeta(folders)).toEqual({
    sessionId: "s-3",
    agent: { ...AGENT, version: "1.1.0" },
    source: "/src/notes",
    createdAt: first.createdAt,
    updatedAt: "2026-11-02T00:00:00.000Z",
  });
});

test("the saved log keeps the durable events only, and a broken one is refused", async () => {
  const folders = sessionFolders("s-4", await newHome());
  await makeSessionFolders(folders);
  expect(await readSessionLog(folders)).toEqual([]);
  const durable: AgentEvent = {
    sessionId: "s-4",
    sequence: 1,
    payload: { type: "turnStart", turnId: "t1" },
  };
  const transient: AgentEvent = {
    sessionId: "s-4",
    payload: {
      type: "textDelta",
      turnId: "t1",
      messageId: "m",
      contentIndex: 0,
      text: "hi",
    },
  };
  await writeSessionLog(folders, [durable, transient]);
  const saved = await readSessionLog(folders);
  expect(saved.map((event) => event.sequence)).toEqual([1]);
  await writeFile(folders.log, '{"events": 3}');
  await expect(readSessionLog(folders)).rejects.toThrow(
    /not a saved event log/,
  );
});

test("saved sessions of an agent are found by source, renamed or not, newest first", async () => {
  const home = await newHome();
  const save = async (id: string, name: string, source: string, at: string) => {
    const folders = sessionFolders(id, home);
    await makeSessionFolders(folders);
    await writeSessionMeta(
      folders,
      { sessionId: id, agent: { ...AGENT, name }, source },
      new Date(at),
    );
  };
  await save("old", "notes", "/src/notes", "2026-11-01T00:00:00Z");
  await save("new", "notes", "/src/notes", "2026-11-03T00:00:00Z");
  await save("renamed", "notes-2", "/src/notes", "2026-11-04T00:00:00Z");
  await save("other-source", "notes", "/src/copy", "2026-11-05T00:00:00Z");
  const found = await findSessions({ source: "/src/notes" }, home);
  expect(found.map((meta) => meta.sessionId)).toEqual([
    "renamed",
    "new",
    "old",
  ]);
  expect(await findSessions({ source: "/x" }, join(home, "none"))).toEqual([]);
});

test("one run at a time holds a session; a dead run's lock is taken over", async () => {
  const folders = sessionFolders("s-locked", await newHome());
  const release = await lockSession(folders);
  await expect(lockSession(folders)).rejects.toThrow(
    `in use by another aex run (pid ${process.pid})`,
  );
  await release();
  await (await lockSession(folders))();

  // A run that died without letting go: no process has this pid.
  await writeFile(folders.lock, "2147483646\n");
  const taken = await lockSession(folders);
  expect((await readFile(folders.lock, "utf8")).trim()).toBe(
    String(process.pid),
  );
  await taken();
  await expect(stat(folders.lock)).rejects.toThrow();
});
