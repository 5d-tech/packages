// Renders assistant Markdown into terminal rows for the Ink transcript.
import { styleText } from "node:util";
import { Markdown, type MarkdownTheme } from "@earendil-works/pi-tui";

const theme: MarkdownTheme = {
  heading: (text) => styleText("whiteBright", text),
  link: (text) => styleText("cyan", text),
  linkUrl: (text) => styleText("dim", text),
  code: (text) => styleText("magentaBright", text),
  codeBlock: (text) => styleText("magentaBright", text),
  codeBlockBorder: (text) => styleText("gray", text),
  quote: (text) => styleText("italic", text),
  quoteBorder: (text) => styleText("gray", text),
  hr: (text) => styleText("gray", text),
  listBullet: (text) => styleText("gray", text),
  bold: (text) => styleText("bold", text),
  italic: (text) => styleText("italic", text),
  strikethrough: (text) => styleText("strikethrough", text),
  underline: (text) => styleText("underline", text),
  codeBlockIndent: "│ ",
};

/** Formats sanitized transcript text and removes padding added by the renderer. */
export function renderChatMarkdown(text: string, width: number): string[] {
  return new Markdown(text, 0, 0, theme, undefined, { renderLatex: false })
    .render(width)
    .map((line) => line.trimEnd());
}
