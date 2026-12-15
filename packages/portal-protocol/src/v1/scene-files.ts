// What a scene host checks before it saves a file that a scene asked it to
// save (`saveFile` on the scene bridge). A scene is untrusted: it supplies
// bytes and a suggested name, and nothing else it says is believed. The host
// decides the type from the bytes, and the host decides the extension from that
// type, so a scene cannot deliver a program under an image's name.
//
// v1 saves five types: PNG, JPEG, MP4, PDF, MP3. Anything else is refused.
//
// A signature is not a proof of harmlessness. A file can match a signature and
// still carry other data after it, or be written to exploit the program that
// opens it. A host MUST therefore decode and re-encode images, which leaves
// a file that the host itself wrote; this module cannot do that, because it has
// no image codec and must run on every client. See portal/specs/Portal.md,
// "Scene host requirements".

/** Largest file a host saves for a scene: 100 MiB. */
export const SCENE_FILE_MAX_BYTES = 104_857_600;
/** Largest image a host decodes to re-encode it: a small file can decode to a
 * very large bitmap. */
export const SCENE_IMAGE_MAX_PIXELS = 50_000_000;
/** Longest base name a host keeps from the scene's suggestion, in characters. */
export const SCENE_FILE_NAME_MAX_LENGTH = 80;
/** The name a host uses when the suggestion has nothing usable in it. */
export const SCENE_FILE_DEFAULT_NAME = "scene-file";

/** A file type a host may save for a scene. */
export interface SceneFileType {
  kind: "png" | "jpeg" | "mp4" | "pdf" | "mp3";
  /** The media type the host gives the saved file. */
  mime: string;
  /** The extension the host gives the saved file, without the dot. */
  extension: string;
}

const PNG: SceneFileType = { kind: "png", mime: "image/png", extension: "png" };
const JPEG: SceneFileType = {
  kind: "jpeg",
  mime: "image/jpeg",
  extension: "jpg",
};
const MP4: SceneFileType = { kind: "mp4", mime: "video/mp4", extension: "mp4" };
const MP3: SceneFileType = {
  kind: "mp3",
  mime: "audio/mpeg",
  extension: "mp3",
};
const PDF: SceneFileType = {
  kind: "pdf",
  mime: "application/pdf",
  extension: "pdf",
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const PDF_END = [0x25, 0x25, 0x45, 0x4f, 0x46]; // %%EOF
/** A PDF reader looks for the end marker in the last kilobyte of the file. */
const PDF_END_WINDOW = 1024;

/** The `ftyp` major brands of an MP4 that holds video. Brands of other ISO
 * base media files (HEIF images, 3GPP, QuickTime) are not MP4 video. */
const MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "dash",
]);

/** Layer III bitrates in kbit/s by bitrate index 1 to 14: MPEG-1, then MPEG-2
 * and MPEG-2.5. Index 0 (free format) and 15 are refused. */
