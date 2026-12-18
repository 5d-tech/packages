// Drives the session file feature of the SDK server through a real HTTP
// server and the SDK client: the card's `files`, upload then `addFile`, the
// list and read routes with `Range`, `removeFile`, `publishFile`, refusal of a
// broken attachment, scene `file` entries, a cut seed that resolves a file
// from checkpoint state (Portal.md, "Files"), and `announceFile` for bytes
// that reached the store another way.
import { expect, test } from "bun:test";
import { AgentClient, type AgentSession } from "./client.ts";
import { encodeCheckpointData } from "./engine-checkpoint.ts";
import { MemoryFileStore } from "./file-store.ts";
import { fileResource, formatFileReference } from "./files.ts";
import { newTimeOrderedId } from "./ids.ts";
import { SCENE_ENTRY_FILE_MAX_BYTES } from "./scene-limits.ts";
import { type AgentServer, createAgentServer, type RunTurn } from "./server.ts";
import { type TranscriptMessage, transcriptFromEvents } from "./transcript.ts";
import { contentText, textBlock } from "./types.ts";
import { parseJsonText, parseUploadedFile } from "./wire.ts";

/** The lowercase hex SHA-256 of UTF-8 text. */
function sha256Hex(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

/** Runs one test against a fresh agent with files, served on a free port. */
async function withFilesAgent(
  run: (context: {
    agent: AgentServer;
    client: AgentClient;
    session: AgentSession;
    base: string;
  }) => Promise<void>,
  runTurn: RunTurn = async () => undefined,
  limits: { maxFileBytes?: number; maxTotalBytes?: number } = {},
): Promise<void> {
  const agent = createAgentServer({
    name: "files",
    runTurn,
    files: { store: new MemoryFileStore(), ...limits },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const base = `http://127.0.0.1:${server.port}`;
  const client = new AgentClient({ baseUrl: base });
  const session = await client.createSession();
  try {
    await run({ agent, client, session, base });
  } finally {
    session.dispose();
    await server.stop(true);
  }
}

/** Waits until a condition holds, polling briefly. */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
}

const bytes = (text: string) => new TextEncoder().encode(text);

test("the card advertises files, and an agent without files has no routes", async () => {
  await withFilesAgent(async ({ client }) => {
    expect((await client.card()).endpoint.files).toEqual({
      maxFileBytes: 1_073_741_824,
    });
  });
  const plain = createAgentServer({ name: "plain", runTurn: async () => {} });
  const server = Bun.serve({ port: 0, fetch: plain.fetch });
  try {
    const client = new AgentClient({
      baseUrl: `http://127.0.0.1:${server.port}`,
    });
    const session = await client.createSession();
    expect((await client.card()).endpoint.files).toBeUndefined();
    const listed = await fetch(session.fileUrl());
    expect(listed.status).toBe(404);
    await expect(
      session.addFile({ path: "uploads/a.txt", sha256: "a".repeat(64) }),
    ).rejects.toMatchObject({ code: "invalid-command" });
    session.dispose();
  } finally {
    await server.stop(true);
  }
});

test("upload, addFile, list, read with Range, and removeFile", async () => {
  await withFilesAgent(async ({ session }) => {
    await session.connect();
    const { file, ack } = await session.uploadFile(bytes("hello world"), {
      name: "Q3 Report.txt",
      mimeType: "text/plain; charset=utf-8",
    });
    expect(file).toMatchObject({
      path: "uploads/Q3 Report.txt",
      size: 11,
      mimeType: "text/plain",
    });
    await waitFor(() => session.lastSequence >= ack.sequence + 1);
    const added = session.log.find(
      (event) => event.sequence === ack.sequence + 1,
    );
    expect(added?.payload).toEqual({ type: "fileAdded", ...file });
    expect(added?.sender).toEqual({ kind: "user" });

    // A second upload of the same name gets a new path.
    const second = await session.storeFile(bytes("x"), {
      name: "Q3 Report.txt",
    });
    expect(second.path).toBe("uploads/Q3 Report-1.txt");

    const list = await session.listFiles();
    expect(list.files.map((entry) => entry.path)).toEqual([file.path]);
    expect(list.files[0]?.sequence).toBe(ack.sequence + 1);

    const whole = await session.readFile(file.path);
    expect(whole.headers.get("etag")).toBe(`"${file.sha256}"`);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(whole.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await whole.text()).toBe("hello world");
    const part = await session.readFile(file.path, {
      range: { start: 6, end: 11 },
    });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 6-10/11");
    expect(await part.text()).toBe("world");
    const unsatisfiable = await fetch(session.fileUrl(file.path), {
      headers: { range: "bytes=20-" },
    });
    expect(unsatisfiable.status).toBe(416);
    await expect(session.readFile("uploads/none.txt")).rejects.toMatchObject({
      code: "file-not-found",
    });

    await session.removeFile(file.path);
    await expect(session.readFile(file.path)).rejects.toMatchObject({
      code: "file-removed",
    });
    await expect(session.removeFile(file.path)).rejects.toMatchObject({
      code: "file-missing",
    });
    expect((await session.listFiles()).files).toEqual([]);
  });
});

test("addFile without a pending upload is upload-not-found; uploads respect the limits", async () => {
  await withFilesAgent(
    async ({ session }) => {
      await expect(
        session.addFile({ path: "uploads/a.txt", sha256: "a".repeat(64) }),
      ).rejects.toMatchObject({ code: "upload-not-found", status: 409 });
      await expect(
        session.storeFile(bytes("123456789"), { name: "big.bin" }),
      ).rejects.toMatchObject({ code: "file-too-large", status: 413 });
      await session.uploadFile(bytes("12345"), { name: "a.bin" });
      await expect(
        session.storeFile(bytes("123456"), { name: "b.bin" }),
      ).rejects.toMatchObject({ code: "file-quota-exceeded", status: 413 });
    },
    undefined,
    { maxFileBytes: 8, maxTotalBytes: 10 },
  );
});

// Finding #77 of the CodeRabbit scan: one upload read every pending upload
// record three times, and empty uploads can make many records.
test("an upload reads the pending uploads once, and still counts them", async () => {
  /** A memory store that counts the reads of all pending uploads. */
  class CountingStore extends MemoryFileStore {
    reads = 0;

    /** Counts the read, then reads as the memory store does. */
    override async uploads(sessionId: string) {
      this.reads += 1;
      return super.uploads(sessionId);
    }
  }
  const store = new CountingStore();
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store, maxTotalBytes: 10 },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const client = new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  });
  const session = await client.createSession();
  try {
    for (const name of ["a.bin", "b.bin"]) {
      const before = store.reads;
      await session.storeFile(bytes("1234"), { name });
      expect(store.reads - before).toBe(1);
    }
    // 4 + 4 pending bytes and 3 more are over 10.
    await expect(
      session.storeFile(bytes("123"), { name: "c.bin" }),
    ).rejects.toMatchObject({ code: "file-quota-exceeded", status: 413 });
  } finally {
    session.dispose();
    await server.stop(true);
  }
});

