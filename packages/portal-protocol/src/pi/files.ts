// How session files reach Pi (Portal.md, "Files").
//
// - A prompt's `resource` block with a `files:` reference, and a transcript
//   `file` block, become a short text note that names the file, so the model
//   knows the user attached it. With a `localFile` lookup (the agent's files
//   folder, such as axe's FILES_ROOT), the note also gives the file's local
//   path, and the turn waits for a file that the host is still fetching.
// - For a model with image input, an image that a prompt or a steer names (as
//   an attachment or as a `files:` reference in its text) becomes model image
//   input, live and in a session rebuilt from the log. Its bytes come from
//   the session's file store (`ctx.readFile`), after its size is checked
//   (`ctx.fileInfo`). An image the model does not get (too large, or its
//   bytes did not arrive) gets a note that says so.

import type { ImageContent } from "@earendil-works/pi-ai";
import {
  type AgentEvent,
  type ContentBlock,
  FILE_REFERENCE_SCHEME,
  type FileReference,
  fileResource,
  fileTypeFromPath,
  findFileReferences,
  formatFileReference,
  parseFileReference,
  type ResolvedFile,
  resolveFileReference,
  type SessionFileContent,
  type TranscriptBlock,
} from "@portal-protocol/core/v1";

/** The image types a model takes as image input. */
export const IMAGE_INPUT_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/** The largest image, in bytes, given to the model. A larger one stays a
 * note: model APIs refuse images over a few MiB. */
export const MAX_IMAGE_INPUT_BYTES = 5 * 1024 * 1024;

/** Reads one session file version (the turn's `ctx.readFile`). */
export type SessionFileReader = (
  path: string,
  sha256?: string,
) => Promise<SessionFileContent | undefined>;

/** The local path of one session file version, once it is present; undefined
 * when it does not arrive. `FilesRootStore.localPath` from
 * `@5d-tech/agent-core` is one. */
export type LocalFileLookup = (
  path: string,
  sha256?: string,
) => Promise<string | undefined>;

/** The note a model reads for one attached session file. */
export function attachedFileNote(
  reference: string,
  mimeType?: string,
  localPath?: string,
): string {
  const type = mimeType === undefined ? "" : ` (${mimeType})`;
  const at = localPath === undefined ? "" : ` at ${localPath}`;
  return `[Attached file: ${reference}${type}${at}]`;
}

/** The note for a transcript `file` block: a pinned reference to the exact
 * version the prompt named. */
export function transcriptFileNote(
  path: string,
  sha256: string,
  mimeType: string,
): string {
  return attachedFileNote(formatFileReference(path, sha256), mimeType);
}

/** The text notes for the file attachments among prompt content, in order. */
export function attachmentNotes(content: readonly ContentBlock[]): string[] {
  return content.flatMap((block) =>
    block.type === "resource" && block.uri.startsWith(FILE_REFERENCE_SCHEME)
      ? [attachedFileNote(block.uri, block.mimeType)]
      : [],
  );
}

/** The `files:` references in a text, in order: a prompt such as
 * "summarize files:uploads/q3.pdf", or Markdown such as
 * `![](files:renders/a.png)`. The SDK's `findFileReferences` finds them, by
 * the spec's rule for where a reference ends in plain text: punctuation
 * after a reference is not part of it, and `files:` inside a longer word
 * ("myfiles:x") is not a reference. */
export function textFileReferences(text: string): FileReference[] {
  return findFileReferences(text).map(({ path, sha256 }) =>
    sha256 === undefined ? { path } : { path, sha256 },
  );
}

/** One file that prompt content names. */
export type PromptFile = FileReference & {
  /** The `resource` block's `mimeType`, for an attachment that has one. */
  mimeType?: string;
  /** True for a `resource` attachment; false for a reference in text. */
  attached: boolean;
};

/** The files that prompt content names, once each: its `files:`
 * attachments, then the references in its text. */
export function promptFiles(content: readonly ContentBlock[]): PromptFile[] {
  const files = new Map<string, PromptFile>();
  const add = (file: PromptFile) => {
    const key = formatFileReference(file.path, file.sha256);
    if (!files.has(key)) files.set(key, file);
  };
  for (const block of content) {
    if (block.type !== "resource") continue;
    const reference = parseFileReference(block.uri);
    if (reference === undefined) continue;
    const file: PromptFile = { ...reference, attached: true };
    if (block.mimeType !== undefined) file.mimeType = block.mimeType;
    add(file);
  }
  for (const block of content)
    if (block.type === "text")
      for (const reference of textFileReferences(block.text))
        add({ ...reference, attached: false });
  return [...files.values()];
}

/** The facts of one session file version in the session's log now, or
 * undefined when the reference names no file (the turn's `ctx.fileInfo`). */
export type SessionFileLookup = (
  path: string,
  sha256?: string,
) => ResolvedFile | undefined;

/** The model image of one file version, or undefined when it is not an
 * image the model takes, is too large, or cannot be read. */
export function imageInput(
  read: SessionFileContent | undefined,
): ImageContent | undefined {
  if (
    read === undefined ||
    !IMAGE_INPUT_TYPES.has(read.file.mimeType) ||
    read.bytes.byteLength > MAX_IMAGE_INPUT_BYTES
  )
    return undefined;
  return {
    type: "image",
    data: Buffer.from(read.bytes).toString("base64"),
    mimeType: read.file.mimeType,
  };
}

/** The note a model reads for an image it is not given, so that it does not
 * claim to see it: one over `MAX_IMAGE_INPUT_BYTES`, or one whose bytes did
 * not arrive in time. */
