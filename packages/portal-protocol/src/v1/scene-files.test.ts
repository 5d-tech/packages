// Test vectors for the checks a scene host runs before it saves a file. The
// cases are the attacks the checks exist for: a program under an image's name,
// a file that only starts like a known type, and a name that hides an
// extension or leaves the download folder.

import { expect, test } from "bun:test";
import {
  SCENE_FILE_MAX_BYTES,
  sceneFileName,
  sniffSceneFile,
} from "./scene-files.ts";

const ascii = (text: string): number[] =>
  [...text].map((character) => character.charCodeAt(0));

/** One ISO base media box: a 32-bit size, a type, and a payload. */
function box(type: string, payload: number[] = []): number[] {
  const size = 8 + payload.length;
  return [size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255]
    .concat(ascii(type))
    .concat(payload);
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0, 16];
const PDF = ascii("%PDF-1.7\n1 0 obj\nendobj\ntrailer\n%%EOF\n");
const ftyp = (brand: string) => box("ftyp", ascii(`${brand}\0\0\0\0isom`));
const MP4 = [...ftyp("isom"), ...box("free"), ...box("moov", [1, 2, 3])];

const zeros = (count: number): number[] => new Array<number>(count).fill(0);

/** One MPEG-1 Layer III frame. `header` is the second and third header bytes;
 * the default, 128 kbit/s at 44.1 kHz without padding, is 417 bytes long. */
function mp3Frame(
  header: [number, number] = [0xfb, 0x90],
  length = 417,
): number[] {
  return [0xff, ...header, 0, ...zeros(length - 4)];
}
const MP3 = [...mp3Frame(), ...mp3Frame(), ...mp3Frame()];
/** An ID3v2.3 tag with `size` payload bytes and a syncsafe size field. */
const id3v2 = (size: number, flags = 0): number[] =>
  [...ascii("ID3"), 3, 0, flags, 0, 0, size >> 7, size & 127].concat(
    zeros(size),
  );
const ID3V1 = [...ascii("TAG"), ...zeros(125)];

const sniff = (bytes: number[]) => sniffSceneFile(new Uint8Array(bytes))?.kind;

test("the five types are recognized from their bytes", () => {
  expect(sniffSceneFile(new Uint8Array(PNG))).toEqual({
    kind: "png",
    mime: "image/png",
    extension: "png",
  });
  expect(sniff(JPEG)).toBe("jpeg");
  expect(sniff(PDF)).toBe("pdf");
  expect(sniff(MP4)).toBe("mp4");
  expect(sniff(MP3)).toBe("mp3");
  // A view into a larger buffer is read at its own offset.
  const padded = new Uint8Array([9, 9, 9, ...MP4]);
  expect(sniffSceneFile(padded.subarray(3))?.kind).toBe("mp4");
});

