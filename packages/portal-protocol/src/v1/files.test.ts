// Holds the file path rule, the `files:` reference parser and formatter, and
// resolution by log position to the shared vectors in
// portal/specs/file-reference-vectors.json. The tests after
// the vectors cover the helpers the vectors do not name.

import { expect, test } from "bun:test";
import vectors from "../../../../vendor/protocols/portal/specs/file-reference-vectors.json";
import { parseAgentCard } from "./card.ts";
import { parseEngineCheckpointState } from "./engine-checkpoint.ts";
import {
  currentFiles,
  decodeFilePath,
  encodeFilePath,
  FileResolver,
  fileHistory,
  fileResource,
  fileTypeFromPath,
  findFileReferences,
  firstBrokenReference,
  formatFileReference,
  isMediaType,
  parseFileReference,
  type ResolvedFile,
  referableFileVersions,
  resolveFileReference,
  uploadNameSegment,
  validFilePath,
} from "./files.ts";
import type { AgentEvent, JsonObject, JsonValue } from "./types.ts";
import { parseAgentEvent, parseCommandRequest, parseJsonText } from "./wire.ts";

/** Re-reads fixture events through the wire parser, as a transport would. */
function eventsOf(raw: readonly object[]): AgentEvent[] {
  return raw.map((entry) => {
    const value = parseJsonText(JSON.stringify(entry));
    const event = value === undefined ? undefined : parseAgentEvent(value);
    if (event === undefined) throw new Error("invalid file vector event");
    return event;
  });
}

for (const vector of vectors.paths) {
  test(`file path vector: ${vector.name}`, () => {
    expect(validFilePath(vector.path)).toBe(vector.valid);
  });
}

for (const vector of vectors.parse) {
  test(`file reference parse vector: ${vector.name}`, () => {
    const parsed = parseFileReference(vector.reference);
    if (!vector.valid) {
      expect(parsed).toBeUndefined();
      return;
    }
    expect(parsed?.path).toBe(vector.path);
    expect(parsed?.sha256).toBe(vector.sha256);
    if (parsed === undefined) return;
    expect(formatFileReference(parsed.path, parsed.sha256)).toBe(
      vector.canonical ?? "",
    );
  });
}

for (const vector of vectors.format) {
  test(`file reference format vector: ${vector.name}`, () => {
    expect(formatFileReference(vector.path, vector.sha256)).toBe(
      vector.reference,
    );
  });
}

/** The fields of a resolved version that the vectors compare. */
function resultOf(resolved: ResolvedFile | null) {
  return resolved === null
    ? null
    : {
        path: resolved.path,
        sha256: resolved.sha256,
        size: resolved.size,
        mimeType: resolved.mimeType,
        sequence: resolved.sequence,
      };
}

/** The file versions that an engine restored from a cut seed starts from:
 * the checkpoint file state of the events at or before `cut` (what
 * `captureEngineCheckpointState` writes), written out and read back as a
 * restore reads it. */
function cutBase(events: readonly AgentEvent[], cut: number): ResolvedFile[] {
  const state = {
    idFloor: 0,
    pendingRejections: [],
    files: referableFileVersions(
      events.filter((event) => (event.sequence ?? 0) <= cut),
    ),
  };
  const parsed = parseEngineCheckpointState(
    parseJsonText(JSON.stringify(state)) ?? null,
    cut,
  );
  if (parsed === undefined) throw new Error("checkpoint state did not parse");
  return parsed.files ?? [];
}

for (const group of vectors.resolve) {
  const events = eventsOf(group.events);
  const cut = "cut" in group ? Number(group.cut) : undefined;
  for (const vector of group.cases) {
    test(`file reference resolve vector: ${group.name}: ${vector.name}`, () => {
      const resolved = resolveFileReference(
        events,
        vector.sequence,
        vector.reference,
      );
      expect(resultOf(resolved)).toEqual(vector.result);
      const resolver = new FileResolver(events);
      expect(
        resultOf(resolver.resolve(vector.sequence, vector.reference)),
      ).toEqual(vector.result);
      if (cut === undefined) return;
      // An engine restored from a cut seed holds only the later events.
      const base = cutBase(events, cut);
      const later = events.filter((event) => (event.sequence ?? 0) > cut);
      expect(
        resultOf(
          resolveFileReference(later, vector.sequence, vector.reference, base),
        ),
      ).toEqual(vector.result);
      expect(
        resultOf(
          new FileResolver(later, base).resolve(
            vector.sequence,
            vector.reference,
          ),
        ),
      ).toEqual(vector.result);
    });
  }
}