export function imageNotShownNote(
  reference: string,
  reason: "too-large" | "missing",
): string {
  return reason === "too-large"
    ? `[Image ${reference} is not shown to you: it is larger than ${MAX_IMAGE_INPUT_BYTES / (1024 * 1024)} MiB]`
    : `[Image ${reference} is not shown to you: its bytes did not arrive in time]`;
}

/** The model images for prompt content, and a note for each image that the
 * model does not get. */
export type PromptImages = { images: ImageContent[]; notes: string[] };

/**
 * The model images for prompt content: each image that it names (as an
 * attachment or in its text), read through `readFile`. With `fileInfo`, a
 * reference that names no file is skipped without a read, and an image's
 * size is checked before its bytes are read. An image that is too large, or
 * whose bytes do not arrive, gets a note instead (`imageNotShownNote`).
 */
export async function promptImages(
  content: readonly ContentBlock[],
  readFile: SessionFileReader,
  fileInfo?: SessionFileLookup,
): Promise<PromptImages> {
  const result: PromptImages = { images: [], notes: [] };
  for (const file of promptFiles(content)) {
    const info = fileInfo?.(file.path, file.sha256);
    if (fileInfo !== undefined && info === undefined) continue;
    const type = info?.mimeType ?? file.mimeType ?? fileTypeFromPath(file.path);
    if (!IMAGE_INPUT_TYPES.has(type)) continue;
    const reference = formatFileReference(file.path, file.sha256);
    if (info !== undefined && info.size > MAX_IMAGE_INPUT_BYTES) {
      result.notes.push(imageNotShownNote(reference, "too-large"));
      continue;
    }
    const read = await readFile(file.path, info?.sha256 ?? file.sha256);
    if (read === undefined) {
      result.notes.push(imageNotShownNote(reference, "missing"));
    } else if (read.bytes.byteLength > MAX_IMAGE_INPUT_BYTES) {
      result.notes.push(imageNotShownNote(reference, "too-large"));
    } else {
      const image = imageInput(read);
      if (image !== undefined) result.images.push(image);
    }
  }
  return result;
}

/**
 * The text notes for prompt content: one per attachment, as
 * `attachmentNotes` gives, and with a `localFile` lookup the local path of
 * each file it names, after the file is present. With `fileInfo`, the wait
 * is for the version that the log names, and a reference in text that names
 * no file gets no note and no wait.
 */
export async function promptFileNotes(
  content: readonly ContentBlock[],
  localFile?: LocalFileLookup,
  fileInfo?: SessionFileLookup,
): Promise<string[]> {
  if (localFile === undefined) return attachmentNotes(content);
  const notes: string[] = [];
  for (const file of promptFiles(content)) {
    const reference = formatFileReference(file.path, file.sha256);
    const info = fileInfo?.(file.path, file.sha256);
    const known = fileInfo === undefined || info !== undefined;
    const local = known
      ? await localFile(file.path, info?.sha256 ?? file.sha256)
      : undefined;
    if (file.attached) {
      notes.push(attachedFileNote(reference, file.mimeType, local));
    } else if (local !== undefined) {
      notes.push(`[File ${reference} is at ${local}]`);
    }
  }
  return notes;
}

/**
 * The prompt and steer echoes of `events`, each with a pinned `resource`
 * attachment added for every image that its text names with a `files:`
 * reference and that does not already have one. Each reference resolves at
 * its echo's position (with `base`, the versions before a cut seed), so a
 * session rebuilt from the log gives the model the same images as the live
 * turn did, which reads references in text too.
 */
export function withTextImageAttachments(
  events: readonly AgentEvent[],
  base: readonly ResolvedFile[] = [],
): AgentEvent[] {
  return events.map((event) => {
    const payload = event.payload;
    if (
      payload.type !== "echoCommand" ||
      (payload.command.type !== "prompt" && payload.command.type !== "steer") ||
      event.sequence === undefined
    )
      return event;
    const content = payload.command.content;
    const attached = new Set(
      content.flatMap((block) => {
        if (block.type !== "resource") return [];
        const reference = parseFileReference(block.uri);
        return reference === undefined ? [] : [reference.path];
      }),
    );
    const added: ContentBlock[] = [];
    for (const block of content) {
      if (block.type !== "text") continue;
      for (const reference of findFileReferences(block.text)) {
        if (attached.has(reference.path)) continue;
        const file = resolveFileReference(
          events,
          event.sequence,
          reference,
          base,
        );
        if (file === null || !IMAGE_INPUT_TYPES.has(file.mimeType)) continue;
        attached.add(file.path);
        added.push(
          fileResource(file.path, {
            sha256: file.sha256,
            mimeType: file.mimeType,
          }),
        );
      }
    }
    if (added.length === 0) return event;
    return {
      ...event,
      payload: {
        ...payload,
        command: { ...payload.command, content: [...content, ...added] },
      },
    };
  });
}

/**
 * The model images of the `file` blocks among transcript blocks, by
 * SHA-256, for a session rebuilt from the log. Each version is read once.
 * With `fileInfo`, a version that is gone, or that is over
 * `MAX_IMAGE_INPUT_BYTES`, is not read.
 */
export async function transcriptImages(
  blocks: readonly TranscriptBlock[],
  readFile: SessionFileReader,
  fileInfo?: SessionFileLookup,
): Promise<Map<string, ImageContent>> {
  const images = new Map<string, ImageContent>();
  for (const block of blocks) {
    if (
      block.type !== "file" ||
      images.has(block.sha256) ||
      !IMAGE_INPUT_TYPES.has(block.mimeType)
    )
      continue;
    if (fileInfo !== undefined) {
      const info = fileInfo(block.path, block.sha256);
      if (info === undefined || info.size > MAX_IMAGE_INPUT_BYTES) continue;
    }
    const image = imageInput(await readFile(block.path, block.sha256));
    if (image !== undefined) images.set(block.sha256, image);
  }
  return images;
}
