// Holds the bundle rules in scene-bundle.ts to "Scene bundles" in
// portal/specs/Portal.md: paths, file forms, the entry, and the limits. The
// shared wire vectors cover the same rules at the event level.
import { expect, test } from "bun:test";
import {
  parseSceneBundle,
  resolveSceneBundle,
  sceneBundleBytes,
  sceneBundleFileContent,
  sceneBundleType,
  sceneSessionFileType,
  validSceneBundlePath,
} from "./scene-bundle.ts";
import {
  SCENE_BUNDLE_MAX_BYTES,
  SCENE_ENTRY_FILE_MAX_BYTES,
  SCENE_FILES_MAX_WIRE_BYTES,
  SCENE_STORED_BUNDLE_MAX_BYTES,
  SCENE_STORED_FILES_MAX_WIRE_BYTES,
} from "./scene-limits.ts";
import type { AgentEvent, JsonValue, SceneBundleFile } from "./types.ts";

const ENTRY = { text: "<script type=module src=app.js></script>" };

test("paths accept normal build output and refuse every other form", () => {
  for (const path of [
    "index.html",
    "assets/index-B1x_9.js",
    "a/b/c.woff2",
    "LOGO.PNG",
    ".js",
  ])
    expect(validSceneBundlePath(path)).toBe(true);
  for (const path of [
    "",
    "/a.js",
    "a/",
    "a//b.js",
    "./a.js",
    "a/../b.js",
    "a\\b.js",
    "a%20b.js",
    "a b.js",
    "é.js",
    "Makefile",
    "a.exe",
    `${"a".repeat(254)}.js`,
  ])
    expect(validSceneBundlePath(path)).toBe(false);
  expect(validSceneBundlePath(`${"a".repeat(253)}.js`)).toBe(true);
});

test("the content type comes from the extension, without case", () => {
  expect(sceneBundleType("a/B.JS")).toBe("text/javascript; charset=utf-8");
  expect(sceneBundleType("x.wasm")).toBe("application/wasm");
  expect(sceneBundleType("x.woff2")).toBe("font/woff2");
  expect(sceneBundleType("x.exe")).toBeUndefined();
});

test("a valid bundle parses to its files without extension fields", () => {
  const files = parseSceneBundle("index.html", {
    "index.html": ENTRY,
    "app.js": { text: "export {}", extra: 1 },
    "logo.png": { file: "files:renders/logo.png", base64: "ignored" },
  });
  expect(files).toEqual({
    "index.html": ENTRY,
    "app.js": { text: "export {}" },
    "logo.png": { file: "files:renders/logo.png" },
  });
});

test("the entry must be an html file in the bundle, and the only html", () => {
  const app = { text: "" };
  expect(parseSceneBundle("index.html", { "app.js": app })).toBeUndefined();
  expect(parseSceneBundle("app.js", { "app.js": app })).toBeUndefined();
  expect(
    parseSceneBundle("app.js", { "app.js": { file: "files:scene/app.js" } }),
  ).toBeUndefined();
  expect(
    parseSceneBundle("index.html", { "index.html": ENTRY, "b.html": ENTRY }),
  ).toBeUndefined();
  expect(parseSceneBundle(1, { "index.html": ENTRY })).toBeUndefined();
  // The entry's URL is the document URL, which hosts check for ".html".
  expect(
    parseSceneBundle("INDEX.HTML", { "INDEX.HTML": ENTRY }),
  ).toBeUndefined();
  expect(parseSceneBundle("index.html", [])).toBeUndefined();
});