for (const vector of vectors.textReferences) {
  test(`file text reference vector: ${vector.name}`, () => {
    expect(
      findFileReferences(vector.text).map((found) =>
        found.sha256 === undefined
          ? { text: found.text, path: found.path }
          : { text: found.text, path: found.path, sha256: found.sha256 },
      ),
    ).toEqual(vector.references);
  });
}

for (const vector of vectors.uploadNames) {
  test(`upload name vector: ${vector.name}`, () => {
    const result = uploadNameSegment(vector.query);
    expect(result.valid).toBe(vector.valid);
    if (result.valid) expect(result.segment).toBe(vector.segment ?? null);
  });
}

test("findFileReferences gives where each reference starts", () => {
  expect(
    findFileReferences("see files:a.png and (files:b.png)").map(
      (found) => found.index,
    ),
  ).toEqual([4, 21]);
});

// Finding #75 of the CodeRabbit scan: each dropped `)` once counted the
// parentheses of the whole candidate again, so a long run of `)` took time
// in the square of its length.
test("trimming a long run of unmatched parentheses takes linear time", () => {
  const closes = ")".repeat(20_000);
  const started = performance.now();
  const found = findFileReferences(`files:a.png${closes} files:(b).png)`);
  expect(performance.now() - started).toBeLessThan(500);
  expect(found.map((reference) => reference.text)).toEqual([
    "files:a.png",
    "files:(b).png",
  ]);
});

test("one media type rule: a token, a slash, and a token", () => {
  for (const type of ["text/plain", "application/vnd.a+json", "x-y/z.1"])
    expect(isMediaType(type)).toBe(true);
  for (const type of [
    "a b/c",
    "a/b/c",
    "text/plain; charset=utf-8",
    "/x",
    "x/",
    "text",
    "",
    "t\u00e9xt/plain",
  ])
    expect(isMediaType(type)).toBe(false);
});

test("the referable versions keep every hash since the last removal", () => {
  const sha = (digit: string) => digit.repeat(64);
  const added = (path: string, sha256: string, sequence: number) => ({
    sessionId: "s",
    sequence,
    payload: { type: "fileAdded", path, sha256, size: 1, mimeType: "a/b" },
  });
  const removed = (path: string, sequence: number) => ({
    sessionId: "s",
    sequence,
    payload: { type: "fileRemoved", path },
  });
  const events = eventsOf([
    added("notes/a", sha("1"), 1),
    added("notes/a", sha("2"), 2),
    added("notes/a", sha("1"), 3),
    added("other", sha("3"), 4),
    removed("other", 5),
    added("other", sha("4"), 6),
  ]);
  expect(
    referableFileVersions(events).map((version) => [
      version.path,
      version.sha256,
      version.sequence,
      version.sender.kind,
    ]),
  ).toEqual([
    ["notes/a", sha("2"), 2, "agent"],
    ["notes/a", sha("1"), 3, "agent"],
    ["other", sha("4"), 6, "agent"],
  ]);
});

test("a resolved version carries the announcing event's sender", () => {
  const group = vectors.resolve[0];
  const resolved = resolveFileReference(
    eventsOf(group?.events ?? []),
    4,
    "files:uploads/q3.pdf",
  );
  expect(resolved?.sender).toEqual({ kind: "user" });
});

test("base versions resolve before the log, and a removal clears them", () => {
  const base = [
    {
      path: "renders/a.png",
      sha256: "a".repeat(64),
      size: 1,
      mimeType: "image/png",
      sequence: 3,
    },
  ];
  expect(resolveFileReference([], 10, "files:renders/a.png", base)).toEqual(
    base[0] ?? null,
  );
  const removed = eventsOf([
    {
      sessionId: "s",
      sequence: 11,
      payload: { type: "fileRemoved", path: "renders/a.png" },
    },
  ]);
  expect(
    resolveFileReference(removed, 12, "files:renders/a.png", base),
  ).toBeNull();
  expect(fileHistory(removed, "renders/a.png", 12, base).announced).toBe(true);
});