test("a program, a script, and an archive are not savable, whatever they are called", () => {
  const refused = [
    ascii("MZ\x90\0\x03\0\0\0"), // Windows executable
    [0x7f, ...ascii("ELF"), 2, 1, 1, 0], // Linux executable
    [0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1], // macOS executable
    ascii("#!/bin/sh\nrm -rf ~\n"),
    ascii("<!doctype html><script>alert(1)</script>"),
    ascii("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    ascii("PK\x03\x04"),
    ascii("GIF89a"),
    [],
  ];
  for (const bytes of refused) expect(sniff(bytes)).toBeUndefined();
});

test("a signature must be at the first byte", () => {
  expect(sniff([0, ...PNG])).toBeUndefined();
  expect(sniff([...ascii("junk"), ...PDF])).toBeUndefined();
  expect(sniff([...ascii("MZ"), ...JPEG])).toBeUndefined();
  expect(sniff([0, ...MP3])).toBeUndefined();
});

test("a PDF must also end as a PDF, within the last kilobyte", () => {
  expect(sniff(ascii("%PDF-1.7\nno end marker"))).toBeUndefined();
  const tail = ascii(" ".repeat(2000));
  expect(sniff([...PDF, ...tail])).toBeUndefined();
  expect(sniff([...PDF, ...ascii(" ".repeat(500))])).toBe("pdf");
});

test("an MP4 must be a whole box structure with a movie, not a prefix", () => {
  // Starts like an MP4, then is something else.
  expect(
    sniff([...ftyp("isom"), ...ascii("MZ this is a program")]),
  ).toBeUndefined();
  // No movie box.
  expect(sniff([...ftyp("isom"), ...box("free")])).toBeUndefined();
  // A box that claims to be longer than the file, and one shorter than its header.
  expect(
    sniff([...ftyp("isom"), 0, 0, 1, 0, ...ascii("moov")]),
  ).toBeUndefined();
  expect(
    sniff([...ftyp("isom"), 0, 0, 0, 4, ...ascii("moov")]),
  ).toBeUndefined();
  // Other ISO base media files are not MP4 video.
  for (const brand of ["heic", "avif", "qt  ", "3gp4"])
    expect(sniff([...ftyp(brand), ...box("moov")])).toBeUndefined();
  // A final box of size 0 runs to the end of the file; a 64-bit size is read.
  expect(
    sniff([
      ...ftyp("mp42"),
      ...box("moov"),
      0,
      0,
      0,
      0,
      ...ascii("mdat"),
      1,
      2,
    ]),
  ).toBe("mp4");
  const large = [0, 0, 0, 1, ...ascii("moov"), 0, 0, 0, 0, 0, 0, 0, 16];
  expect(sniff([...ftyp("mp42"), ...large])).toBe("mp4");
  expect(
    sniff([
      ...ftyp("mp42"),
      0,
      0,
      0,
      1,
      ...ascii("moov"),
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      16,
    ]),
  ).toBeUndefined();
});

test("a file over the limit is refused before it is read", () => {
  const bytes = new Uint8Array(SCENE_FILE_MAX_BYTES + 1);
  bytes.set(PNG);
  expect(sniffSceneFile(bytes)).toBeUndefined();
});

test("the saved name takes its extension from the detected type only", () => {
  const png = { kind: "png", mime: "image/png", extension: "png" } as const;
  const cases: [string, string][] = [
    ["sunset", "sunset.png"],
    ["sunset.png", "sunset.png"],
    ["invoice.pdf.exe", "invoice.png"],
    ["../../etc/passwd", "passwd.png"],
    ["C:\\Users\\me\\run.bat", "run.png"],
    [".bashrc", "scene-file.png"],
    ["", "scene-file.png"],
    ["   ", "scene-file.png"],
    ["CON", "scene-file.png"],
    ["nul.txt", "scene-file.png"],
    ['a<b>c:d"e|f?g*h', "abcdefgh.png"],
    // A right-to-left override would show "gnp.exe" as "exe.png".
    ["photo\u202Egnp.exe", "photognp.png"],
    ["line\nbreak\u0000", "linebreak.png"],
    ["x".repeat(300), `${"x".repeat(80)}.png`],
  ];
  for (const [suggested, saved] of cases)
    expect(sceneFileName(suggested, png)).toBe(saved);
});

test("an MP3 must be frames that tile the whole file, not a prefix", () => {
  // Starts like an MP3, then is something else.
  expect(
    sniff([...mp3Frame(), ...ascii("MZ this is a program")]),
  ).toBeUndefined();
  // A sync word alone, a short last frame, and a byte between or after frames.
  expect(sniff([0xff, 0xfb, 0x90, 0x00])).toBeUndefined();
  expect(sniff(MP3.slice(0, -1))).toBeUndefined();
  expect(sniff([...mp3Frame(), 0, ...mp3Frame()])).toBeUndefined();
  expect(sniff([...MP3, 0])).toBeUndefined();
  // Layer II, Layer I, a reserved version, a free-format bitrate, bitrate
  // index 15, a reserved sample rate, and a missing sync bit.
  const headers: [number, number][] = [
    [0xfd, 0x90],
    [0xff, 0x90],
    [0xe3, 0x90],
    [0xfb, 0x00],
    [0xfb, 0xf0],
    [0xfb, 0x9c],
    [0xdb, 0x90],
  ];
  for (const header of headers)
    expect(sniff([...mp3Frame(header), ...MP3])).toBeUndefined();
  // An ID3v2 tag with no frame after it, one longer than the file, one whose
  // size is not syncsafe (read as plain bytes, it would fit), and one whose
  // footer flag has no footer.
  expect(sniff(id3v2(10))).toBeUndefined();
  expect(sniff(id3v2(10).slice(0, 15))).toBeUndefined();
  const plainSize = [...ascii("ID3"), 3, 0, 0, 0, 0, 0, 0x80];
  expect(sniff([...plainSize, ...zeros(128), ...MP3])).toBeUndefined();
  expect(sniff([...id3v2(4, 0x10), ...MP3])).toBeUndefined();
  // An ID3v1 block that cuts into a frame, and frames after one.
  expect(sniff([...MP3.slice(0, -100), ...ID3V1])).toBeUndefined();
  expect(sniff([...mp3Frame(), ...ID3V1, ...mp3Frame()])).toBeUndefined();
  // A JPEG also starts with a sync word; it stays a JPEG.
  expect(sniff([0xff, 0xd8, 0xff, ...MP3])).toBe("jpeg");
  // Tags at either end; ID3v2 with a footer adds 10 bytes.
  expect(sniff([...id3v2(300), ...MP3, ...ID3V1])).toBe("mp3");
  expect(sniff([...id3v2(20, 0x10), ...zeros(10), ...MP3])).toBe("mp3");
  // Padding adds a byte, and MPEG-2 frames use 72 in place of 144:
  // 72 * 64000 / 22050 is 208 bytes.
  expect(sniff([...mp3Frame([0xfb, 0x92], 418), ...MP3])).toBe("mp3");
  expect(
    sniff([...mp3Frame([0xf3, 0x80], 208), ...mp3Frame([0xf3, 0x80], 208)]),
  ).toBe("mp3");
  // A last frame that holds "TAG" 128 bytes before the end is still a frame.
  const last = mp3Frame();
  last.splice(last.length - 128, 3, ...ascii("TAG"));
  expect(sniff([...mp3Frame(), ...last])).toBe("mp3");
});