test("the entry may be a file entry, never under uploads", () => {
  const entry = { file: "files:scene/index.html" };
  expect(parseSceneBundle("index.html", { "index.html": entry })).toEqual({
    "index.html": entry,
  });
  for (const file of [
    "files:uploads/index.html",
    "files:%75ploads/index.html",
    `files:uploads/index.html?sha256=${"a".repeat(64)}`,
  ])
    for (const stored of [false, true])
      expect(
        parseSceneBundle("index.html", { "index.html": { file } }, { stored }),
      ).toBeUndefined();
  // Another file under uploads is a wire rule (it needs fileAccess), not a
  // bundle rule, so the bundle alone parses.
  expect(
    parseSceneBundle("index.html", {
      "index.html": entry,
      "a.png": { file: "files:uploads/a.png" },
    }),
  ).toBeDefined();
});

test("each file has exactly one well-formed content field", () => {
  const bad: JsonValue[] = [
    {},
    { text: "a", file: "files:a.js" },
    { text: 1 },
    { text: "a\0b" },
    { base64: "YQ==" },
    { file: "files://a.js" },
    { file: "file:///a.js" },
    { file: 1 },
    null,
    "a",
  ];
  for (const file of bad)
    expect(
      parseSceneBundle("index.html", { "index.html": ENTRY, "a.bin.js": file }),
    ).toBeUndefined();
});

test("the decoded total and the wire size are both bounded", () => {
  const half = "a".repeat(SCENE_BUNDLE_MAX_BYTES / 2);
  const fits = {
    "index.html": { text: "" },
    "a.js": { text: half },
    "b.js": { text: half },
  } satisfies Record<string, SceneBundleFile>;
  expect(parseSceneBundle("index.html", fits)).toBeDefined();
  expect(
    parseSceneBundle("index.html", { ...fits, "c.js": { text: "a" } }),
  ).toBeUndefined();
  // Quotes double in JSON, so this is inside the decoded limit but past the
  // wire limit.
  const quotes = '"'.repeat(Math.ceil(SCENE_FILES_MAX_WIRE_BYTES / 2));
  expect(
    parseSceneBundle("index.html", {
      "index.html": { text: "" },
      "q.js": { text: quotes },
    }),
  ).toBeUndefined();
  // A file entry adds nothing to the text total.
  expect(
    parseSceneBundle("index.html", {
      ...fits,
      "x.wasm": { file: "files:renders/x.wasm" },
    }),
  ).toBeDefined();
});

test("a stored bundle is bounded by the stored limits", () => {
  const over = {
    "index.html": { text: "" },
    "a.js": { text: "a".repeat(SCENE_BUNDLE_MAX_BYTES + 1) },
  };
  expect(parseSceneBundle("index.html", over)).toBeUndefined();
  expect(parseSceneBundle("index.html", over, { stored: true })).toBeDefined();
  const half = "a".repeat(SCENE_STORED_BUNDLE_MAX_BYTES / 2);
  const storedFits = {
    "index.html": { text: "" },
    "a.js": { text: half },
    "b.js": { text: half },
  };
  expect(
    parseSceneBundle("index.html", storedFits, { stored: true }),
  ).toBeDefined();
  expect(
    parseSceneBundle(
      "index.html",
      { ...storedFits, "c.js": { text: "a" } },
      { stored: true },
    ),
  ).toBeUndefined();
  const quotes = '"'.repeat(Math.ceil(SCENE_STORED_FILES_MAX_WIRE_BYTES / 2));
  expect(
    parseSceneBundle(
      "index.html",
      { "index.html": { text: "" }, "q.js": { text: quotes } },
      { stored: true },
    ),
  ).toBeUndefined();
});

test("no bundle path is in the reserved files folder", () => {
  expect(validSceneBundlePath("files/a.js")).toBe(false);
  expect(validSceneBundlePath("files2/a.js")).toBe(true);
});

test("text content is UTF-8; a file entry's bytes come from the session", () => {
  expect([...(sceneBundleFileContent({ text: "é" }) ?? [])]).toEqual([
    0xc3, 0xa9,
  ]);
  expect(sceneBundleFileContent({ file: "files:a.png" })).toBeUndefined();
  expect(
    sceneBundleBytes({
      "a.js": { text: "é" },
      "b.png": { file: "files:b.png" },
    }),
  ).toBe(2);
});