// Part of 5D-762: empty uploads add no bytes, so only a count bounds them.
test("a session holds at most maxPendingUploads pending uploads", async () => {
  const store = new MemoryFileStore();
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store, maxPendingUploads: 2 },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const client = new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  });
  const session = await client.createSession();
  try {
    const first = await session.storeFile(bytes(""), { name: "a.bin" });
    await session.storeFile(bytes(""), { name: "b.bin" });
    await expect(
      session.storeFile(bytes(""), { name: "c.bin" }),
    ).rejects.toMatchObject({ code: "file-quota-exceeded", status: 413 });
    expect(await store.uploads(session.id)).toHaveLength(2);
    // An addFile makes a pending upload a current file, which frees a slot.
    await session.addFile({ path: first.path, sha256: first.sha256 });
    await session.storeFile(bytes(""), { name: "c.bin" });
  } finally {
    session.dispose();
    await server.stop(true);
  }
});

// CodeRabbit scan, review of PR 97: a claimed record counted nowhere once its
// file was removed, if the store was slow to delete it or failed to.
test("a claimed upload record the store still holds counts once its file is removed", async () => {
  /** A memory store whose delete of a pending upload never takes effect. */
  class StuckDeleteStore extends MemoryFileStore {
    /** Does nothing, as a store whose delete failed. */
    override async deleteUpload(): Promise<void> {}
  }
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store: new StuckDeleteStore(), maxTotalBytes: 10 },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const client = new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  });
  const session = await client.createSession();
  try {
    const { file } = await session.uploadFile(bytes("12345"), {
      name: "a.bin",
    });
    await session.removeFile(file.path);
    // The record stays in the store, so its 5 bytes still count: 5 + 6 > 10.
    await expect(
      session.storeFile(bytes("123456"), { name: "b.bin" }),
    ).rejects.toMatchObject({ code: "file-quota-exceeded", status: 413 });
  } finally {
    session.dispose();
    await server.stop(true);
  }
});

