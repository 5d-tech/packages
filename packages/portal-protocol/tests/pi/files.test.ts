// Covers how session files reach Pi (src/files.ts, src/file-tools.ts): notes
// for attachments, references in prompt text, image input for a vision model
// (live and in a session rebuilt from the log), local paths, and the
// publish_file tool, also after a cut seed (src/history.ts).
import { afterEach, expect, test } from "bun:test";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
  AgentClient,
  type AgentEvent,
  fileResource,
  MemoryFileStore,
  textBlock,
} from "@portal-protocol/core/v1";
import { isOpenedInside } from "../../src/pi/file-tools.ts";
import { sessionFromHistory } from "../../src/pi/history.ts";
import {
  attachmentNotes,
  createPiAgentServer,
  filesRootPath,
  imageNotShownNote,
  MAX_IMAGE_INPUT_BYTES,
  openFileInside,
  promptFiles,
  textFileReferences,
  transcriptFileNote,
} from "../../src/pi/index.ts";
import { fakeBroker, stopFakes } from "./fake-broker.ts";
import { nth, startServer, userImages, userTexts } from "./helpers.ts";

afterEach(stopFakes);

/** A 1×1 PNG: Pi checks and may resize what it sends. */
const png = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const pngData = expect.stringMatching(/^data:image\/png;base64,/);
const bytes = (text: string) => new TextEncoder().encode(text);

/** A text-only model, for sessions that never reach a broker. */
const textModel: Model<"openai-completions"> = {
  id: "test-model",
  name: "test-model",
  api: "openai-completions",
  provider: "test",
  baseUrl: "http://127.0.0.1:1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 64_000,
  maxTokens: 2_000,
};

test("a files: attachment becomes a note; other blocks do not", () => {
  const content = [
    textBlock("look"),
    fileResource("uploads/Q3 Report.pdf", { mimeType: "application/pdf" }),
    { type: "resource" as const, uri: "https://example.com/a.png" },
  ];
  expect(attachmentNotes(content)).toEqual([
    "[Attached file: files:uploads/Q3%20Report.pdf (application/pdf)]",
  ]);
});

test("a transcript file block names its exact version", () => {
  expect(transcriptFileNote("renders/a.png", "a".repeat(64), "image/png")).toBe(
    `[Attached file: files:renders/a.png?sha256=${"a".repeat(64)} (image/png)]`,
  );
});

test("after a cut seed, a prompt keeps a file that the checkpoint recorded", () => {
  const sha256 = "d".repeat(64);
  const history: AgentEvent[] = [
    {
      sessionId: "s",
      sequence: 9,
      commandId: "c-9",
      sender: { kind: "user" },
      payload: {
        type: "echoCommand",
        command: {
          type: "prompt",
          turnId: "t-9",
          content: [textBlock("again"), fileResource("uploads/d.txt")],
        },
      },
    },
  ];
  const fileBase = [
    {
      path: "uploads/d.txt",
      sha256,
      size: 3,
      mimeType: "text/plain",
      sequence: 2,
    },
  ];
  const text = (base: typeof fileBase) =>
    JSON.stringify(
      sessionFromHistory("s", "/tmp", history, "t-10", textModel, {
        fileBase: base,
      }).buildSessionContext().messages,
    );
  const note = transcriptFileNote("uploads/d.txt", sha256, "text/plain");
  expect(text(fileBase)).toContain(JSON.stringify(note).slice(1, -1));
  expect(text([])).not.toContain("Attached file");
});

test("references in text are found without the punctuation after them", () => {
  expect(
    textFileReferences(
      "Summarize files:uploads/q3.pdf. Then ![](files:renders/a%20b.png), and files:x?sha256=" +
        "c".repeat(64),
    ),
  ).toEqual([
    { path: "uploads/q3.pdf" },
    { path: "renders/a b.png" },
    { path: "x", sha256: "c".repeat(64) },
  ]);
  expect(textFileReferences("file:///etc/passwd files://host/x")).toEqual([]);
  // Inside a longer word, files: is not a reference.
  expect(textFileReferences("myfiles:x and xfiles:uploads/a.png")).toEqual([]);
  expect(
    promptFiles([
      textBlock("see files:uploads/a.png"),
      fileResource("uploads/a.png", { mimeType: "image/png" }),
    ]),
  ).toEqual([{ path: "uploads/a.png", mimeType: "image/png", attached: true }]);
});

