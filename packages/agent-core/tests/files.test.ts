// Tests the session files folder helpers: FILES_ROOT with its old name as a
// fallback, a read that waits for a file the host has not fetched yet, the
// FILES_ROOT file store under the SDK server, and the publish spool follower.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentClient,
  type AgentEvent,
  createAgentServer,
  fileResource,
} from "@portal-protocol/core/v1";
import {
  FilesRootStore,
  filesRootFrom,
  followPublishSpool,
  parsePublishedFile,
  parseSpoolLine,
  readSessionFile,
} from "../src/index.ts";

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "axe-kit-files-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const bytes = (text: string) => new TextEncoder().encode(text);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

let arrivals = 0;

/** Writes a file the way a host fetches one: a temporary name, then a rename.
 * Each arrival gets a later mtime than the one before. The store caches a
 * digest by size and mtime, and a Linux filesystem's mtime is coarse enough
 * that two same-size versions written in a row can share one, so the second
 * would be read as the first (seen on CI, where v0 and v4 are both 2 bytes). */
async function arrive(path: string, text: string): Promise<void> {
  const file = join(root, path);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(`${file}.part`, text);
  arrivals += 1;
  const when = new Date(1_700_000_000_000 + arrivals * 1000);
  await utimes(`${file}.part`, when, when);
  await rename(`${file}.part`, file);
}

test("FILES_ROOT names the folder, and ARTIFACTS_ROOT is the fallback", () => {
  expect(filesRootFrom({ FILES_ROOT: "/f", ARTIFACTS_ROOT: "/a" })).toBe("/f");
  expect(filesRootFrom({ ARTIFACTS_ROOT: "/a" })).toBe("/a");
  expect(filesRootFrom({ FILES_ROOT: " " })).toBeUndefined();
});

test("a read waits for a file that has not arrived, and refuses a bad path", async () => {
  const read = readSessionFile(root, "uploads/a.txt", { timeoutMs: 2000 });
  setTimeout(() => void arrive("uploads/a.txt", "late"), 150);
  expect(new TextDecoder().decode(await read)).toBe("late");
  expect(
    await readSessionFile(root, "uploads/none.txt", { timeoutMs: 50 }),
  ).toBeUndefined();
  // A pinned version that is not there is not returned.
  expect(
    await readSessionFile(root, "uploads/a.txt", {
      sha256: sha("other"),
      timeoutMs: 50,
    }),
  ).toBeUndefined();
  await expect(readSessionFile(root, "../etc/passwd")).rejects.toThrow(
    /not a session file path/,
  );
});

test("the store serves uploads, host fetches, and published files", async () => {
  const published: string[] = [];
  const store = new FilesRootStore(root, {
    waitMs: 2000,
    staging: join(root, "..", `${root.split("/").at(-1)}-staging`),
    publish: async (path) => {
      published.push(path);
    },
  });
  const agent = createAgentServer({
    name: "files",
    runTurn: async (ctx) => {
      await ctx.publishFile("renders/chart.png", bytes("chart"));
      const read = await ctx.readFile("uploads/fetched.txt");
      ctx
        .message()
        .end([{ type: "text", text: new TextDecoder().decode(read?.bytes) }]);
      return undefined;
    },
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const client = new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  });
  const session = await client.createSession();
  try {
    await session.connect();
    // An upload to the agent's own route lands in uploads/.
    const { file } = await session.uploadFile(bytes("notes"), {
      name: "notes.txt",
    });
    expect(file.path).toBe("uploads/notes.txt");
    // The addFile claimed the upload: the file stays, it waits no more, and
    // a second addFile of it is refused.
    await waitForAsync(
      async () => (await store.uploads(session.id)).length === 0,
    );
    expect(await readFile(join(root, "uploads/notes.txt"), "utf8")).toBe(
      "notes",
    );
    await expect(
      session.addFile({ path: file.path, sha256: file.sha256 }),
    ).rejects.toMatchObject({ code: "upload-not-found" });
    // An upload the host fetches arrives after its addFile.
    const added = session.addFile({
      path: "uploads/fetched.txt",
      sha256: sha("from the host"),
    });
    setTimeout(() => void arrive("uploads/fetched.txt", "from the host"), 150);
    await added;
    expect(agent.listFiles(session.id).map((f) => f.path)).toEqual([
      "uploads/fetched.txt",
      "uploads/notes.txt",
    ]);
    // A published file is written at its path and given to the host first.
    const outcome = await session.promptAndWait([
      { type: "text", text: "go" },
      fileResource("uploads/fetched.txt"),
    ]);
    expect(outcome.text).toBe("from the host");
    expect(await readFile(join(root, "renders/chart.png"), "utf8")).toBe(
      "chart",
    );
    expect(published).toEqual(["renders/chart.png"]);
    const ranged = await session.readFile("renders/chart.png", {
      range: { start: 1, end: 3 },
    });
    expect(await ranged.text()).toBe("ha");
    // Removing an upload deletes its file, in the background.
    await session.removeFile("uploads/notes.txt");
    await waitFor(() => agent.listFiles(session.id).length === 2);
    await waitForAsync(
      async () =>
        (await readFile(join(root, "uploads/notes.txt")).catch(
          () => undefined,
        )) === undefined,
    );
  } finally {
    session.dispose();
    await server.stop(true);
  }
});