test("a command whose attachment does not resolve is refused", async () => {
  await withFilesAgent(async ({ session }) => {
    await expect(
      session.sendCommand({
        type: "prompt",
        turnId: "t-broken",
        content: [textBlock("look"), fileResource("uploads/missing.png")],
      }),
    ).rejects.toMatchObject({ code: "invalid-command" });
    const { file } = await session.uploadFile(bytes("png"), { name: "p.png" });
    const outcome = await session.promptAndWait([
      textBlock("look"),
      fileResource(file.path, { mimeType: "image/png" }),
    ]);
    expect(outcome.turnEnd.stopReason).toBe("endTurn");
  });
});

// Finding #15 of the CodeRabbit scan: each attachment of a command once
// scanned the whole log on its own, repeats included, so a long log times
// many attachments blocked the event loop.
test("checking many attachments against a long log scans the log once", async () => {
  const store = new MemoryFileStore();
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
  try {
    // One path with many versions, and one attachment pinned to each of
    // them, then as many repeats of an attachment without a pin.
    const versions = 5000;
    const attachments = [];
    for (let index = 0; index < versions; index += 1) {
      const stored = await store.put(session.id, bytes(`v${index}`));
      await agent.announceFile(session.id, {
        path: "renders/chart.png",
        ...stored,
        mimeType: "image/png",
      });
      attachments.push(
        fileResource("renders/chart.png", { sha256: stored.sha256 }),
      );
    }
    const latest = fileResource("renders/chart.png");
    const started = performance.now();
    const ack = await session.sendCommand({
      type: "prompt",
      turnId: newTimeOrderedId(),
      content: [
        textBlock("look"),
        ...attachments,
        ...Array(versions).fill(latest),
      ],
    });
    expect(performance.now() - started).toBeLessThan(500);
    expect(ack.sequence).toBeGreaterThan(versions);
  } finally {
    session.dispose();
    await server.stop(true);
  }
});

test("a scene's entry can be a session file of at most 32 MiB", async () => {
  const runTurn: RunTurn = async (ctx) => {
    await ctx.publishFile("scene-files/index.html", bytes("<p>page</p>"));
    ctx.setScene({
      sceneId: ctx.newSceneId(),
      entry: "index.html",
      files: { "index.html": { file: "files:scene-files/index.html" } },
    });
    await ctx.publishFile(
      "scene-files/big.html",
      new Uint8Array(SCENE_ENTRY_FILE_MAX_BYTES + 1).fill(120),
    );
    expect(() =>
      ctx.setScene({
        sceneId: ctx.newSceneId(),
        entry: "index.html",
        files: { "index.html": { file: "files:scene-files/big.html" } },
      }),
    ).toThrow("larger than 33554432 bytes");
    return undefined;
  };
  await withFilesAgent(async ({ session }) => {
    await session.promptAndWait("show the page");
    const scenes = session.log.filter(
      (event) => event.payload.type === "setScene",
    );
    expect(scenes.map((event) => event.payload)).toMatchObject([
      { files: { "index.html": { file: "files:scene-files/index.html" } } },
    ]);
  }, runTurn);
});

