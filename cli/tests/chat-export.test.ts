// Tests for reading a chat export (`aex run --from-export`): the rules on
// top of the tar library (entry kinds, paths, duplicates), the manifest and
// log checks, and the write into the guest. Well-formed exports are packed
// with `Bun.Archive`, the writer the host itself uses, or with the system
// `tar`; hostile ones with tar-stream's pack.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import { hashBytes } from "@axe-protocol/core";
import { type AgentEvent, parseAgentEvent } from "@portal-protocol/core/v1";
import { type Header, pack } from "tar-stream";
import {
  exportMaxBytes,
  MAX_TAR_BYTES,
  readChatExport,
  writeExportIntoGuest,
} from "../src/cli/chatExport";

const SESSION = "0199f1d2-7a10-7c3e-8a51-2f3b1c9d0e11";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "aex-export-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** One durable event of the test session, checked against the wire parser. */
function event(
  sequence: number,
  payload: AgentEvent["payload"],
  envelope: Partial<AgentEvent> = {},
): AgentEvent {
  const value: AgentEvent = {
    sessionId: SESSION,
    sequence,
    payload,
    ...envelope,
  };
  expect(parseAgentEvent(JSON.parse(JSON.stringify(value)))).toBeDefined();
  return value;
}

/** A finished turn: prompt echo, start, reasoning, reply, end. */
function turn(first: number, turnId: string, text: string): AgentEvent[] {
  return [
    event(
      first,
      {
        type: "echoCommand",
        command: {
          type: "prompt",
          turnId,
          content: [{ type: "text", text: `ask ${text}` }],
        },
      },
      { commandId: `cmd-${turnId}`, sender: { kind: "user" } },
    ),
    event(first + 1, { type: "turnStart", turnId }),
    event(first + 2, {
      type: "thinkingEnd",
      turnId,
      messageId: `m-${turnId}`,
      text: "hmm",
    }),
    event(first + 3, {
      type: "messageEnd",
      turnId,
      messageId: `m-${turnId}`,
      content: [{ type: "text", text }],
    }),
    event(first + 4, { type: "turnEnd", turnId, stopReason: "endTurn" }),
  ];
}

/** The `events.jsonl` text for a log. */
function jsonl(events: readonly AgentEvent[]): string {
  return events.map((e) => `${JSON.stringify(e)}\n`).join("");
}

/** A manifest entry for some state bytes. */
function entry(path: string, bytes: string, mode: "file" | "exec" = "file") {
  return {
    path,
    size: Buffer.byteLength(bytes),
    sha256: hashBytes(bytes),
    mode,
  };
}

/** Writes an archive to the test folder and returns its path. */
async function save(bytes: Uint8Array, name = "chat.tar.gz"): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, bytes);
  return file;
}

/** Packs a well-formed export with Bun.Archive, as the host does. */
async function bunExport(files: Record<string, string>): Promise<string> {
  return save(await new Bun.Archive(files, { compress: "gzip" }).bytes());
}

/** The base files of a small valid export. */
function baseFiles() {
  return {
    "events.jsonl": jsonl(turn(1, "t1", "first answer")),
    "state-manifest.json": JSON.stringify([
      entry("notes.md", "my notes\n"),
      entry("bin/run.sh", "#!/bin/sh\necho hi\n", "exec"),
    ]),
    "state/notes.md": "my notes\n",
    "state/bin/run.sh": "#!/bin/sh\necho hi\n",
    "files/report.txt": "the report\n",
    "files/uploads/photo.png": "png bytes",
  };
}

/** One tar-stream entry: its header and, for a file, its bytes. */
type RawEntry = Partial<Header> & Pick<Header, "name"> & { data?: string };

/** Packs entries with tar-stream: archives a host never writes. */
async function rawTar(entries: readonly RawEntry[]): Promise<Buffer> {
  const tar = pack();
  for (const { data = "", ...header } of entries) tar.entry(header, data);
  tar.finalize();
  return buffer(tar);
}

/** The valid export as tar-stream entries, to break one piece at a time. */
function rawBase(): RawEntry[] {
  return Object.entries(baseFiles()).map(([name, data]) => ({ name, data }));
}

/** Expects reading `entries` (gzipped) to fail with a message matching `pattern`. */
async function refuses(entries: RawEntry[], pattern: RegExp): Promise<void> {
  const file = await save(gzipSync(await rawTar(entries)));
  await expect(readChatExport(file)).rejects.toThrow(pattern);
}