// The resolver indexes `base` once: `live` must not read every base version
// for each path, or a large cut-seed base makes validation quadratic. The
// count of reads of `path` is the work; it must stay at one per version.
test("the resolver reads each base version once, and keeps base order", () => {
  let reads = 0;
  const version = (path: string, digit: string, sequence: number) => ({
    get path() {
      reads += 1;
      return path;
    },
    sha256: digit.repeat(64),
    size: 1,
    mimeType: "image/png",
    sequence,
  });
  const base = [
    version("a", "1", 1),
    version("b", "2", 2),
    version("a", "3", 3),
    ...Array.from({ length: 200 }, (_, index) =>
      version(`p${index}`, "4", 10 + index),
    ),
  ];
  const resolver = new FileResolver([], base);
  expect(reads).toBe(base.length);
  for (let index = 0; index < 200; index += 1) resolver.live(1000, `p${index}`);
  expect(reads).toBe(base.length);
  expect(resolver.live(1000, "a").map((found) => found.sequence)).toEqual([
    1, 3,
  ]);
  expect(resolver.live(1000, "none")).toEqual([]);
});

test("currentFiles lists the latest version of each path in byte order", () => {
  const group = vectors.resolve[0];
  const files = currentFiles(eventsOf(group?.events ?? []));
  expect(files.map((file) => [file.path, file.sequence])).toEqual([
    ["uploads/q3.pdf", 8],
  ]);
});

test("decodeFilePath accepts a URL path a browser sends, and refuses slashes", () => {
  expect(decodeFilePath("a|b/c d.txt")).toBe("a|b/c d.txt");
  expect(decodeFilePath("a%2Fb")).toBeUndefined();
  expect(decodeFilePath("a/%2E%2E")).toBeUndefined();
  expect(encodeFilePath("uploads/Q3 (final).pdf")).toBe(
    "uploads/Q3%20%28final%29.pdf",
  );
});

test("fileResource writes a canonical files: attachment", () => {
  expect(fileResource("renders/a b.png", { mimeType: "image/png" })).toEqual({
    type: "resource",
    uri: "files:renders/a%20b.png",
    mimeType: "image/png",
  });
  expect(() => formatFileReference("../x")).toThrow();
});

test("fileTypeFromPath guesses from the extension", () => {
  expect(fileTypeFromPath("renders/clip.MP4")).toBe("video/mp4");
  expect(fileTypeFromPath("README")).toBe("application/octet-stream");
});

test("the wire reads file commands, file events, and the card's files", () => {
  const sha = "d".repeat(64);
  const command = (payload: JsonValue) =>
    parseCommandRequest({ commandId: "c1", payload });
  expect(
    command({ type: "addFile", path: "uploads/a b.pdf", sha256: sha }),
  ).toBeDefined();
  expect(command({ type: "removeFile", path: "uploads/a.pdf" })).toBeDefined();
  const refusals: JsonValue[] = [
    { type: "addFile", path: "uploads/../a", sha256: sha },
    { type: "addFile", path: "uploads/a", sha256: sha.toUpperCase() },
    { type: "addFile", path: "uploads/a", sha256: sha, turnId: "t" },
    { type: "removeFile", path: "renders/a.png" },
  ];
  for (const refused of refusals) expect(command(refused)).toBeUndefined();
  const event = (payload: JsonValue, commandId?: string) => {
    const value: JsonObject = { sessionId: "s", sequence: 2, payload };
    if (commandId !== undefined) value.commandId = commandId;
    return parseAgentEvent(value);
  };
  const added = {
    type: "fileAdded" as const,
    path: "r/a.png",
    sha256: sha,
    size: 0,
    mimeType: "image/png",
  };
  expect(event(added)?.payload).toEqual(added);
  expect(event(added, "c1")).toBeUndefined();
  expect(event({ ...added, mimeType: "png" })).toBeUndefined();
  expect(event({ ...added, size: -1 })).toBeUndefined();
  expect(event({ type: "fileRemoved", path: "r/a.png" })).toBeDefined();
  const card = { protocol: "portal.v1", name: "a", hydration: "events" };
  expect(
    parseAgentCard({ ...card, files: { maxFileBytes: 1, maxTotalBytes: 2 } })
      ?.endpoint.files,
  ).toEqual({ maxFileBytes: 1 });
  expect(
    parseAgentCard({ ...card, files: { maxFileBytes: 0, maxTotalBytes: 2 } }),
  ).toBeUndefined();
});

test("firstBrokenReference with no references does not read the log", () => {
  const empty: AgentEvent[] = [];
  const log = new Proxy(empty, {
    get(_target, property) {
      throw new Error(`the log was read: ${String(property)}`);
    },
  });
  expect(firstBrokenReference(log, 1, [])).toBeUndefined();
});