test("an agent publishes a file, reads it back, and shows it in a scene", async () => {
  const runTurn: RunTurn = async (ctx) => {
    const event = await ctx.publishFile("renders/clip.mp4", bytes("video"));
    const read = await ctx.readFile("renders/clip.mp4");
    // fileInfo gives the facts without the bytes.
    expect(ctx.fileInfo("renders/clip.mp4")).toEqual(read?.file);
    expect(
      ctx.fileInfo("renders/clip.mp4", read?.file.sha256 ?? ""),
    ).toMatchObject({ size: 5, mimeType: "video/mp4" });
    expect(ctx.fileInfo("renders/clip.mp4", "c".repeat(64))).toBeUndefined();
    expect(ctx.fileInfo("renders/none.mp4")).toBeUndefined();
    expect(ctx.fileInfo("a/../b")).toBeUndefined();
    const message = ctx.message();
    message.end([
      textBlock(`![](${formatFileReference("renders/clip.mp4")})`),
      fileResource("renders/clip.mp4"),
      textBlock(new TextDecoder().decode(read?.bytes)),
    ]);
    expect(event.payload).toMatchObject({
      type: "fileAdded",
      mimeType: "video/mp4",
      size: 5,
    });
    ctx.setScene({
      sceneId: ctx.newSceneId(),
      entry: "index.html",
      files: {
        "index.html": { text: "<video src=clip.mp4></video>" },
        "clip.mp4": { file: "files:renders/clip.mp4" },
      },
      fileAccess: ["renders/"],
    });
    await expect(
      ctx.publishFile("uploads/x.txt", bytes("x")),
    ).rejects.toMatchObject({ code: "invalid-command" });
    expect(() =>
      ctx.setScene({
        sceneId: ctx.newSceneId(),
        entry: "index.html",
        files: {
          "index.html": { text: "" },
          "a.png": { file: "files:renders/none.png" },
        },
      }),
    ).toThrow("does not resolve");
    return undefined;
  };
  await withFilesAgent(async ({ session }) => {
    const outcome = await session.promptAndWait("make a clip");
    expect(outcome.text).toContain("files:renders/clip.mp4");
    expect(outcome.text).toContain("video");
    const scene = session.log.find(
      (event) => event.payload.type === "setScene",
    );
    expect(scene?.payload).toMatchObject({ fileAccess: ["renders/"] });
    const read = await session.readFile("renders/clip.mp4");
    expect(read.headers.get("content-type")).toBe("video/mp4");
  }, runTurn);
});

test("announceFile adds a stored version outside a turn, and checks it", async () => {
  const store = new MemoryFileStore();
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
  try {
    expect(agent.sessionIds()).toEqual([session.id]);
    const stored = await store.put(session.id, bytes("chart"));
    const file = {
      path: "renders/chart.png",
      ...stored,
      mimeType: "image/png",
    };
    const event = await agent.announceFile(session.id, file);
    expect(event.payload).toEqual({ type: "fileAdded", ...file });
    expect(event.sender).toEqual({ kind: "agent" });
    expect(agent.listFiles(session.id)).toMatchObject([file]);
    await expect(
      agent.announceFile(session.id, { ...file, sha256: "b".repeat(64) }),
    ).rejects.toMatchObject({ code: "file-missing" });
    await expect(
      agent.announceFile(session.id, { ...file, path: "uploads/chart.png" }),
    ).rejects.toMatchObject({ code: "invalid-command" });
    // A compare-and-set announcement: refused while another version is
    // current, made when the caller saw the current one.
    const next = await store.put(session.id, bytes("chart 2"));
    const second = { ...file, ...next };
    expect(
      await agent.announceFile(session.id, second, { ifCurrent: null }),
    ).toBeUndefined();
    expect(
      await agent.announceFile(session.id, second, {
        ifCurrent: "b".repeat(64),
      }),
    ).toBeUndefined();
    expect(agent.listFiles(session.id)).toMatchObject([file]);
    const made = await agent.announceFile(session.id, second, {
      ifCurrent: file.sha256,
    });
    expect(made?.payload).toEqual({ type: "fileAdded", ...second });
    expect(agent.listFiles(session.id)).toMatchObject([second]);
  } finally {
    session.dispose();
    await server.stop(true);
  }
});

