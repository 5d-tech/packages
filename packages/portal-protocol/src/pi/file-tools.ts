// The `publish_file` tool: a Pi agent that writes a file into its session
// files folder (axe's FILES_ROOT) publishes it as a session file, so the
// `fileAdded` event comes before the model's message names the file with a
// `files:<path>` reference. A reference resolves at its position in the log,
// so a file that is only published later (by a host watcher, say) would stay
// a broken reference in that message.
//
// The path check is on the text of the path and then on the opened file: the
// tool opens the file once (without following a final symbolic link), checks
// that the opened file is a regular file whose real path is inside the
// folder, and streams that same open file into the store. The real path is
// the one the operating system gives for the open file (`/proc/self/fd` on
// Linux), not a second lookup of the path, so a swap of a folder on the path
// between the open and the check cannot make the tool publish a file outside
// the folder. A large file never sits in memory whole. A hard link has no real path of its own (the folder's name
// for the file is as real as any other), so the tool refuses a file with
// more than one link: its other name can be outside the folder.

import { constants, type Stats } from "node:fs";
import {
  type FileHandle,
  open,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import {
  type AgentToolResult,
  defineTool,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  type AgentEvent,
  fileTypeFromPath,
  formatFileReference,
  isUploadPath,
  type TurnOutputContext,
  validFilePath,
} from "@portal-protocol/core/v1";
import type { SceneSlot } from "./scenes.ts";

/** A tool result with one line of text for the model. */
function said(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

/** The session file path of `given`: a path relative to `root`, or an
 * absolute path inside it. Undefined for one outside the folder. */
export function filesRootPath(root: string, given: string): string | undefined {
  const absolute = resolve(root, given);
  const base = resolve(root);
  if (!absolute.startsWith(`${base}/`)) return undefined;
  const path = absolute.slice(base.length + 1);
  return validFilePath(path) ? path : undefined;
}

/** The size of each read when a file streams into the store. */
const PUBLISH_CHUNK_BYTES = 64 * 1024;

/** Opens `file` for reading when it is a regular file inside the folder
 * `root`; undefined otherwise. The open does not follow a symbolic link at
 * the last segment (`O_NOFOLLOW`, where the platform has it). Then the real
 * path of the opened file (`openedPath`) must be inside the real path of
 * `root`. So the checks hold for the bytes that the caller reads from the
 * handle, even when the path changes after the open. The caller closes the
 * handle.
 *
 * Throws when the opened file has more than one hard link: one of its other
 * names can be outside the folder, and no check on this name can tell. */
export async function openFileInside(
  root: string,
  file: string,
): Promise<FileHandle | undefined> {
  // Non-blocking, so a FIFO with no writer cannot hold the open; the
  // regular-file check below then refuses it.
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const handle = await open(file, flags).catch(() => undefined);
  if (handle === undefined) return undefined;
  const inside = await isOpenedInside(handle, root, file).catch(() => false);
  const links = inside ? (await handle.stat()).nlink : 0;
  if (inside && links === 1) return handle;
  await handle.close();
  if (inside)
    throw new Error(
      `${file} has ${links} hard links, so it can also be a file outside ${root}. Copy it to a new file and publish the copy.`,
    );
  return undefined;
}

/** True when `handle` is a regular file whose real path (`openedPath`) is
 * inside the real path of `root`. */
export async function isOpenedInside(
  handle: FileHandle,
  root: string,
  file: string,
): Promise<boolean> {
  const opened = await handle.stat();
  if (!opened.isFile()) return false;
  const [real, base] = await Promise.all([
    openedPath(handle, opened, file),
    realpath(root),
  ]);
  return real.startsWith(`${base}/`);
}

/** The real path of the open file `handle` (with the status `opened`),
 * which was opened at `file`.
 *
 * On Linux, it is the target of `/proc/self/fd/<fd>`: the kernel keeps it
 * for the open file itself, so no lookup of a name is in it, and a swap of a
 * folder on `file` after the open does not change it. On macOS under Bun,
 * the real path of `/dev/fd/<fd>` is the path of the open file (`F_GETPATH`);
 * it is used when it names the same file (device and inode).
 *
 * Elsewhere (for example Node on macOS, which gives no path for an open
 * file), it is the real path of `file`, when the file at that path is the
 * opened file. That is two lookups after the open: a writer in the folder
 * who swaps a folder on the path between them, from a link to the outside
 * file to a real folder and back, makes this an outside path that seems
 * to be inside. */
async function openedPath(
  handle: FileHandle,
  opened: Stats,
  file: string,
): Promise<string> {
  if (process.platform === "linux")
    return readlink(`/proc/self/fd/${handle.fd}`);
  const byFd = await realpath(`/dev/fd/${handle.fd}`).catch(() => undefined);
  if (byFd !== undefined && (await isFileAt(byFd, opened))) return byFd;
  const byName = await realpath(file);
  if (await isFileAt(byName, opened)) return byName;
  throw new Error(`${file} is not the file that was opened`);
}

/** True when the file at `path` is `opened` (the same device and inode). */
async function isFileAt(path: string, opened: Stats): Promise<boolean> {
  const found = await stat(path).catch(() => undefined);
  return found?.dev === opened.dev && found.ino === opened.ino;
}

/** The bytes of an open file as a stream, read in chunks from its start. The
 * caller closes the handle after the stream ends. */
function streamOf(handle: FileHandle): ReadableStream<Uint8Array> {
  let position = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const buffer = new Uint8Array(PUBLISH_CHUNK_BYTES);
      const { bytesRead } = await handle.read(
        buffer,
        0,
        buffer.byteLength,
        position,
      );
      if (bytesRead === 0) {
        controller.close();
        return;
      }
      position += bytesRead;
      controller.enqueue(buffer.subarray(0, bytesRead));
    },
  });
}