test("resolveSceneBundle names each file entry's version, or fails", () => {
  const sha = "b".repeat(64);
  const log: AgentEvent[] = [
    {
      sessionId: "s",
      sequence: 1,
      payload: {
        type: "fileAdded",
        path: "renders/b.png",
        sha256: sha,
        size: 10,
        mimeType: "image/png",
      },
    },
  ];
  const bundle = {
    "index.html": { text: "é" },
    "b.png": { file: "files:renders/b.png" },
  };
  expect(resolveSceneBundle(bundle, log, 2)).toEqual({
    files: {
      "b.png": {
        path: "renders/b.png",
        sha256: sha,
        size: 10,
        mimeType: "image/png",
        sequence: 1,
      },
    },
    totalBytes: 12,
  });
  expect(resolveSceneBundle(bundle, log, 1)).toBeUndefined();
});

test("resolveSceneBundle bounds a file entry's version, and counts it", () => {
  /** A log with one version of `scene/index.html` of `size` bytes. */
  const logOf = (size: number): AgentEvent[] => [
    {
      sessionId: "s",
      sequence: 1,
      payload: {
        type: "fileAdded",
        path: "scene/index.html",
        sha256: "c".repeat(64),
        size,
        mimeType: "text/html",
      },
    },
  ];
  const bundle = {
    "index.html": { file: "files:scene/index.html" },
    "a.js": { text: "ab" },
  };
  expect(
    resolveSceneBundle(bundle, logOf(SCENE_ENTRY_FILE_MAX_BYTES), 2)
      ?.totalBytes,
  ).toBe(SCENE_ENTRY_FILE_MAX_BYTES + 2);
  expect(
    resolveSceneBundle(bundle, logOf(SCENE_ENTRY_FILE_MAX_BYTES + 1), 2),
  ).toBeUndefined();
  // The bound is for the entry only: another file may be larger.
  expect(
    resolveSceneBundle(
      {
        "index.html": { text: "" },
        "big.js": { file: "files:scene/index.html" },
      },
      logOf(SCENE_ENTRY_FILE_MAX_BYTES + 1),
      2,
    )?.totalBytes,
  ).toBe(SCENE_ENTRY_FILE_MAX_BYTES + 1);
});

test("an old base64 entry parses only from a stored log, and never resolves", () => {
  const files = { "index.html": ENTRY, "a.png": { base64: "iVBORw==" } };
  expect(parseSceneBundle("index.html", files)).toBeUndefined();
  const stored = parseSceneBundle("index.html", files, { stored: true });
  expect(stored?.["a.png"]).toEqual({ base64: "iVBORw==" });
  if (stored === undefined) return;
  // A host refuses the installation with bundle-unsupported.
  expect(resolveSceneBundle(stored, [], 1)).toBeUndefined();
});

test("a session file in a scene gets the table type, and an upload no active type", () => {
  expect(sceneSessionFileType("clip.mp4", "renders/clip.mp4")).toBe(
    "video/mp4",
  );
  expect(sceneSessionFileType("app.js", "renders/app.js")).toBe(
    "text/javascript; charset=utf-8",
  );
  // The scene's path decides, not the session path or the fileAdded type.
  expect(sceneSessionFileType("photo.png", "renders/photo.bin")).toBe(
    "image/png",
  );
  for (const scenePath of ["page.html", "x.unknown", "noextension"])
    expect(sceneSessionFileType(scenePath, "renders/a")).toBe(
      "application/octet-stream",
    );
  for (const scenePath of ["a.js", "a.mjs", "a.css", "a.svg", "a.wasm"])
    expect(sceneSessionFileType(scenePath, "uploads/a")).toBe(
      "application/octet-stream",
    );
  expect(sceneSessionFileType("a.png", "uploads/a.png")).toBe("image/png");
});