test("reads a host-written export: files, exec modes, a long pax path, and the whole log", async () => {
  const longPath = `${"d".repeat(200)}/${"f".repeat(150)}.txt`;
  const exported = await readChatExport(
    await bunExport({
      ...baseFiles(),
      "state-manifest.json": JSON.stringify([
        entry("notes.md", "my notes\n"),
        entry("bin/run.sh", "#!/bin/sh\necho hi\n", "exec"),
        entry(longPath, "deep\n"),
      ]),
      [`state/${longPath}`]: "deep\n",
    }),
  );

  expect(exported.sessionId).toBe(SESSION);
  expect(exported.state.map((f) => [f.path, f.exec]).sort()).toEqual(
    [
      ["bin/run.sh", true],
      ["notes.md", false],
      [longPath, false],
    ].sort(),
  );
  expect(exported.files.map((f) => f.path).sort()).toEqual([
    "report.txt",
    "uploads/photo.png",
  ]);
  const notes = exported.state.find((f) => f.path === "notes.md");
  expect(new TextDecoder().decode(notes?.data)).toBe("my notes\n");
  // The whole log is the seed, reasoning traces included.
  expect(exported.events).toEqual(turn(1, "t1", "first answer"));
});

test("reads a non-ASCII name that the system tar writes in pax format", async () => {
  const source = join(dir, "export");
  for (const [name, data] of Object.entries({
    ...baseFiles(),
    "files/café.txt": "crème\n",
  })) {
    await mkdir(dirname(join(source, name)), { recursive: true });
    await writeFile(join(source, name), data);
  }
  const file = join(dir, "pax.tar.gz");
  const tar = spawnSync(
    "tar",
    [
      "--format=pax",
      "-czf",
      file,
      "-C",
      source,
      "events.jsonl",
      "state-manifest.json",
      "state",
      "files",
    ],
    // macOS tar would add `._` AppleDouble entries, which an export refuses.
    { encoding: "utf8", env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  expect(tar.stderr).toBe("");

  const exported = await readChatExport(file);
  const cafe = exported.files.find((f) => f.path === "café.txt");
  expect(new TextDecoder().decode(cafe?.data)).toBe("crème\n");
});

test("refuses an export with no events, before anything boots", async () => {
  await expect(
    readChatExport(
      await bunExport({ "events.jsonl": "", "state-manifest.json": "[]" }),
    ),
  ).rejects.toThrow(/holds no events/);
});

test("a session file that clashes with another is skipped and counted", async () => {
  const exported = await readChatExport(
    await bunExport({
      ...baseFiles(),
      "files/a": "a file\n",
      "files/a/b": "under a\n",
    }),
  );
  expect(exported.files.map((f) => f.path).sort()).toEqual([
    "a",
    "report.txt",
    "uploads/photo.png",
  ]);
  expect(exported.skippedFiles).toBe(1);
});

test("an older host's artifacts/ are session files, and files/ wins a tie", async () => {
  const exported = await readChatExport(
    await bunExport({
      ...baseFiles(),
      "artifacts/report.txt": "the old report\n",
      "artifacts/chart.png": "chart bytes",
    }),
  );
  const text = (path: string) =>
    new TextDecoder().decode(exported.files.find((f) => f.path === path)?.data);
  expect(exported.files.map((f) => f.path).sort()).toEqual([
    "chart.png",
    "report.txt",
    "uploads/photo.png",
  ]);
  expect(text("report.txt")).toBe("the report\n");
  expect(text("chart.png")).toBe("chart bytes");
});

test("refuses links, devices, and every other non-file entry", async () => {
  for (const header of [
    { type: "symlink", linkname: "/etc/passwd" },
    { type: "link", linkname: "state/notes.md" },
    { type: "character-device" },
    { type: "block-device" },
    { type: "fifo" },
  ] as const) {
    await refuses(
      [...rawBase(), { name: "state/evil", ...header }],
      /not a regular file or a folder/,
    );
  }
});

test("refuses an entry whose typeflag tar-stream does not know", async () => {
  const tar = await rawTar([...rawBase(), { name: "state/sparse", data: "x" }]);
  // Patch that entry's header to typeflag "S" (GNU sparse), with a checksum
  // that matches again.
  const at = tar.indexOf("state/sparse");
  tar.write("S", at + 156, "latin1");
  tar.fill(" ", at + 148, at + 156);
  const sum = tar.subarray(at, at + 512).reduce((total, b) => total + b, 0);
  tar.write(`${sum.toString(8).padStart(6, "0")}\0 `, at + 148, "latin1");
  await expect(readChatExport(await save(gzipSync(tar)))).rejects.toThrow(
    /not a regular file or a folder \(tar type "null"\)/,
  );
});

test("refuses every path that could leave its folder", async () => {
  for (const name of [
    "/etc/passwd",
    "state/../escape",
    "state/./x",
    "state//x",
    "state/a\\b",
    `state/${"x".repeat(256)}`,
    "..",
    "elsewhere/x",
    "state",
  ]) {
    await refuses(
      [...rawBase(), { name, data: "x" }],
      /unsafe path|unexpected entry/,
    );
  }
});

test("refuses a duplicate entry, a cut-off tar, a bad gzip, and an export over the cap", async () => {
  await refuses(
    [...rawBase(), { name: "state/notes.md", data: "again\n" }],
    /twice/,
  );
  const tar = await rawTar(rawBase());
  const cut = await save(gzipSync(tar.subarray(0, 700)), "cut.tar.gz");
  await expect(readChatExport(cut)).rejects.toThrow(/not a readable tar/);
  const gz = gzipSync(tar);
  const badGz = await save(gz.subarray(0, gz.byteLength - 20), "cut.gz");
  await expect(readChatExport(badGz)).rejects.toThrow(/cannot unpack/);
  await expect(
    readChatExport(await bunExport(baseFiles()), { maxTarBytes: 1024 }),
  ).rejects.toThrow(/cannot unpack .*at most 1024 bytes/);
});

test("the unpacked size cap has room for full state and session files", () => {
  // stateBytes (256 MiB) and sessionFilesBytes (1 GiB, uploads included),
  // the default quotas, both fit, with room for the log and the tar headers.
  expect(MAX_TAR_BYTES).toBeGreaterThan(256 * 1024 * 1024 + 1024 * 1024 * 1024);
});

test("refuses a missing log or manifest, and a manifest that does not match state/", async () => {
  const without = (name: string) =>
    rawBase().filter((entry) => entry.name !== name);
  await refuses(without("events.jsonl"), /no events\.jsonl/);
  await refuses(without("state-manifest.json"), /no state-manifest\.json/);
  await refuses(without("state/notes.md"), /notes\.md.*missing/);
  await refuses(
    [...rawBase(), { name: "state/extra.txt", data: "x" }],
    /extra\.txt.*not in state-manifest/,
  );
  const changed = rawBase().map((entry) =>
    entry.name === "state/notes.md" ? { ...entry, data: "my notez\n" } : entry,
  );
  await refuses(changed, /notes\.md.*does not match/);
  const badMode = rawBase().map((e) =>
    e.name === "state-manifest.json"
      ? {
          ...e,
          data: JSON.stringify([
            { ...entry("notes.md", "my notes\n"), mode: "setuid" },
            entry("bin/run.sh", "#!/bin/sh\necho hi\n", "exec"),
          ]),
        }
      : e,
  );
  await refuses(badMode, /state-manifest\.json is not a list/);
  const twice = rawBase().map((e) =>
    e.name === "state-manifest.json"
      ? {
          ...e,
          data: JSON.stringify([
            entry("notes.md", "my notes\n"),
            entry("notes.md", "my notes\n", "exec"),
            entry("bin/run.sh", "#!/bin/sh\necho hi\n", "exec"),
          ]),
        }
      : e,
  );
  await refuses(twice, /notes\.md appears twice in state-manifest\.json/);
});

test("reads a stored scene over the new inline limit, as the agent adopts it", async () => {
  // 5 MiB of inline html: refused as a new event, valid in a stored log.
  const scene: AgentEvent = {
    sessionId: SESSION,
    sequence: 6,
    payload: { type: "setScene", sceneId: "s1", html: "x".repeat(5 << 20) },
  };
  expect(parseAgentEvent(JSON.parse(JSON.stringify(scene)))).toBeUndefined();
  const events = [...turn(1, "t1", "first answer"), scene];
  const exported = await readChatExport(
    await bunExport({ ...baseFiles(), "events.jsonl": jsonl(events) }),
  );
  expect(exported.events.at(-1)?.payload.type).toBe("setScene");
});

test("refuses a broken event log", async () => {
  const withLog = (text: string) =>
    rawBase().map((e) =>
      e.name === "events.jsonl" ? { ...e, data: text } : e,
    );
  const good = jsonl(turn(1, "t1", "x")).split("\n");
  await refuses(withLog(`${good[0]}\nnot json\n`), /events\.jsonl line 2/);
  await refuses(
    withLog(`${good[1]}\n${good[0]}\n`),
    /events\.jsonl line 2: sequence/,
  );
  const transient = {
    sessionId: SESSION,
    payload: { type: "turnStart", turnId: "t" },
  };
  await refuses(
    withLog(`${JSON.stringify(transient)}\n`),
    /line 1: .*sequence/,
  );
  const badId = { ...turn(1, "t1", "x")[1], sessionId: "bad/id" };
  await refuses(withLog(`${JSON.stringify(badId)}\n`), /session id/);
});

test("writes the files into the guest without putting a path in a shell command", async () => {
  const nasty = "it's $(rm -rf ~) a\nname `x`.txt";
  const exported = await readChatExport(
    await bunExport({
      ...baseFiles(),
      "state-manifest.json": JSON.stringify([
        entry("notes.md", "my notes\n"),
        entry("bin/run.sh", "#!/bin/sh\necho hi\n", "exec"),
        entry(`odd dir/${nasty}`, "odd\n", "exec"),
      ]),
      [`state/odd dir/${nasty}`]: "odd\n",
    }),
  );

  const shell: string[] = [];
  const calls: string[] = [];
  const written = new Map<string, string>();
  await writeExportIntoGuest(
    {
      shell: async (command) => {
        shell.push(command);
        calls.push("shell");
        return { stdout: () => "", stderr: () => "" };
      },
      mkdir: async (path) => {
        calls.push(`mkdir ${path}`);
      },
      write: async (path, data) => {
        calls.push(`write ${path}`);
        written.set(path, Buffer.from(data).toString());
      },
    },
    exported,
    { stateRoot: "/tmp/state", filesRoot: "/tmp/files" },
  );

  // No shell command holds any part of a file name.
  for (const command of shell) {
    expect(command).not.toContain("notes");
    expect(command).not.toContain("odd");
    expect(command).not.toContain("report");
  }
  expect(written.get("/tmp/state/notes.md")).toBe("my notes\n");
  expect(written.get(`/tmp/state/odd dir/${nasty}`)).toBe("odd\n");
  expect(written.get("/tmp/files/report.txt")).toBe("the report\n");
  expect(written.get("/tmp/files/uploads/photo.png")).toBe("png bytes");
  // Each folder is made once, before the first file in it.
  for (const folder of ["/tmp/state/bin", "/tmp/state/odd dir"]) {
    const made = calls.indexOf(`mkdir ${folder}`);
    expect(made).toBeGreaterThanOrEqual(0);
    expect(calls.filter((c) => c === `mkdir ${folder}`)).toHaveLength(1);
    expect(made).toBeLessThan(
      calls.findIndex((c) => c.startsWith(`write ${folder}/`)),
    );
  }
  // The exec files are marked last, from a NUL list.
  const execList = [...written].find(([path]) => path.endsWith(".nul"));
  expect(execList?.[1].split("\0").filter(Boolean).sort()).toEqual(
    ["/tmp/state/bin/run.sh", `/tmp/state/odd dir/${nasty}`].sort(),
  );
  expect(calls.at(-1)).toBe("shell");
  expect(shell).toHaveLength(1);
  expect(shell[0]).toContain("chmod +x");
});

test("the cap on an unpacked export can be raised for a host with larger quotas", async () => {
  expect(exportMaxBytes(undefined)).toBe(MAX_TAR_BYTES);
  expect(exportMaxBytes(" ")).toBe(MAX_TAR_BYTES);
  expect(exportMaxBytes("4GiB")).toBe(4 * 1024 * 1024 * 1024);
  expect(exportMaxBytes("512 mib")).toBe(512 * 1024 * 1024);
  expect(exportMaxBytes("2048")).toBe(2048);
  for (const bad of [
    "0",
    "-1",
    "1.5GiB",
    "4GB",
    "lots",
    "99999999999999999999",
  ])
    expect(() => exportMaxBytes(bad)).toThrow(/--export-max-bytes/);
  // An export over the cap is refused, and the error names the flag.
  const file = await bunExport(baseFiles());
  await expect(readChatExport(file, { maxTarBytes: 512 })).rejects.toThrow(
    /--export-max-bytes/,
  );
});
