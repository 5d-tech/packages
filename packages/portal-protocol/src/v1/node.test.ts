// Covers the Node-only helpers: reading a built app into a bundle (binary
// files and large text files published as session files), the disk file store, and the gzip hook
// that must deliver each SSE frame when it is written.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  DiskFileStore,
  gzipEventStream,
  sceneFilesFromDirectory,
} from "./node.ts";
import { SCENE_ENTRY_FILE_MAX_BYTES } from "./scene-limits.ts";
import { acceptsGzip } from "./sse.ts";
import type { AgentEvent, SceneBundleFile } from "./types.ts";

/** Runs with a fresh temporary directory that is removed afterwards. */
async function withDirectory(
  run: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "scene-bundle-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A `publishFile` that records each call and answers with a `fileAdded`
 * whose sha256 is `sha256`. */
function recordingPublisher(sha256 = "c".repeat(64)) {
  const published: [string, number[]][] = [];
  const publishFile = async (
    path: string,
    bytes: Uint8Array,
  ): Promise<AgentEvent> => {
    published.push([path, [...bytes]]);
    return {
      sessionId: "s",
      sequence: 1,
      payload: {
        type: "fileAdded",
        path,
        sha256,
        size: bytes.byteLength,
        mimeType: "application/octet-stream",
      },
    };
  };
  return { published, publishFile };
}

test("a built app reads text inline and publishes binary files", async () => {
  await withDirectory(async (root) => {
    await mkdir(join(root, "assets"));
    await writeFile(join(root, "index.html"), "<p>é</p>");
    await writeFile(join(root, "assets", "app.js"), "export {}");
    await writeFile(join(root, "assets", "m.wasm"), new Uint8Array([0, 97]));
    const sha256 = "c".repeat(64);
    const { published, publishFile } = recordingPublisher(sha256);
    expect(await sceneFilesFromDirectory(root, { publishFile })).toEqual({
      "assets/app.js": { text: "export {}" },
      "assets/m.wasm": {
        file: `files:scene-files/assets/m.wasm?sha256=${sha256}`,
      },
      "index.html": { text: "<p>é</p>" },
    });
    expect(published).toEqual([["scene-files/assets/m.wasm", [0, 97]]]);
    await expect(sceneFilesFromDirectory(root)).rejects.toThrow(
      "pass publishFile",
    );
  });
});

/** The bundle paths that a result sends as `file` entries, sorted. */
function fileEntries(files: Record<string, SceneBundleFile>): string[] {
  return Object.entries(files)
    .filter(([, file]) => file.file !== undefined)
    .map(([path]) => path)
    .sort();
}

test("a text file above 64 KiB is published, the entry included; one at or below stays text", async () => {
  await withDirectory(async (root) => {
    await writeFile(join(root, "index.html"), "x".repeat(70 * 1024));
    await writeFile(join(root, "big.js"), "x".repeat(70 * 1024));
    await writeFile(join(root, "small.js"), "x".repeat(60 * 1024));
    await writeFile(join(root, "edge.css"), "x".repeat(64 * 1024));
    const { published, publishFile } = recordingPublisher();
    const files = await sceneFilesFromDirectory(root, { publishFile });
    expect(fileEntries(files)).toEqual(["big.js", "index.html"]);
    expect(files["index.html"]).toEqual({
      file: `files:scene-files/index.html?sha256=${"c".repeat(64)}`,
    });
    expect(files["small.js"]?.text).toHaveLength(60 * 1024);
    expect(published.map(([path]) => path).sort()).toEqual([
      "scene-files/big.js",
      "scene-files/index.html",
    ]);
    // The threshold is an option.
    const lower = await sceneFilesFromDirectory(root, {
      publishFile,
      inlineTextMaxBytes: 61 * 1024,
    });
    expect(fileEntries(lower)).toEqual(["big.js", "edge.css", "index.html"]);
  });
});

test("past the inline budget, the largest text files are published until it fits", async () => {
  await withDirectory(async (root) => {
    await writeFile(join(root, "index.html"), "<p>x</p>");
    // 63 + 62 + 61 + 60 + 59 KiB = 305 KiB of text, over 256 KiB: moving
    // the largest leaves 242 KiB.
    for (const size of [59, 60, 61, 62, 63])
      await writeFile(join(root, `f${size}.js`), "x".repeat(size * 1024));
    const { publishFile } = recordingPublisher();
    expect(
      fileEntries(await sceneFilesFromDirectory(root, { publishFile })),
    ).toEqual(["f63.js"]);
    expect(
      fileEntries(
        await sceneFilesFromDirectory(root, {
          publishFile,
          inlineTextBudgetBytes: 150 * 1024,
        }),
      ),
    ).toEqual(["f61.js", "f62.js", "f63.js"]);
  });
});

test("without publishFile, text stays inline, and more than 1 MiB of it is refused", async () => {
  await withDirectory(async (root) => {
    await writeFile(join(root, "index.html"), "x".repeat(70 * 1024));
    await writeFile(join(root, "app.js"), "x".repeat(500 * 1024));
    const files = await sceneFilesFromDirectory(root);
    expect(fileEntries(files)).toEqual([]);
    expect(files["app.js"]?.text).toHaveLength(500 * 1024);
    await writeFile(join(root, "lib.js"), "x".repeat(500 * 1024));
    await expect(sceneFilesFromDirectory(root)).rejects.toThrow(
      "pass publishFile to send large text files as session files",
    );
    // With a publisher, the same folder is a valid bundle.
    const { publishFile } = recordingPublisher();
    expect(
      fileEntries(await sceneFilesFromDirectory(root, { publishFile })),
    ).toEqual(["app.js", "index.html", "lib.js"]);
  });
});

test("an entry document over 32 MiB is refused before anything is published", async () => {
  await withDirectory(async (root) => {
    await writeFile(
      join(root, "index.html"),
      new Uint8Array(SCENE_ENTRY_FILE_MAX_BYTES + 1).fill(120),
    );
    await writeFile(join(root, "a.wasm"), new Uint8Array([0]));
    const { published, publishFile } = recordingPublisher();
    await expect(
      sceneFilesFromDirectory(root, { publishFile }),
    ).rejects.toThrow("an entry document is at most 33554432");
    expect(published).toEqual([]);
  });
});

test("the disk store keeps bytes by hash, serves ranges, and reserves uploads", async () => {
  await withDirectory(async (root) => {
    const store = new DiskFileStore(root);
    const stored = await store.put("s1", new TextEncoder().encode("hello"));
    expect(stored).toEqual({
      sha256:
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      size: 5,
    });
    expect(await store.has("s1", stored.sha256)).toBe(true);
    expect(await store.has("s2", stored.sha256)).toBe(false);
    const part = await store.read("s1", stored.sha256, { start: 1, end: 3 });
    expect(await new Response(part).text()).toBe("el");
    const upload = { path: "uploads/a.txt", ...stored, mimeType: "text/plain" };
    expect(await store.reserveUpload("s1", upload)).toBe(true);
    expect(await store.reserveUpload("s1", upload)).toBe(false);
    expect(await store.upload("s1", "uploads/a.txt")).toEqual(upload);
    expect(await store.uploads("s1")).toEqual([upload]);
    expect(await store.uploads("s2")).toEqual([]);
    await store.deleteUpload("s1", "uploads/a.txt");
    expect(await store.uploads("s1")).toEqual([]);
    expect(await store.upload("s1", "uploads/a.txt")).toBeUndefined();
    await store.delete("s1", stored.sha256);
    expect(await store.read("s1", stored.sha256)).toBeUndefined();
  });
});

test("a directory that is not a valid bundle throws before anything is sent", async () => {
  await withDirectory(async (root) => {
    await writeFile(join(root, "index.html"), "");
    await writeFile(join(root, "notes.md"), "");
    await expect(sceneFilesFromDirectory(root)).rejects.toThrow(
      "not a valid scene bundle",
    );
    await expect(
      sceneFilesFromDirectory(root, { entry: "main.html" }),
    ).rejects.toThrow("entry main.html");
  });
});

test("gzipEventStream delivers each chunk before the next is written", async () => {
  let push: ((chunk: string) => void) | undefined;
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      push = (chunk) => controller.enqueue(new TextEncoder().encode(chunk));
    },
  });
  const reader = gzipEventStream(source).getReader();
  push?.("data: one\n\n");
  const received: Uint8Array[] = [];
  // The first event must decode from what has arrived so far, with the
  // source still open: a buffering compressor would hold it back.
  while (!new TextDecoder().decode(inflated(received)).includes("one")) {
    const { value } = await reader.read();
    if (value) received.push(value);
  }
  await reader.cancel();
});