/**
 * Publishes the file at `given` (a path inside `root`, the files folder, or
 * its absolute path) as a session file in the running turn. Throws for a
 * path outside the folder, in `uploads/`, or that is not a regular file.
 */
export async function publishFromRoot(
  turn: TurnOutputContext,
  root: string,
  given: string,
  mimeType?: string,
): Promise<{ path: string; mimeType: string; event: AgentEvent }> {
  const path = filesRootPath(root, given);
  if (path === undefined || isUploadPath(path))
    throw new Error(
      `${given} is not a file you can publish: give a path inside ${root}, outside uploads/`,
    );
  const file = join(root, ...path.split("/"));
  const handle = await openFileInside(root, file);
  if (handle === undefined)
    throw new Error(`${file} is not a file inside ${root}`);
  const type = mimeType ?? fileTypeFromPath(path);
  try {
    const event = await turn.publishFile(path, streamOf(handle), type);
    return { path, mimeType: type, event };
  } finally {
    await handle.close();
  }
}

/** The session file tools of one session. `root` is the files folder. */
export function fileTools(slot: SceneSlot, root: string): ToolDefinition[] {
  const publishFile = defineTool({
    name: "publish_file",
    label: "Publish file",
    description: `Publish a file that you wrote under ${root} as a session file, so the person can see it. Then show it with files:<path> (in Markdown, \`![](files:<path>)\` or \`[name](files:<path>)\`), where <path> is its path inside that folder. Publish again after you change it.`,
    parameters: Type.Object({
      path: Type.String({
        description: `The file's path inside ${root}, or its absolute path.`,
      }),
      mimeType: Type.Optional(
        Type.String({
          description: "Its media type. Default: from the extension.",
        }),
      ),
    }),
    async execute(_id, params) {
      const { path, event } = await publishFromRoot(
        slot.activeTurn(),
        root,
        params.path,
        params.mimeType,
      );
      const size =
        event.payload.type === "fileAdded"
          ? ` (${event.payload.size} bytes)`
          : "";
      return said(
        `Published as ${formatFileReference(path)}${size}. Refer to it with that reference.`,
      );
    },
  });
  return [publishFile];
}
