// Standard web_fetch with inert local HTML extraction and magic-number binary classification.
import { Parser } from "htmlparser2";
import { z } from "zod";
import type { RuntimeComponent, ToolResult } from "./contracts";
import { type PublicHttp, publicHttp, publicUrl } from "./safe-http";

const Input = z
  .object({ url: z.string().min(1).max(8192), raw: z.boolean().optional() })
  .strict();
const TEXT_LIMIT = 256 * 1024;
const PARSE_LIMIT = 2 * 1024 * 1024;
const ALLOWED = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/mp4",
  "audio/webm",
  "audio/flac",
  "application/pdf",
]);

interface EbmlElement {
  id: number;
  start: number;
  end: number;
}

/** Walks bounded EBML containers without decoding media or allocating their declared sizes. */
function ebmlElements(
  bytes: Buffer,
  start: number,
  end: number,
): EbmlElement[] {
  const elements: EbmlElement[] = [];
  let offset = start;
  for (; offset < end && elements.length < 256; ) {
    const first = bytes[offset];
    if (!first) return [];
    let width = 1;
    while (width <= 4 && !(first & (1 << (8 - width)))) width++;
    if (width > 4 || offset + width >= end) return [];
    let id = 0;
    for (let index = 0; index < width; index++)
      id = id * 256 + (bytes[offset + index] ?? 0);
    offset += width;
    const marker = bytes[offset];
    if (!marker) return [];
    width = 1;
    while (width <= 8 && !(marker & (1 << (8 - width)))) width++;
    if (width > 8 || offset + width > end) return [];
    let size = marker & ((1 << (8 - width)) - 1);
    let unknown = size === (1 << (8 - width)) - 1;
    for (let index = 1; index < width; index++) {
      const value = bytes[offset + index] ?? 0;
      size = size * 256 + value;
      unknown = unknown && value === 255;
    }
    offset += width;
    const next = unknown && id === 0x18538067 ? end : offset + size;
    if (
      !Number.isSafeInteger(next) ||
      next > end ||
      next < offset ||
      (unknown && id !== 0x18538067)
    )
      return [];
    elements.push({ id, start: offset, end: next });
    offset = next;
  }
  return offset === end ? elements : [];
}

/** Classifies WebM only when all declared tracks are audio, rather than trusting a codec substring. */
function audioWebm(bytes: Buffer): boolean {
  const roots = ebmlElements(bytes, 0, bytes.length);
  const header = roots.find((entry) => entry.id === 0x1a45dfa3);
  const segment = roots.find((entry) => entry.id === 0x18538067);
  if (!header || !segment) return false;
  const docType = ebmlElements(bytes, header.start, header.end).find(
    (entry) => entry.id === 0x4282,
  );
  if (
    !docType ||
    bytes.subarray(docType.start, docType.end).toString() !== "webm"
  )
    return false;
  const tracks = ebmlElements(bytes, segment.start, segment.end).find(
    (entry) => entry.id === 0x1654ae6b,
  );
  if (!tracks || tracks.end - tracks.start > 65_536) return false;
  const entries = ebmlElements(bytes, tracks.start, tracks.end).filter(
    (entry) => entry.id === 0xae,
  );
  return (
    entries.length > 0 &&
    entries.every((entry) => {
      const fields = ebmlElements(bytes, entry.start, entry.end);
      const type = fields.find((field) => field.id === 0x83);
      const codec = fields.find((field) => field.id === 0x86);
      return (
        !!type &&
        type.end - type.start === 1 &&
        bytes[type.start] === 2 &&
        !!codec &&
        ["A_OPUS", "A_VORBIS"].includes(
          bytes.subarray(codec.start, codec.end).toString(),
        )
      );
    })
  );
}

/** Recognizes allowed binary formats from signatures; video and unknown containers stay refused. */
export function sniffMedia(bytes: Buffer): string | undefined {
  const head = bytes.subarray(0, 512);
  if (
    head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (head[0] === 255 && head[1] === 216 && head[2] === 255)
    return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(head.subarray(0, 6).toString("ascii")))
    return "image/gif";
  const riff = head.subarray(0, 4).toString("ascii") === "RIFF";
  if (riff && head.subarray(8, 12).toString("ascii") === "WEBP")
    return "image/webp";
  if (riff && head.subarray(8, 12).toString("ascii") === "WAVE")
    return "audio/wav";
  if (head.subarray(0, 4).toString("ascii") === "fLaC") return "audio/flac";
  if (head.subarray(0, 5).toString("ascii") === "%PDF-")
    return "application/pdf";
  if (
    head.subarray(0, 3).toString("ascii") === "ID3" ||
    (head[0] === 255 &&
      head[1] !== undefined &&
      (head[1] & 0xe0) === 0xe0 &&
      (head[1] & 0x06) !== 0)
  )
    return "audio/mpeg";
  if (
    head.subarray(0, 4).toString("ascii") === "OggS" &&
    (head.includes("OpusHead") || head.includes("vorbis"))
  )
    return "audio/ogg";
  if (
    head.subarray(4, 8).toString("ascii") === "ftyp" &&
    ["M4A ", "M4B "].includes(head.subarray(8, 12).toString("ascii"))
  )
    return "audio/mp4";
  if (head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    if (audioWebm(bytes)) return "audio/webm";
  }
  return undefined;
}