/** Inflates a gzip prefix that ends at a sync flush point. */
function inflated(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array();
  try {
    return gunzipSync(Buffer.concat(chunks), {
      finishFlush: 2 /* Z_SYNC_FLUSH */,
    });
  } catch {
    return new Uint8Array();
  }
}

test("Accept-Encoding permits gzip only with a quality above zero", () => {
  const accepts = (value?: string) =>
    acceptsGzip(
      new Request("http://x/", {
        headers: value === undefined ? {} : { "accept-encoding": value },
      }),
    );
  expect(accepts("gzip, deflate, br")).toBe(true);
  expect(accepts("br;q=1.0, GZIP;q=0.5")).toBe(true);
  for (const refused of [
    "gzip;q=0",
    "gzip;q=0.0",
    "gzip; q=0.000",
    "gzip;q=x",
    "identity",
    undefined,
  ])
    expect(accepts(refused)).toBe(false);
});

test("gzipEventStream stops reading the source while its reader is not reading", async () => {
  let reads = 0;
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads += 1;
        // The cap ends an eager reader's loop, so a broken stream fails the
        // test instead of hanging it.
        if (reads > 200) return controller.close();
        // Random bytes do not compress, so the output grows with the input.
        controller.enqueue(crypto.getRandomValues(new Uint8Array(16 * 1024)));
      },
    },
    new CountQueuingStrategy({ highWaterMark: 0 }),
  );
  const compressed = gzipEventStream(source);
  await new Promise((resolve) => setTimeout(resolve, 300));
  // 64 KiB of output room is a few reads; an eager loop reads without end.
  expect(reads).toBeLessThan(20);
  const settled = reads;
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(reads).toBe(settled);
  await compressed.cancel();
});