test("a cut seed resolves every version the checkpoint recorded, and the transcript keeps the file", async () => {
  const transcripts: TranscriptMessage[][] = [];
  const runTurn: RunTurn = async (ctx) => {
    const text = contentText(ctx.prompt);
    if (text === "first") {
      await ctx.publishFile("renders/r.txt", bytes("v1"));
      await ctx.publishFile("renders/r.txt", bytes("v2"));
      return undefined;
    }
    if (text === "again") {
      transcripts.push(transcriptFromEvents(ctx.history, ctx.fileBase));
      return undefined;
    }
    if (text !== "compact") return undefined;
    const boundary = ctx.history.findLast(
      (event) => event.payload.type === "turnEnd",
    )?.sequence;
    if (boundary === undefined) throw new Error("missing boundary");
    const capture = ctx.captureCheckpoint(boundary);
    expect(capture.engineState.files?.map((file) => file.path)).toEqual([
      "renders/r.txt",
      "renders/r.txt",
      "uploads/d.txt",
    ]);
    ctx.appendCheckpoint(capture, {
      checkpointId: newTimeOrderedId(),
      summary: "A file was uploaded.",
      data: encodeCheckpointData(capture),
    });
    return undefined;
  };
  await withFilesAgent(async ({ agent, client, session }) => {
    await session.connect();
    const { file } = await session.uploadFile(bytes("doc"), { name: "d.txt" });
    await session.promptAndWait("first");
    await session.promptAndWait("compact");
    const log = [...session.log];
    const newest = log.findLast((event) => event.payload.type === "checkpoint");
    const through =
      newest?.payload.type === "checkpoint"
        ? newest.payload.throughSequence
        : 0;
    session.dispose();
    agent.dropSessionState(session.id);
    const resumed = await client.resumeSession(
      session.id,
      log.filter((event) => (event.sequence ?? 0) > through),
      { coveredPrefix: "omitted" },
    );
    expect(
      (await resumed.listFiles()).files.map((entry) => entry.path),
    ).toEqual(["renders/r.txt", file.path]);
    expect(await (await resumed.readFile(file.path)).text()).toBe("doc");
    await resumed.connect();
    const v1 = sha256Hex("v1");
    const outcome = await resumed.promptAndWait([
      textBlock("again"),
      fileResource(file.path),
      fileResource("renders/r.txt", { sha256: v1 }),
    ]);
    expect(outcome.turnEnd.stopReason).toBe("endTurn");
    expect(transcripts.at(-1)?.at(-1)).toEqual({
      role: "user",
      blocks: [
        { type: "text", text: "again" },
        {
          type: "file",
          path: file.path,
          sha256: file.sha256,
          mimeType: file.mimeType,
        },
        {
          type: "file",
          path: "renders/r.txt",
          sha256: v1,
          mimeType: "text/plain",
        },
      ],
    });
    resumed.dispose();
  }, runTurn);
});

test("the agent removes its own files, and not the user's", async () => {
  const runTurn: RunTurn = async (ctx) => {
    await ctx.publishFile("renders/draft.txt", bytes("draft"));
    const removed = await ctx.removeFile("renders/draft.txt");
    expect(removed.payload).toEqual({
      type: "fileRemoved",
      path: "renders/draft.txt",
    });
    expect(removed.sender).toEqual({ kind: "agent" });
    await expect(ctx.removeFile("renders/draft.txt")).rejects.toMatchObject({
      code: "file-missing",
    });
    return undefined;
  };
  await withFilesAgent(async ({ agent, session }) => {
    await session.connect();
    const { file } = await session.uploadFile(bytes("mine"), { name: "u.txt" });
    await expect(agent.removeFile(session.id, file.path)).rejects.toMatchObject(
      { code: "invalid-command" },
    );
    await session.promptAndWait("go");
    await expect(session.readFile("renders/draft.txt")).rejects.toMatchObject({
      code: "file-removed",
    });
    expect((await session.listFiles()).files.map((f) => f.path)).toEqual([
      file.path,
    ]);
  }, runTurn);
});