test("the spool follower announces host publishes once each", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const client = new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  });
  const session = await client.createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}.jsonl`);
  const errors: string[] = [];
  let announced = 0;
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (id) => agent.listFiles(id),
      announceFile: (id, file, options) => {
        announced += 1;
        return agent.announceFile(id, file, options);
      },
      removeFile: (id, path, options) => agent.removeFile(id, path, options),
    },
    intervalMs: 60_000,
    onError: (file) => errors.push(file.path),
  });
  const line = (path: string, text: string) =>
    `${JSON.stringify({ path, sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  try {
    await follower.poll(); // No spool yet.
    await arrive("out/a.txt", "one");
    await appendFile(spool, line("out/a.txt", "one"));
    await appendFile(spool, "not json\n");
    // Half a line waits for its end.
    await appendFile(spool, line("out/b.txt", "two").slice(0, 10));
    await follower.poll();
    expect(agent.listFiles(session.id).map((f) => f.path)).toEqual([
      "out/a.txt",
    ]);
    // Read again: nothing is announced twice.
    await follower.poll();
    await arrive("out/b.txt", "two");
    await appendFile(spool, line("out/b.txt", "two").slice(10));
    await follower.poll();
    expect(announced).toBe(2);
    // A line whose bytes are not there is retried, not lost.
    await appendFile(spool, line("out/c.txt", "three"));
    await follower.poll();
    expect(errors).toEqual(["out/c.txt"]);
    await arrive("out/c.txt", "three");
    await follower.poll();
    expect(agent.listFiles(session.id).map((f) => f.path)).toEqual([
      "out/a.txt",
      "out/b.txt",
      "out/c.txt",
    ]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

test("a spool line for an upload, or a malformed one, is skipped", () => {
  const good = {
    path: "a.txt",
    sha256: sha("a"),
    size: 1,
    mimeType: "text/plain",
  };
  expect(parsePublishedFile(JSON.stringify(good))).toEqual(good);
  expect(
    parsePublishedFile(JSON.stringify({ ...good, path: "uploads/a.txt" })),
  ).toBeUndefined();
  expect(
    parsePublishedFile(JSON.stringify({ ...good, size: -1 })),
  ).toBeUndefined();
  expect(parsePublishedFile("[]")).toBeUndefined();
});

test("a removal line removes the announced version once, and never a stale or replayed one", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}-remove.jsonl`);
  const removed: string[] = [];
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (id) => agent.listFiles(id),
      announceFile: (id, file, options) =>
        agent.announceFile(id, file, options),
      removeFile: (id, path, options) => {
        removed.push(path);
        return agent.removeFile(id, path, options);
      },
    },
    intervalMs: 60_000,
  });
  const add = (path: string, text: string) =>
    `${JSON.stringify({ path, sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  const remove = (path: string, text: string) =>
    `${JSON.stringify({ path, sha256: sha(text), removed: true })}\n`;
  const paths = () => agent.listFiles(session.id).map((f) => f.path);
  try {
    await arrive("out/a.txt", "one");
    await arrive("out/b.txt", "two");
    await appendFile(spool, add("out/a.txt", "one") + add("out/b.txt", "two"));
    await follower.poll();
    expect(paths()).toEqual(["out/a.txt", "out/b.txt"]);

    // A removal line removes its version: exactly one fileRemoved.
    await appendFile(spool, remove("out/a.txt", "one"));
    await follower.poll();
    expect(paths()).toEqual(["out/b.txt"]);
    expect(removed).toEqual(["out/a.txt"]);

    // Malformed removal lines are skipped like malformed add lines.
    await appendFile(
      spool,
      `${JSON.stringify({ path: "out/b.txt", sha256: "nope", removed: true })}\n` +
        remove("uploads/x.txt", "x") +
        `{"removed":true}\n`,
    );
    await follower.poll();
    expect(paths()).toEqual(["out/b.txt"]);

    // A line for a version that is not current does nothing.
    await appendFile(spool, remove("out/b.txt", "an older version"));
    await follower.poll();
    expect(paths()).toEqual(["out/b.txt"]);

    // A replay does nothing again: a new follower reads the whole spool,
    // and the removed file is not current.
    const replay = followPublishSpool({
      file: spool,
      server: agent,
      intervalMs: 60_000,
    });
    try {
      await replay.poll();
    } finally {
      replay.stop();
    }
    expect(paths()).toEqual(["out/b.txt"]);
    expect(removed).toEqual(["out/a.txt"]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

test("a publish removed before the next read removes the version shown, and nothing else", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}-order.jsonl`);
  const added: string[] = [];
  const removed: string[] = [];
  const errors: string[] = [];
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (id) => agent.listFiles(id),
      announceFile: (id, file, options) => {
        added.push(file.sha256);
        return agent.announceFile(id, file, options);
      },
      removeFile: (id, path, options) => {
        removed.push(path);
        return agent.removeFile(id, path, options);
      },
    },
    intervalMs: 60_000,
    onError: (file) => errors.push(file.path),
  });
  const add = (text: string, path = "out/a.txt") =>
    `${JSON.stringify({ path, sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  const remove = (text: string, path = "out/a.txt") =>
    `${JSON.stringify({ path, sha256: sha(text), removed: true })}\n`;
  const shas = () => agent.listFiles(session.id).map((f) => f.sha256);
  try {
    // v0 is shown. The agent publishes v1 and removes it before the next
    // poll, so v1's bytes are gone from the store: the session ends with no
    // file, with one removal and no announcement of v1.
    await arrive("out/a.txt", "v0");
    await appendFile(spool, add("v0"));
    await follower.poll();
    expect(shas()).toEqual([sha("v0")]);
    await appendFile(spool, add("v1") + remove("v1"));
    await follower.poll();
    expect(shas()).toEqual([]);
    expect(added).toEqual([sha("v0")]);
    expect(removed).toEqual(["out/a.txt"]);
    expect(errors).toEqual([]);

    // With no file shown, a publish and its removal emit nothing.
    await appendFile(spool, add("v2") + remove("v2"));
    await follower.poll();
    expect(shas()).toEqual([]);
    expect(added).toEqual([sha("v0")]);
    expect(removed).toEqual(["out/a.txt"]);

    // Only the newest line of a path is applied: a publish whose bytes are
    // gone is never tried when a later line follows it.
    await arrive("out/a.txt", "v4");
    await appendFile(spool, add("v3") + remove("other") + add("v4"));
    await follower.poll();
    expect(shas()).toEqual([sha("v4")]);
    expect(errors).toEqual([]);

    // A publish and its removal, then a publish: one replacement, with no
    // removal in between.
    await arrive("out/a.txt", "v8");
    await appendFile(spool, add("v7") + remove("v7") + add("v8"));
    await follower.poll();
    expect(shas()).toEqual([sha("v8")]);
    expect(removed).toEqual(["out/a.txt"]);

    // Two publishes in one poll end at the second.
    await arrive("out/a.txt", "v5");
    await appendFile(spool, add("v5"));
    await arrive("out/a.txt", "v6");
    await appendFile(spool, add("v6"));
    await follower.poll();
    expect(shas()).toEqual([sha("v6")]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

test("a removal whose version changed after the listing is removed when the agent republished that version", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}-relist.jsonl`);
  // The agent publishes v1 after the follower listed v0 and before the
  // folded removal, which names v0: the compare-and-set refuses it.
  let publishFirst = true;
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (id) => agent.listFiles(id),
      announceFile: (id, file, options) =>
        agent.announceFile(id, file, options),
      removeFile: async (id, path, options) => {
        if (publishFirst) {
          publishFirst = false;
          await agent.publishFile(id, path, bytes("v1"));
        }
        return agent.removeFile(id, path, options);
      },
    },
    intervalMs: 60_000,
  });
  const add = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  const remove = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), removed: true })}\n`;
  const shas = () => agent.listFiles(session.id).map((f) => f.sha256);
  try {
    await arrive("out/a.txt", "v0");
    await appendFile(spool, add("v0"));
    await follower.poll();
    expect(shas()).toEqual([sha("v0")]);
    // v1 is published and removed in the unread lines; the agent's own v1
    // is the version the line names, so it is removed in the same read.
    await appendFile(spool, add("v1") + remove("v1"));
    await follower.poll();
    expect(shas()).toEqual([]);
    // A version the agent publishes before the next read is never removed.
    await agent.publishFile(session.id, "out/a.txt", bytes("v3"));
    await follower.poll();
    expect(shas()).toEqual([sha("v3")]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

test("a removal after the agent's first publish of that version mid-poll removes it", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}-first.jsonl`);
  // The session had no file when the follower listed it: that listing is
  // taken before the agent's first publish, so it is empty. Later listings
  // are current.
  let stale = true;
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (id) => {
        if (stale) {
          stale = false;
          return [];
        }
        return agent.listFiles(id);
      },
      announceFile: (id, file, options) =>
        agent.announceFile(id, file, options),
      removeFile: (id, path, options) => agent.removeFile(id, path, options),
    },
    intervalMs: 60_000,
  });
  const add = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  const remove = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), removed: true })}\n`;
  const shas = () => agent.listFiles(session.id).map((f) => f.sha256);
  try {
    // The agent's first publish of v1 lands after the listing; the spool
    // lines publish v1 and remove v1, so the session's v1 is removed.
    await agent.publishFile(session.id, "out/a.txt", bytes("v1"));
    await appendFile(spool, add("v1") + remove("v1"));
    await follower.poll();
    expect(shas()).toEqual([]);
    await follower.poll();
    expect(shas()).toEqual([]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

test("a removal never removes a different version the agent first published mid-poll", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}-first.jsonl`);
  // The session had no file when the follower listed it: that listing is
  // taken before the agent's first publish, so it is empty. Later listings
  // are current.
  let stale = true;
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (id) => {
        if (stale) {
          stale = false;
          return [];
        }
        return agent.listFiles(id);
      },
      announceFile: (id, file, options) =>
        agent.announceFile(id, file, options),
      removeFile: (id, path, options) => agent.removeFile(id, path, options),
    },
    intervalMs: 60_000,
  });
  const add = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  const remove = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), removed: true })}\n`;
  const shas = () => agent.listFiles(session.id).map((f) => f.sha256);
  try {
    // The agent's first publish is v2, not the v1 the lines name: v2 stays.
    await agent.publishFile(session.id, "out/a.txt", bytes("v2"));
    await appendFile(spool, add("v1") + remove("v1"));
    await follower.poll();
    expect(shas()).toEqual([sha("v2")]);
    await follower.poll();
    expect(shas()).toEqual([sha("v2")]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

/** A session whose list hides `out/a.txt` while `hidden.on` is set: the
 * agent's publish wrote its spool line and its bytes, and has not reached the
 * list yet. `calls` counts `removeFile` calls. */
async function pendingSetup(name: string) {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}-${name}.jsonl`);
  const hidden = { on: true };
  const calls: string[] = [];
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (id) => (hidden.on ? [] : agent.listFiles(id)),
      announceFile: (id, file, options) =>
        agent.announceFile(id, file, options),
      removeFile: (id, path, options) => {
        calls.push(options?.ifCurrent ?? "");
        return agent.removeFile(id, path, options);
      },
    },
    intervalMs: 60_000,
  });
  const add = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  const remove = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), removed: true })}\n`;
  const shas = () => agent.listFiles(session.id).map((f) => f.sha256);
  const cleanup = async () => {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  };
  return {
    agent,
    session,
    spool,
    hidden,
    calls,
    follower,
    add,
    remove,
    shas,
    cleanup,
  };
}

test("a removal of a version the agent's publish has not yet listed is applied when it lands", async () => {
  const t = await pendingSetup("late");
  try {
    await t.agent.publishFile(t.session.id, "out/a.txt", bytes("v1"));
    await appendFile(t.spool, t.add("v1") + t.remove("v1"));
    await t.follower.poll();
    expect(t.calls).toEqual([]);
    expect(t.shas()).toEqual([sha("v1")]);
    // The publish reaches the list a poll later.
    t.hidden.on = false;
    await t.follower.poll();
    expect(t.shas()).toEqual([]);
    expect(t.calls).toEqual([sha("v1")]);
  } finally {
    await t.cleanup();
  }
});

test("a removal that never finds its version is dropped after a few polls", async () => {
  const t = await pendingSetup("never");
  try {
    await appendFile(t.spool, t.add("v1") + t.remove("v1"));
    for (let i = 0; i < 5; i++) await t.follower.poll();
    expect(t.calls).toEqual([]);
    // Past the bound the removal is gone: a late v1 stays.
    t.hidden.on = false;
    await t.agent.publishFile(t.session.id, "out/a.txt", bytes("v1"));
    await t.follower.poll();
    await t.follower.poll();
    expect(t.shas()).toEqual([sha("v1")]);
    expect(t.calls).toEqual([]);
  } finally {
    await t.cleanup();
  }
});

test("a later line for the path cancels a waiting removal", async () => {
  const t = await pendingSetup("superseded");
  try {
    await t.agent.publishFile(t.session.id, "out/a.txt", bytes("v1"));
    await appendFile(t.spool, t.add("v1") + t.remove("v1"));
    await t.follower.poll();
    // v1 lands, and the agent publishes v1 again: that line supersedes the
    // removal, so the version it republished stays.
    t.hidden.on = false;
    await appendFile(t.spool, t.add("v1"));
    await t.follower.poll();
    await t.follower.poll();
    expect(t.shas()).toEqual([sha("v1")]);
    expect(t.calls).toEqual([]);
  } finally {
    await t.cleanup();
  }
});

test("a waiting removal never removes a different version that appears", async () => {
  const t = await pendingSetup("different");
  try {
    await appendFile(t.spool, t.add("v1") + t.remove("v1"));
    await t.follower.poll();
    t.hidden.on = false;
    await t.agent.publishFile(t.session.id, "out/a.txt", bytes("v2"));
    await t.follower.poll();
    await t.follower.poll();
    expect(t.shas()).toEqual([sha("v2")]);
    expect(t.calls).toEqual([]);
  } finally {
    await t.cleanup();
  }
});

test("a new spool drops a waiting removal", async () => {
  const t = await pendingSetup("reset");
  try {
    await t.agent.publishFile(t.session.id, "out/a.txt", bytes("v1"));
    await appendFile(t.spool, t.add("v1") + t.remove("v1"));
    await t.follower.poll();
    // The spool starts over before v1 reaches the list: the old removal
    // is not applied.
    await writeFile(t.spool, "");
    t.hidden.on = false;
    await t.follower.poll();
    await t.follower.poll();
    expect(t.shas()).toEqual([sha("v1")]);
    expect(t.calls).toEqual([]);
  } finally {
    await t.cleanup();
  }
});

test("a folded removal also removes the named version when the agent's publish of it lands later", async () => {
  const t = await pendingSetup("fold-late");
  t.hidden.on = false;
  try {
    await arrive("out/a.txt", "v0");
    await appendFile(t.spool, t.add("v0"));
    await t.follower.poll();
    // The agent's publish of v1 spooled its line, and the removal of v1
    // followed, before v1 reached the list: the fold removes v0.
    await appendFile(t.spool, t.add("v1") + t.remove("v1"));
    await t.follower.poll();
    expect(t.shas()).toEqual([]);
    // v1 then lands, and its removal is applied.
    await t.agent.publishFile(t.session.id, "out/a.txt", bytes("v1"));
    await t.follower.poll();
    expect(t.shas()).toEqual([]);
    expect(t.calls).toEqual([sha("v0"), sha("v1")]);
  } finally {
    await t.cleanup();
  }
});

test("a folded removal never removes a different version the agent published meanwhile", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}-relist.jsonl`);
  // The agent publishes its own v2 (its bytes are on disk) after the
  // follower listed v0 and before the folded removal of v1.
  let publishFirst = true;
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (id) => agent.listFiles(id),
      announceFile: (id, file, options) =>
        agent.announceFile(id, file, options),
      removeFile: async (id, path, options) => {
        if (publishFirst) {
          publishFirst = false;
          await agent.publishFile(id, path, bytes("v2"));
        }
        return agent.removeFile(id, path, options);
      },
    },
    intervalMs: 60_000,
  });
  const add = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  const remove = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), removed: true })}\n`;
  const shas = () => agent.listFiles(session.id).map((f) => f.sha256);
  try {
    await arrive("out/a.txt", "v0");
    await appendFile(spool, add("v0"));
    await follower.poll();
    expect(shas()).toEqual([sha("v0")]);
    await appendFile(spool, add("v1") + remove("v1"));
    await follower.poll();
    await follower.poll();
    // v2 is live: no read removes it.
    expect(shas()).toEqual([sha("v2")]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

test("a removal line never removes a version the agent published meanwhile", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}-remove-race.jsonl`);
  const add = (text: string) =>
    `${JSON.stringify({ path: "out/a.txt", sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  // The agent publishes v2 between the follower's list and its removal.
  let publishFirst = true;
  const removals: (AgentEvent | undefined)[] = [];
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (id) => agent.listFiles(id),
      announceFile: (id, file, options) =>
        agent.announceFile(id, file, options),
      removeFile: async (id, path, options) => {
        if (publishFirst) {
          publishFirst = false;
          await agent.publishFile(id, "out/a.txt", bytes("v2"));
          await appendFile(spool, add("v2"));
        }
        const event = await agent.removeFile(id, path, options);
        removals.push(event);
        return event;
      },
    },
    intervalMs: 60_000,
  });
  const current = () =>
    agent
      .listFiles(session.id)
      .filter((f) => f.path === "out/a.txt")
      .map((f) => f.sha256);
  try {
    await arrive("out/a.txt", "v1");
    await appendFile(spool, add("v1"));
    await follower.poll();
    expect(current()).toEqual([sha("v1")]);
    await appendFile(
      spool,
      `${JSON.stringify({ path: "out/a.txt", sha256: sha("v1"), removed: true })}\n`,
    );
    await follower.poll();
    await follower.poll();
    // No fileRemoved: v2 was never removed, not even for a moment.
    expect(removals).toEqual([undefined]);
    expect(current()).toEqual([sha("v2")]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

test("a removal spool line parses only with a valid path and digest", () => {
  const removal = { path: "a.txt", sha256: sha("a"), removed: true as const };
  expect(parseSpoolLine(JSON.stringify(removal))).toEqual(removal);
  for (const bad of [
    { ...removal, path: "uploads/a.txt" },
    { ...removal, sha256: "x" },
    { sha256: removal.sha256, removed: true },
  ])
    expect(parseSpoolLine(JSON.stringify(bad))).toBeUndefined();
});

/** Waits until a condition holds, polling briefly. */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !condition(); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
}

/** Waits up to 2 s for an async condition, then asserts it. */
async function waitForAsync(condition: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 400 && !(await condition()); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(await condition()).toBe(true);
}

test("a wait ends at once for a file that is not on its way", async () => {
  const started = Date.now();
  expect(
    await readSessionFile(root, "uploads/typo.txt", {
      timeoutMs: 5000,
      pending: () => false,
    }),
  ).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(1000);
  // While it is on its way, the wait goes on until it arrives.
  const read = readSessionFile(root, "uploads/b.txt", {
    timeoutMs: 2000,
    pending: () => true,
  });
  setTimeout(() => void arrive("uploads/b.txt", "here"), 100);
  expect(new TextDecoder().decode(await read)).toBe("here");
});

test("a read by digest waits for a file that the host has not fetched", async () => {
  const store = new FilesRootStore(root, { waitMs: 2000 });
  const read = store.read("s", sha("pending"));
  setTimeout(() => void arrive("uploads/p.txt", "pending"), 150);
  const stream = await read;
  expect(stream).toBeDefined();
  expect(await new Response(stream).text()).toBe("pending");
  const quick = new FilesRootStore(root, { waitMs: 50 });
  expect(await quick.read("s", sha("never"))).toBeUndefined();
});

test("the spool follower reads a path split inside a UTF-8 character", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const spool = join(root, "..", `${root.split("/").at(-1)}-utf8.jsonl`);
  const follower = followPublishSpool({
    file: spool,
    server: agent,
    intervalMs: 60_000,
  });
  try {
    await arrive("out/é.txt", "accent");
    const line = new TextEncoder().encode(
      `${JSON.stringify({ path: "out/é.txt", sha256: sha("accent"), size: 6, mimeType: "text/plain" })}\n`,
    );
    // Cut the line inside the two bytes of "é".
    const cut = line.indexOf(0xc3) + 1;
    await appendFile(spool, line.subarray(0, cut));
    await follower.poll();
    await appendFile(spool, line.subarray(cut));
    await follower.poll();
    expect(agent.listFiles(session.id).map((f) => f.path)).toEqual([
      "out/é.txt",
    ]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

test("the spool follower never replaces a version the agent published meanwhile", async () => {
  const store = new FilesRootStore(root);
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  await session.connect();
  const id = session.id;
  const spool = join(root, "..", `${root.split("/").at(-1)}-race.jsonl`);
  const line = (path: string, text: string) =>
    `${JSON.stringify({ path, sha256: sha(text), size: text.length, mimeType: "text/plain" })}\n`;
  // The agent publishes v2 between the follower's list and its announcement.
  let publishFirst = true;
  const follower = followPublishSpool({
    file: spool,
    server: {
      sessionIds: () => agent.sessionIds(),
      listFiles: (sessionId) => agent.listFiles(sessionId),
      announceFile: async (sessionId, file, options) => {
        if (publishFirst) {
          publishFirst = false;
          await agent.publishFile(sessionId, "out/a.txt", bytes("v2"));
          await appendFile(spool, line("out/a.txt", "v2"));
        }
        return agent.announceFile(sessionId, file, options);
      },
      removeFile: (sessionId, path, options) =>
        agent.removeFile(sessionId, path, options),
    },
    intervalMs: 60_000,
  });
  try {
    await arrive("out/a.txt", "v1");
    // A copy, so the v1 bytes stay after v2 replaces out/a.txt.
    await arrive("out/copy.txt", "v1");
    await appendFile(spool, line("out/a.txt", "v1"));
    await follower.poll();
    await follower.poll();
    const versions = agent
      .listFiles(id)
      .filter((f) => f.path === "out/a.txt")
      .map((f) => f.sha256);
    expect(versions).toEqual([sha("v2")]);
    await waitFor(() =>
      session.log.some((e) => e.payload.type === "fileAdded"),
    );
    const added = session.log
      .filter(
        (e) => e.payload.type === "fileAdded" && e.payload.path === "out/a.txt",
      )
      .map((e) => (e.payload.type === "fileAdded" ? e.payload.sha256 : ""));
    expect(added).toEqual([sha("v2")]);
  } finally {
    follower.stop();
    session.dispose();
    await server.stop(true);
    await rm(spool, { force: true });
  }
});

test("after a restart, an upload that the log added cannot be added again", async () => {
  // The first process added uploads/x.txt; its file stays in FILES_ROOT.
  await arrive("uploads/x.txt", "kept");
  const added = { type: "addFile", path: "uploads/x.txt", sha256: sha("kept") };
  const log = [
    {
      sessionId: "s",
      sequence: 1,
      commandId: "c-1",
      sender: { kind: "user" },
      payload: { type: "echoCommand", command: added },
    },
    {
      sessionId: "s",
      sequence: 2,
      sender: { kind: "user" },
      payload: {
        type: "fileAdded",
        path: "uploads/x.txt",
        sha256: sha("kept"),
        size: 4,
        mimeType: "text/plain",
      },
    },
  ];
  // A new process: a fresh store and server over the same folder.
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store: new FilesRootStore(root, { waitMs: 50 }) },
  });
  const base = "http://agent/portal.v1/sessions/s";
  const hydrated = await agent.fetch(
    new Request(base, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ events: log }),
    }),
  );
  expect(hydrated.status).toBe(200);
  const again = await agent.fetch(
    new Request(`${base}/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commandId: "c-2", payload: added }),
    }),
  );
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({
    error: { code: "upload-not-found" },
  });
});

/** A session over FILES_ROOT, a spool beside it, and a follower that
 * records the events it causes, for the removal sequences below. */
async function spoolSession(name: string, publishToSpool = false) {
  const spool = join(root, "..", `${root.split("/").at(-1)}-${name}.jsonl`);
  const line = (path: string, sha256: string, size: number) =>
    `${JSON.stringify({ path, sha256, size, mimeType: "text/plain" })}\n`;
  const store = new FilesRootStore(root, {
    // As on Agency: the agent's own publish is spooled before its fileAdded.
    publish: publishToSpool
      ? (path, stored) =>
          appendFile(spool, line(path, stored.sha256, stored.size))
      : undefined,
  });
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  const events: string[] = [];
  const shown = (path: string) =>
    agent.listFiles(session.id).find((f) => f.path === path)?.sha256;
  const followers: { stop(): void }[] = [];
  const follow = (onList?: () => void) => {
    const follower = followPublishSpool({
      file: spool,
      server: {
        sessionIds: () => agent.sessionIds(),
        listFiles: (id) => {
          onList?.();
          return agent.listFiles(id);
        },
        announceFile: async (id, file, options) => {
          const event = await agent.announceFile(id, file, options);
          if (event) events.push(`+${file.path}`);
          return event;
        },
        removeFile: async (id, path, options) => {
          const event = await agent.removeFile(id, path, options);
          // The version removed is the one the removal named.
          if (event) events.push(`-${path} ${options.ifCurrent}`);
          return event;
        },
      },
      intervalMs: 60_000,
      onError: () => undefined,
    });
    followers.push(follower);
    return follower;
  };
  return {
    agent,
    session,
    spool,
    events,
    follow,
    current: (path = "out/a.txt") => shown(path) ?? null,
    add: (text: string, path = "out/a.txt") =>
      line(path, sha(text), text.length),
    remove: (text: string, path = "out/a.txt") =>
      `${JSON.stringify({ path, sha256: sha(text), removed: true })}\n`,
    async close() {
      for (const follower of followers) follower.stop();
      session.dispose();
      await server.stop(true);
      await rm(spool, { force: true });
    },
  };
}

test("a publish and its removal read again, while another path waits for bytes, do nothing more", async () => {
  const s = await spoolSession("retry");
  const follower = s.follow();
  try {
    await arrive("out/a.txt", "v0");
    await appendFile(s.spool, s.add("v0"));
    await follower.poll();
    // b's bytes have not arrived, so its lines are read again at each poll.
    await appendFile(
      s.spool,
      s.add("v1") + s.remove("v1") + s.add("b", "out/b.txt"),
    );
    await follower.poll();
    expect(s.current()).toBe(null);
    await arrive("out/a.txt", "v2");
    await appendFile(s.spool, s.add("v2"));
    s.events.length = 0;
    await follower.poll();
    await follower.poll();
    expect(s.current()).toBe(sha("v2"));
    expect(s.events).toEqual(["+out/a.txt"]);
  } finally {
    await s.close();
  }
});

test("a follower that starts after a publish and its removal removes the version the session shows", async () => {
  const s = await spoolSession("restart");
  try {
    await arrive("out/a.txt", "v0");
    await appendFile(s.spool, s.add("v0"));
    const first = s.follow();
    await first.poll();
    first.stop();
    expect(s.current()).toBe(sha("v0"));
    // The process restarts before it reads v1 and its removal.
    await appendFile(s.spool, s.add("v1") + s.remove("v1"));
    await s.follow().poll();
    expect(s.current()).toBe(null);
  } finally {
    await s.close();
  }
});

// A guard: it passes with the list taken after the read too, since a test
// cannot publish between the follower's `stat` and its list without a hook
// there. It pins the outcome, not the window.
test("a version the agent publishes between the list and the read is never removed or replaced", async () => {
  const s = await spoolSession("direct", true);
  let publishing: Promise<unknown> | undefined;
  let race = false;
  const follower = s.follow(() => {
    if (!race) return;
    race = false;
    publishing = s.agent.publishFile(s.session.id, "out/a.txt", bytes("v2"));
  });
  try {
    await arrive("out/a.txt", "v0");
    await appendFile(s.spool, s.add("v0"));
    await follower.poll();
    await appendFile(s.spool, s.add("v1") + s.remove("v1"));
    s.events.length = 0;
    race = true;
    await follower.poll();
    await publishing;
    await follower.poll();
    await follower.poll();
    // v0 may be removed first, when the removal comes before v2's event.
    expect(s.current()).toBe(sha("v2"));
    expect(s.events.filter((e) => e.startsWith("-"))).not.toContain(
      `-out/a.txt ${sha("v2")}`,
    );
    expect(s.events.filter((e) => e.startsWith("+"))).toEqual([]);
  } finally {
    await s.close();
  }
});