const MP3_BITRATES = [
  [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
] as const;
/** Sample rates in Hz by sample-rate index 0 to 2, for the version bits 3
 * (MPEG-1), 2 (MPEG-2) and 0 (MPEG-2.5). Index 3 is refused. */
const MP3_SAMPLE_RATES = new Map([
  [3, [44100, 48000, 32000]],
  [2, [22050, 24000, 16000]],
  [0, [11025, 12000, 8000]],
]);
const ID3V2_SIGNATURE = [0x49, 0x44, 0x33]; // ID3
const ID3V1_SIGNATURE = [0x54, 0x41, 0x47]; // TAG
const ID3V1_SIZE = 128;

/** True when `bytes` holds `expected` at `offset`. */
function hasBytesAt(
  bytes: Uint8Array,
  offset: number,
  expected: readonly number[],
): boolean {
  if (offset < 0 || offset + expected.length > bytes.length) return false;
  return expected.every((byte, index) => bytes[offset + index] === byte);
}

/** Reads a four-character code, or "" when it is out of range. */
function fourCharacterCode(bytes: Uint8Array, offset: number): string {
  if (offset + 4 > bytes.length) return "";
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

/** One top-level box of an ISO base media file. */
interface MediaBox {
  type: string;
  /** Offset of the first byte after the box. */
  end: number;
}

/**
 * Reads the box that starts at `offset`, or undefined when its size is not
 * possible: smaller than its own header, or past the end of the file. A size of
 * 0 means "to the end of the file"; a size of 1 means a 64-bit size follows.
 */
function mediaBoxAt(bytes: Uint8Array, offset: number): MediaBox | undefined {
  if (offset + 8 > bytes.length) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
  const type = fourCharacterCode(bytes, offset + 4);
  const size32 = view.getUint32(0);
  if (size32 === 0) return { type, end: bytes.length };
  let size = size32;
  let header = 8;
  if (size32 === 1) {
    if (offset + 16 > bytes.length) return undefined;
    // A file of at most 100 MiB has no box whose size needs the high word.
    if (view.getUint32(8) !== 0) return undefined;
    size = view.getUint32(12);
    header = 16;
  }
  const end = offset + size;
  return size < header || end > bytes.length ? undefined : { type, end };
}

/**
 * True when the bytes have the structure of an MP4 video: a first box `ftyp`
 * with a video brand, then top-level boxes that tile the file exactly, with a
 * `moov` box among them. This refuses a file that only starts like an MP4.
 */
function isMp4Video(bytes: Uint8Array): boolean {
  const first = mediaBoxAt(bytes, 0);
  if (first?.type !== "ftyp" || !MP4_BRANDS.has(fourCharacterCode(bytes, 8)))
    return false;
  let offset = first.end;
  let hasMovie = false;
  while (offset < bytes.length) {
    const box = mediaBoxAt(bytes, offset);
    if (!box) return false;
    hasMovie ||= box.type === "moov";
    offset = box.end;
  }
  return hasMovie;
}

/**
 * Returns the offset of the first byte after the ID3v2 tag at the start of the
 * file (0 when there is none), or -1 when a tag starts but is malformed or
 * runs past the file.
 */
function id3v2End(bytes: Uint8Array): number {
  if (!hasBytesAt(bytes, 0, ID3V2_SIGNATURE)) return 0;
  // The size is four syncsafe bytes: 7 bits each, high bit clear.
  const sizeBytes = bytes.subarray(6, 10);
  if (sizeBytes.some((byte) => byte >= 0x80)) return -1;
  const size = sizeBytes.reduce((sum, byte) => sum * 128 + byte, 0);
  const footer = (bytes[5] ?? 0) & 0x10 ? 10 : 0;
  const end = 10 + size + footer;
  return end > bytes.length ? -1 : end;
}

/**
 * Returns the length of the MPEG audio Layer III frame whose header is at
 * `offset`, or 0 when the header is not one: sync bits unset, reserved version
 * or sample rate, another layer, or a bitrate that is free format or 15.
 */
function mp3FrameLength(bytes: Uint8Array, offset: number): number {
  if (offset + 4 > bytes.length) return 0;
  const [b0 = 0, b1 = 0, b2 = 0] = bytes.subarray(offset, offset + 4);
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return 0;
  const version = (b1 >> 3) & 3;
  const sampleRate = MP3_SAMPLE_RATES.get(version)?.[(b2 >> 2) & 3];
  const bitrate = MP3_BITRATES[version === 3 ? 0 : 1][(b2 >> 4) - 1];
  if (((b1 >> 1) & 3) !== 1 || !sampleRate || !bitrate) return 0;
  const padding = (b2 >> 1) & 1;
  return (
    Math.floor(((version === 3 ? 144 : 72) * bitrate * 1000) / sampleRate) +
    padding
  );
}

/** True when Layer III frames tile `bytes` from `start` to `end` exactly, with
 * at least one frame. */
function framesTile(bytes: Uint8Array, start: number, end: number): boolean {
  let offset = start;
  while (offset < end) {
    const length = mp3FrameLength(bytes, offset);
    if (length === 0 || offset + length > end) return false;
    offset += length;
  }
  return offset > start;
}

/**
 * True when the bytes have the structure of an MP3 file: an optional ID3v2
 * tag, then Layer III frames that tile the file exactly, or up to an optional
 * 128-byte ID3v1 block at the end, with at least one frame. The whole file is
 * tried first, because the last frame may hold the bytes `TAG` by chance. This
 * refuses a file that only starts like an MP3.
 */
function isMp3Audio(bytes: Uint8Array): boolean {
  const start = id3v2End(bytes);
  if (start < 0) return false;
  if (framesTile(bytes, start, bytes.length)) return true;
  const tag = bytes.length - ID3V1_SIZE;
  return (
    hasBytesAt(bytes, tag, ID3V1_SIGNATURE) && framesTile(bytes, start, tag)
  );
}

/** True when the bytes start as a PDF and end as one. */
function isPdf(bytes: Uint8Array): boolean {
  if (!hasBytesAt(bytes, 0, PDF_SIGNATURE)) return false;
  const from = Math.max(0, bytes.length - PDF_END_WINDOW);
  for (let offset = bytes.length - PDF_END.length; offset >= from; offset -= 1)
    if (hasBytesAt(bytes, offset, PDF_END)) return true;
  return false;
}

/**
 * Decides the type of a file from its bytes, or returns undefined when it is
 * not one of the types a host saves. The scene's own claim about the type is
 * never an input.
 */
export function sniffSceneFile(bytes: Uint8Array): SceneFileType | undefined {
  if (bytes.length === 0 || bytes.length > SCENE_FILE_MAX_BYTES)
    return undefined;
  if (hasBytesAt(bytes, 0, PNG_SIGNATURE)) return PNG;
  if (hasBytesAt(bytes, 0, JPEG_SIGNATURE)) return JPEG;
  if (isPdf(bytes)) return PDF;
  if (isMp4Video(bytes)) return MP4;
  return isMp3Audio(bytes) ? MP3 : undefined;
}

/** Device names that Windows refuses as a file's base name. */
const RESERVED_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/iu;

/**
 * Builds the name a host saves under: the base name of the scene's suggestion,
 * cleaned, plus the extension of the DETECTED type. Path parts, control and
 * bidirectional-override characters, characters that a file system refuses,
 * every extension the scene wrote, and leading dots are removed, so the saved
 * name cannot hide a second extension or leave the download folder.
 */
export function sceneFileName(suggested: string, type: SceneFileType): string {
  const base = (suggested.split(/[\\/]/u).at(-1) ?? "")
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}<>:"|?*]/gu, "")
    .replace(/\..*$/u, "")
    .trim()
    .slice(0, SCENE_FILE_NAME_MAX_LENGTH)
    .trim();
  const safe = base === "" || RESERVED_NAMES.test(base) ? "" : base;
  return `${safe || SCENE_FILE_DEFAULT_NAME}.${type.extension}`;
}