test("a path for publish_file stays inside the folder", () => {
  expect(filesRootPath("/data/files", "renders/a.png")).toBe("renders/a.png");
  expect(filesRootPath("/data/files", "/data/files/renders/a.png")).toBe(
    "renders/a.png",
  );
  expect(filesRootPath("/data/files", "../state/x")).toBeUndefined();
  expect(filesRootPath("/data/files", "/etc/passwd")).toBeUndefined();
});

test("a vision model gets an attached image, live and after a rebuild", async () => {
  const broker = fakeBroker((_, index) => ({ text: `Reply ${index + 1}` }));
  const store = new MemoryFileStore();
  const first = await startServer(broker.url, {
    vision: true,
    files: { store },
  });
  const session = await new AgentClient({ baseUrl: first }).createSession();
  await session.connect(); // The log the rebuild gets holds the upload.
  const { file } = await session.uploadFile(png, {
    name: "photo.png",
    mimeType: "image/png",
  });
  await session.promptAndWait([
    textBlock("What is this?"),
    fileResource(file.path, { mimeType: "image/png" }),
  ]);
  const live = nth(broker.requests, 0);
  expect(userImages(live)).toEqual([[pngData]]);
  expect(userTexts(live)[0]).toContain(
    "[Attached file: files:uploads/photo.png (image/png)]",
  );

  // A second process with the same store rebuilds the image from the log.
  const second = await startServer(broker.url, {
    vision: true,
    files: { store },
  });
  const resumed = await new AgentClient({ baseUrl: second }).resumeSession(
    session.id,
    session.log,
  );
  await resumed.promptAndWait("And now?");
  expect(userImages(nth(broker.requests, 1))).toEqual([[pngData], []]);
});

test("a model without image input gets the note only", async () => {
  const broker = fakeBroker(() => ({ text: "ok" }));
  const baseUrl = await startServer(broker.url, {
    files: { store: new MemoryFileStore() },
  });
  const session = await new AgentClient({ baseUrl }).createSession();
  const { file } = await session.uploadFile(png, { name: "photo.png" });
  await session.promptAndWait(`Look at files:${file.path}`);
  expect(userImages(nth(broker.requests, 0))).toEqual([[]]);
});

test("notes give local paths, and publish_file announces a written file", async () => {
  const root = mkdtempSync(join(tmpdir(), "portal-pi-files-"));
  writeFileSync(join(root, "chart.png"), png);
  const broker = fakeBroker((_, index) =>
    index === 0
      ? { toolCall: { name: "publish_file", arguments: { path: "chart.png" } } }
      : { text: "Here: ![](files:chart.png)" },
  );
  const lookups: (string | undefined)[][] = [];
  const baseUrl = await startServer(broker.url, {
    files: { store: new MemoryFileStore() },
    filesRoot: root,
    localFile: async (path, sha256) => {
      lookups.push([path, sha256]);
      return join(root, path);
    },
  });
  const session = await new AgentClient({ baseUrl }).createSession();
  await session.connect();
  const { file } = await session.uploadFile(bytes("q3"), { name: "q3.txt" });
  await session.promptAndWait(
    `Read files:${file.path}, then draw it, like files:chart.png.`,
  );
  const text = userTexts(nth(broker.requests, 0))[0];
  expect(text).toContain(
    `[File files:${file.path} is at ${join(root, file.path)}]`,
  );
  // files:chart.png names no file yet: no note, and no wait for it. The
  // lookup is for the version that the log names.
  expect(text).not.toContain(`is at ${join(root, "chart.png")}`);
  expect(lookups).toEqual([[file.path, file.sha256]]);
  const added = session.log.flatMap((event) =>
    event.payload.type === "fileAdded" ? [event.payload] : [],
  );
  expect(added).toMatchObject([
    { path: file.path },
    { path: "chart.png", size: png.length, mimeType: "image/png" },
  ]);
});