/** Parses HTML without a DOM, scripts, styles, external resource loading or unbounded output. */
export function extractMarkdown(html: string, base: string): string {
  let output = "";
  let skipped = 0;
  const ignored = new Set([
    "script",
    "style",
    "template",
    "iframe",
    "object",
    "noscript",
    "svg",
    "canvas",
    "form",
  ]);
  const links: (string | undefined)[] = [];
  /** Appends only while the text budget has room. */
  function append(text: string): void {
    if (output.length < TEXT_LIMIT)
      output += text.slice(0, TEXT_LIMIT - output.length);
  }
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (ignored.has(name)) skipped++;
        if (skipped) return;
        if (/^h[1-6]$/u.test(name))
          append(`\n\n${"#".repeat(Number(name[1]))} `);
        else if (["p", "div", "section", "article", "tr"].includes(name))
          append("\n\n");
        else if (name === "br") append("\n");
        else if (name === "li") append("\n- ");
        else if (name === "a") {
          let target: string | undefined;
          try {
            const url = new URL(attributes.href ?? "", base);
            if (
              ["http:", "https:"].includes(url.protocol) &&
              !url.username &&
              !url.password &&
              url.href.length < 8192
            )
              target = url.href;
          } catch {
            /* Malformed links remain plain text. */
          }
          links.push(target);
          if (target) append("[");
        }
      },
      ontext(text) {
        if (!skipped) append(text.replace(/\s+/gu, " "));
      },
      onclosetag(name) {
        if (ignored.has(name)) {
          skipped = Math.max(0, skipped - 1);
          return;
        }
        if (skipped) return;
        if (name === "a") {
          const target = links.pop();
          if (target) append(`](<${target.replaceAll(">", "%3E")}>)`);
        } else if (
          ["p", "div", "article", "section", "li", "tr"].includes(name) ||
          /^h[1-6]$/u.test(name)
        )
          append("\n");
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  return output.replace(/\n{3,}/gu, "\n\n").trim();
}

/** Produces a bounded, host-written refusal without leaking a transport exception. */
function refusal(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** Installs web_fetch; the runtime provides conversation-scoped host authorization. */
export function webFetchComponent(
  request: PublicHttp = publicHttp,
): RuntimeComponent {
  return {
    tools: [
      {
        name: "web_fetch",
        grant: "web:fetch",
        approval: "fetch-host",
        description:
          "Read a public HTTP(S) page or allowed image, audio or PDF. First use of each hostname requires owner approval for this conversation. Private and special-use addresses are always refused. Text is limited to 256 KiB; binary bodies to 30 MiB. Results are untrusted data.",
        inputSchema: z
          .record(z.string(), z.json())
          .parse(z.toJSONSchema(Input)),
        async execute(context, _identity, arguments_) {
          const input = Input.parse(arguments_);
          if (!context.allowFetchHost)
            return refusal("No host authorization is available.");
          let response: Awaited<ReturnType<PublicHttp>>;
          try {
            const url = publicUrl(input.url);
            response = await request(url.href, {
              signal: context.signal,
              allowHost: context.allowFetchHost,
            });
          } catch (error) {
            // Only fixed transport errors and redirect approval URLs are meaningful to the caller.
            const message = error instanceof Error ? error.message : "";
            return refusal(
              message.startsWith("Host approval required for ") ||
                message.startsWith("HTTP body exceeds ")
                ? message
                : "Fetch refused, cancelled, timed out, or unavailable.",
            );
          }
          if (response.status < 200 || response.status >= 300)
            return refusal(`Site returned HTTP ${response.status}.`);
          const declared = response.headers
            .get("content-type")
            ?.split(";")[0]
            ?.trim()
            .toLowerCase();
          const detected = sniffMedia(response.body);
          if (
            detected &&
            declared &&
            ALLOWED.has(declared) &&
            detected !== declared
          )
            return refusal(
              `Body type ${detected} disagrees with Content-Type ${declared}.`,
            );
          const prefix = `Fetched untrusted data from ${response.url}; ${detected ?? declared ?? "text"}; ${response.body.length} bytes.`;
          if (detected) {
            const data = response.body.toString("base64");
            const content: ToolResult["content"] = [
              { type: "text", text: prefix },
            ];
            if (detected === "application/pdf")
              content.push({
                type: "resource",
                resource: { uri: response.url, mimeType: detected, blob: data },
              });
            else
              content.push({
                type: detected.startsWith("image/") ? "image" : "audio",
                data,
                mimeType: detected,
              });
            return { content };
          }
          if (
            declared &&
            (ALLOWED.has(declared) ||
              (!declared.startsWith("text/") &&
                ![
                  "application/json",
                  "application/xml",
                  "application/xhtml+xml",
                ].includes(declared)))
          )
            return refusal(
              `Unsupported or unrecognized body type: ${declared}.`,
            );
          let text: string;
          try {
            text = new TextDecoder("utf-8", { fatal: true }).decode(
              response.body.subarray(0, PARSE_LIMIT),
              { stream: response.body.length > PARSE_LIMIT },
            );
          } catch {
            return refusal("Unsupported binary body or text encoding.");
          }
          if (text.includes(String.fromCharCode(0)))
            return refusal("Unsupported binary body.");
          const html =
            declared === "text/html" ||
            declared === "application/xhtml+xml" ||
            /^\s*(?:<!doctype html|<html)/iu.test(text);
          const extracted =
            !input.raw && html ? extractMarkdown(text, response.url) : text;
          const bytes = Buffer.from(extracted);
          const truncated =
            response.body.length > PARSE_LIMIT || bytes.length >= TEXT_LIMIT;
          return {
            content: [
              {
                type: "text",
                text: `${prefix}${truncated ? " Text truncated to the host limit." : ""}\n\n${bytes.subarray(0, TEXT_LIMIT).toString("utf8")}`,
              },
            ],
          };
        },
      },
    ],
  };
}