test("the list has a default page of 100 and a largest page of 1000", async () => {
  await withFilesAgent(async ({ agent, session }) => {
    for (let index = 0; index < 101; index += 1)
      await agent.publishFile(
        session.id,
        `renders/${String(index).padStart(3, "0")}.txt`,
        bytes("x"),
      );
    const first = await session.listFiles();
    expect(first.files).toHaveLength(100);
    expect(first.files[0]?.sender).toEqual({ kind: "agent" });
    const rest = await session.listFiles({ cursor: first.nextCursor });
    expect(rest.files.map((file) => file.path)).toEqual(["renders/100.txt"]);
    expect(rest.nextCursor).toBeUndefined();
    const all = await session.listFiles({ limit: 5000 });
    expect(all.files).toHaveLength(101);
  });
});

test("the client refuses an empty or inverted range before it sends", async () => {
  await withFilesAgent(async ({ session }) => {
    const { file } = await session.uploadFile(bytes("hello"), {
      name: "h.txt",
    });
    for (const range of [
      { start: 3, end: 3 },
      { start: 3, end: 1 },
      { start: -1, end: 2 },
    ])
      await expect(session.readFile(file.path, { range })).rejects.toThrow(
        RangeError,
      );
    const part = await session.readFile(file.path, {
      range: { start: 1, end: 3 },
    });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe("el");
  });
});

/** A memory store whose record reads and deletes are slow, so two commands
 * can both find a record before either one deletes it. */
class SlowRecordStore extends MemoryFileStore {
  /** Reads the record after a short wait. */
  override async upload(sessionId: string, path: string) {
    const record = await super.upload(sessionId, path);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return record;
  }

  /** Deletes the record after a longer wait. */
  override async deleteUpload(sessionId: string, path: string) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await super.deleteUpload(sessionId, path);
  }
}

test("two addFile commands for one upload at the same time: one is accepted", async () => {
  const agent = createAgentServer({
    name: "files",
    runTurn: async () => undefined,
    files: { store: new SlowRecordStore() },
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const client = new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  });
  const session = await client.createSession();
  try {
    const upload = await session.storeFile(bytes("once"), { name: "o.txt" });
    const results = await Promise.allSettled([
      session.addFile({ path: upload.path, sha256: upload.sha256 }),
      session.addFile({ path: upload.path, sha256: upload.sha256 }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const refused = results.find((result) => result.status === "rejected");
    expect(refused?.status === "rejected" && refused.reason).toMatchObject({
      code: "upload-not-found",
    });
  } finally {
    session.dispose();
    await server.stop(true);
  }
});

/** A memory store that holds every numbered upload name as taken, and
 * counts the paths that the server tries. With `refuseAll`, it refuses
 * every path. */
class CrowdedStore extends MemoryFileStore {
  readonly tried: string[] = [];

  /** Makes a store; `refuseAll` refuses the unique names too. */
  constructor(readonly refuseAll = false) {
    super();
  }

  /** Refuses `uploads/c.txt` and `uploads/c-<n>.txt`. */
  override async reserveUpload(
    sessionId: string,
    upload: Parameters<MemoryFileStore["reserveUpload"]>[1],
  ) {
    this.tried.push(upload.path);
    if (this.refuseAll || /^uploads\/c(?:-\d+)?\.txt$/.test(upload.path))
      return false;
    return await super.reserveUpload(sessionId, upload);
  }
}

test("an upload tries a few numbered names, then a unique one", async () => {
  for (const refuseAll of [false, true]) {
    const store = new CrowdedStore(refuseAll);
    const agent = createAgentServer({
      name: "files",
      runTurn: async () => undefined,
      files: { store },
    });
    await agent.fetch(
      new Request("http://agent/portal.v1/sessions/s", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events: [] }),
      }),
    );
    const upload = agent.fetch(
      new Request("http://agent/portal.v1/sessions/s/files?name=c.txt", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "crowded",
      }),
    );
    if (refuseAll) {
      // A store that refuses every path is a store failure, not a client
      // error, and the list of tries is short.
      await expect(upload).rejects.toThrow("refused every upload path");
      expect(store.tried.length).toBe(68);
      continue;
    }
    const answer = await upload;
    expect(answer.status).toBe(201);
    const body = parseUploadedFile(parseJsonText(await answer.text()) ?? null);
    expect(body?.path).toMatch(/^uploads\/c-[0-9a-f-]{36}\.txt$/);
    expect(store.tried.length).toBe(65);
  }
});