test("a vision model gets an image named in text, live and after a rebuild", async () => {
  const broker = fakeBroker((_, index) => ({ text: `Reply ${index + 1}` }));
  const store = new MemoryFileStore();
  const first = await startServer(broker.url, {
    vision: true,
    files: { store },
  });
  const session = await new AgentClient({ baseUrl: first }).createSession();
  await session.connect();
  const { file } = await session.uploadFile(png, {
    name: "photo.png",
    mimeType: "image/png",
  });
  await session.promptAndWait(`What is in files:${file.path}?`);
  expect(userImages(nth(broker.requests, 0))).toEqual([[pngData]]);

  const second = await startServer(broker.url, {
    vision: true,
    files: { store },
  });
  const resumed = await new AgentClient({ baseUrl: second }).resumeSession(
    session.id,
    session.log,
  );
  await resumed.promptAndWait("And now?");
  expect(userImages(nth(broker.requests, 1))).toEqual([[pngData], []]);
});

test("a steer with an image reaches the model", async () => {
  let release = () => {};
  const steered = new Promise<void>((resolve) => {
    release = resolve;
  });
  const broker = fakeBroker(async (_, index) => {
    if (index > 0) return { text: "done" };
    await steered;
    return { toolCall: { name: "read", arguments: { path: "missing.txt" } } };
  });
  const baseUrl = await startServer(broker.url, {
    vision: true,
    files: { store: new MemoryFileStore() },
  });
  const session = await new AgentClient({ baseUrl }).createSession();
  const { file } = await session.uploadFile(png, {
    name: "late.png",
    mimeType: "image/png",
  });
  const turnId = crypto.randomUUID();
  const turn = (async () => {
    for await (const _ of session.prompt("Start", { turnId })) {
    }
  })();
  while (broker.requests.length === 0) await Bun.sleep(5);
  await session.steer(turnId, [
    textBlock("Also look at this."),
    fileResource(file.path, { mimeType: "image/png" }),
  ]);
  release();
  await turn;
  const last = nth(broker.requests, -1);
  expect(userTexts(last).join("\n")).toContain("Also look at this.");
  expect(userImages(last).flat()).toEqual([pngData]);
});

/** A memory store whose reads of `missing` find nothing, and that counts the
 * reads of each digest. */
class FlakyStore extends MemoryFileStore {
  readonly reads = new Map<string, number>();
  missing = "";

  /** Counts the read, and finds nothing for `missing`. */
  override async read(
    sessionId: string,
    sha256: string,
    range?: { start: number; end: number },
  ) {
    this.reads.set(sha256, (this.reads.get(sha256) ?? 0) + 1);
    if (sha256 === this.missing) return undefined;
    return super.read(sessionId, sha256, range);
  }
}

test("an image the model does not get is named in a note", async () => {
  const broker = fakeBroker(() => ({ text: "ok" }));
  const store = new FlakyStore();
  const baseUrl = await startServer(broker.url, {
    vision: true,
    files: { store },
  });
  const session = await new AgentClient({ baseUrl }).createSession();
  const gone = await session.uploadFile(png, {
    name: "gone.png",
    mimeType: "image/png",
  });
  store.missing = gone.file.sha256;
  const huge = new Uint8Array(MAX_IMAGE_INPUT_BYTES + 1);
  const big = await session.uploadFile(huge, {
    name: "big.png",
    mimeType: "image/png",
  });
  store.reads.clear();
  await session.promptAndWait([
    textBlock("Look."),
    fileResource(gone.file.path, { mimeType: "image/png" }),
    fileResource(big.file.path, { mimeType: "image/png" }),
  ]);
  const text = userTexts(nth(broker.requests, 0))[0];
  expect(text).toContain(
    imageNotShownNote(`files:${gone.file.path}`, "missing"),
  );
  expect(text).toContain(
    imageNotShownNote(`files:${big.file.path}`, "too-large"),
  );
  expect(userImages(nth(broker.requests, 0))).toEqual([[]]);
  // The size is checked before a read: the large image is never read.
  expect(store.reads.get(big.file.sha256) ?? 0).toBe(0);
});

test("publish_file does not follow a link out of the folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "portal-pi-files-"));
  const outside = mkdtempSync(join(tmpdir(), "portal-pi-outside-"));
  writeFileSync(join(outside, "secret.txt"), "secret");
  writeFileSync(join(root, "real.txt"), "real");
  symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
  symlinkSync(outside, join(root, "dir"));
  expect(await openFileInside(root, join(root, "link.txt"))).toBeUndefined();
  expect(
    await openFileInside(root, join(root, "dir", "secret.txt")),
  ).toBeUndefined();
  expect(await openFileInside(root, join(root, "nothing.txt"))).toBeUndefined();
  const handle = await openFileInside(root, join(root, "real.txt"));
  try {
    expect(handle).toBeDefined();
    expect(await handle?.readFile("utf8")).toBe("real");
  } finally {
    await handle?.close();
  }
});

test("publish_file refuses a file with a hard link, which can be outside the folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "portal-pi-files-"));
  const outside = mkdtempSync(join(tmpdir(), "portal-pi-outside-"));
  writeFileSync(join(outside, "secret.txt"), "secret");
  linkSync(join(outside, "secret.txt"), join(root, "hard.txt"));
  await expect(openFileInside(root, join(root, "hard.txt"))).rejects.toThrow(
    /has 2 hard links/,
  );
});

test("a file that a link replaces after the open is not published", async () => {
  const root = mkdtempSync(join(tmpdir(), "portal-pi-files-"));
  const outside = mkdtempSync(join(tmpdir(), "portal-pi-outside-"));
  writeFileSync(join(outside, "secret.txt"), "secret");
  // The path names the outside file through a folder link when it is
  // opened, then a file inside the folder when its real path is checked.
  symlinkSync(outside, join(root, "dir"));
  const opened = await open(join(root, "dir", "secret.txt"), "r");
  try {
    rmSync(join(root, "dir"));
    mkdirSync(join(root, "dir"));
    writeFileSync(join(root, "dir", "secret.txt"), "decoy");
    expect(
      await isOpenedInside(opened, root, join(root, "dir", "secret.txt")),
    ).toBe(false);
  } finally {
    await opened.close();
  }
});

test("a folder swapped back and forth during the check does not pass an outside file", async () => {
  const root = mkdtempSync(join(tmpdir(), "portal-pi-files-"));
  const outside = mkdtempSync(join(tmpdir(), "portal-pi-outside-"));
  writeFileSync(join(outside, "secret.txt"), "secret");
  const file = join(root, "dir", "secret.txt");
  // The open goes through a folder link to the outside file.
  symlinkSync(outside, join(root, "dir"));
  const opened = await open(file, "r");
  // Then another process swaps `dir` between that link and a real folder
  // with a decoy, all the time. A check that looks the name up twice can
  // see an inside path first and then the outside file.
  mkdirSync(join(root, "real"));
  writeFileSync(join(root, "real", "secret.txt"), "decoy");
  const swapper = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { renameSync } = require("node:fs");
      const [dir, link, real] = process.argv.slice(1);
      for (;;) {
        renameSync(dir, link); renameSync(real, dir);
        renameSync(dir, real); renameSync(link, dir);
        process.stdout.write("swapped\\n");
      }`,
      join(root, "dir"),
      join(root, "link"),
      join(root, "real"),
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const reader = swapper.stdout.getReader();
  let passed = 0;
  try {
    // Wait for one full swap cycle. If the child exits first, there is no
    // race, so the test must fail instead of passing with passed at 0.
    const first = await Promise.race([
      reader.read(),
      swapper.exited.then(() => "exited" as const),
    ]);
    if (first === "exited" || first.done)
      throw new Error("the swapper exited before its first swap");
    const end = performance.now() + 1_500;
    while (performance.now() < end)
      if (await isOpenedInside(opened, root, file).catch(() => false)) passed++;
  } finally {
    swapper.kill();
    await reader.cancel().catch(() => {});
    await swapper.exited;
    await opened.close();
  }
  expect(passed).toBe(0);
});

test("the server announces a file whose bytes reached the store another way", async () => {
  const store = new MemoryFileStore();
  const agent = createPiAgentServer({
    name: "files",
    cwd: tmpdir(),
    model: textModel,
    files: { store },
    createSession: () => Promise.reject(new Error("no turns here")),
  });
  const server = Bun.serve({ port: 0, fetch: agent.fetch });
  const session = await new AgentClient({
    baseUrl: `http://127.0.0.1:${server.port}`,
  }).createSession();
  try {
    expect(agent.sessionIds()).toEqual([session.id]);
    const stored = await store.put(session.id, bytes("chart"));
    const file = { path: "out/c.txt", ...stored, mimeType: "text/plain" };
    expect(
      await agent.announceFile(session.id, file, { ifCurrent: null }),
    ).toMatchObject({ payload: { type: "fileAdded", path: "out/c.txt" } });
    expect(agent.listFiles(session.id)).toMatchObject([file]);
  } finally {
    session.dispose();
    await server.stop(true);
  }
});
