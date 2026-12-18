// SKILL.md frontmatter, read as a small YAML subset.
//
// The parser reads column-0 `key: value` lines, one nested block under a bare
// `metadata:`, and the block scalars `>`, `>-`, `|`, `|-` for a top-level key.
// A full YAML parser disagrees with authors on ordinary skills (a plain
// `description: Use when: …` is a YAML error; a flow mapping sets `internal`
// only in YAML). The shared cases in `axe/specs/skill-frontmatter-vectors.json` pin
// the behavior, so any other implementation (a harness in another language)
// can run the same cases and read every SKILL.md the same way.

/** The frontmatter keys that are read, untrimmed, plus the body after the block. */
export interface SkillFrontmatter {
  name?: string;
  description?: string;
  /** `metadata.internal: true`: a helper skill that the model is not offered. */
  internal: boolean;
  body: string;
}

/**
 * Splits and parses a SKILL.md document. A document without a closed
 * `---` block has no frontmatter, and its whole text is the body.
 */
export function parseSkillFrontmatter(raw: string): SkillFrontmatter {
  const { frontmatter, body } = splitFrontmatter(raw);
  return { ...parseFrontmatter(frontmatter), body };
}

/** A frontmatter block and the text after it. */
interface SplitDocument {
  frontmatter: string;
  body: string;
}

/** Splits a leading `---`-delimited block from the body. */
function splitFrontmatter(raw: string): SplitDocument {
  const normalized = raw.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---"))
    return { frontmatter: "", body: normalized };
  const afterMarker = normalized.slice(3);
  let rest: string | undefined;
  if (afterMarker.startsWith("\n")) rest = afterMarker.slice(1);
  else {
    const trimmed = afterMarker.replace(/^[ \t]+/, "");
    if (trimmed.startsWith("\n")) rest = trimmed.slice(1);
  }
  if (rest === undefined) return { frontmatter: "", body: normalized };
  const end = rest.indexOf("\n---");
  if (end === -1) return { frontmatter: "", body: normalized };
  const body = rest.slice(end + 4);
  return {
    frontmatter: rest.slice(0, end),
    body: body.startsWith("\n") ? body.slice(1) : body,
  };
}

/** Where the line scan is inside an open `metadata:` block. */
interface MetadataScan {
  open: boolean;
  /** The indent of the block's direct children, learned from its first line. */
  indent: number | undefined;
}

/**
 * Reads `name`, `description` and `metadata.internal`, as `parse_frontmatter`
 * does. An indented line outside `metadata:` is ignored, so a plain value
 * continued on the next line keeps only its first line.
 */
function parseFrontmatter(block: string): Omit<SkillFrontmatter, "body"> {
  const lines = splitLines(block);
  const parsed: Omit<SkillFrontmatter, "body"> = { internal: false };
  const metadata: MetadataScan = { open: false, indent: undefined };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    index += 1;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const indent = line.length - line.replace(/^[ \t]+/, "").length;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (indent > 0) {
      readMetadataChild(parsed, metadata, indent, key, value);
      continue;
    }
    const read = readTopLevelValue(lines, index, value);
    index = read.next;
    metadata.open = key === "metadata" && read.text === "";
    metadata.indent = undefined;
    if (key === "name") parsed.name = read.text;
    else if (key === "description") parsed.description = read.text;
  }
  return parsed;
}

/**
 * Applies one indented line. Only `internal` at the direct-child indent of an
 * open `metadata:` block counts, so `metadata:\n  options:\n    internal:
 * true` sets nothing.
 */
function readMetadataChild(
  parsed: Omit<SkillFrontmatter, "body">,
  metadata: MetadataScan,
  indent: number,
  key: string,
  value: string,
): void {
  if (!metadata.open) return;
  metadata.indent ??= indent;
  if (indent === metadata.indent && key === "internal")
    parsed.internal = stripQuotes(value) === "true";
}

/** Reads a column-0 key's value: a block scalar's following lines, or the unquoted text. */
function readTopLevelValue(
  lines: string[],
  next: number,
  value: string,
): BlockScalarRead {
  const style = blockScalarStyle(value);
  if (style) return readBlockScalar(lines, next, style);
  return { text: stripQuotes(value), next };
}

/** Splits like Rust's `str::lines`: no trailing empty line after a final newline. */
function splitLines(block: string): string[] {
  if (block === "") return [];
  const lines = block.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

interface BlockScalarStyle {
  /** `>` folds lines with single spaces; `|` keeps newlines. */
  folded: boolean;
  /** The `-` chomping indicator: no trailing newline. */
  strip: boolean;
}

/** Recognizes `>`, `>-`, `|`, `|-`; anything else is a plain value. */
function blockScalarStyle(indicator: string): BlockScalarStyle | undefined {
  if (indicator === ">") return { folded: true, strip: false };
  if (indicator === ">-") return { folded: true, strip: true };
  if (indicator === "|") return { folded: false, strip: false };
  if (indicator === "|-") return { folded: false, strip: true };
  return undefined;
}

/** A block scalar's value and the index of the line after it. */
interface BlockScalarRead {
  text: string;
  next: number;
}

/** The index of the first column-0, non-blank line at or after `start`. */
function blockScalarEnd(lines: string[], start: number): number {
  let end = start;
  while (end < lines.length) {
    const line = lines[end] ?? "";
    if (line.trim() !== "" && !/^[ \t]/.test(line)) break;
    end += 1;
  }
  return end;
}

/**
 * Drops trailing blank lines and removes the block's indent, the smallest
 * indent of its non-blank lines; a blank line becomes empty.
 */
function dedentBlock(lines: string[]): string[] {
  const body = [...lines];
  while (body.length > 0 && (body.at(-1) ?? "").trim() === "") body.pop();
  const indents = body
    .filter((line) => line.trim() !== "")
    .map((line) => line.length - line.trimStart().length);
  const indent = indents.length > 0 ? Math.min(...indents) : 0;
  return body.map((line) => (line.trim() === "" ? "" : line.slice(indent)));
}

/** Folds lines with single spaces; an empty line becomes a newline. */
function foldLines(lines: string[]): string {
  let text = "";
  for (const line of lines) {
    if (line === "") text += "\n";
    else {
      if (text !== "" && !text.endsWith("\n")) text += " ";
      text += line.trimEnd();
    }
  }
  return text;
}

/**
 * Reads a block scalar's lines from `start` up to the next column-0 line, as
 * `read_block_scalar` does, then folds or keeps them and applies chomping.
 */
function readBlockScalar(
  lines: string[],
  start: number,
  style: BlockScalarStyle,
): BlockScalarRead {
  const end = blockScalarEnd(lines, start);
  const body = dedentBlock(lines.slice(start, end));
  let text = style.folded ? foldLines(body) : body.join("\n");
  if (!style.strip && text !== "") text += "\n";
  return { text, next: end };
}

/** Removes one pair of matching surrounding quotes. */
function stripQuotes(value: string): string {
  const first = value[0];
  if (
    value.length >= 2 &&
    (first === '"' || first === "'") &&
    value.at(-1) === first
  )
    return value.slice(1, -1);
  return value;
}
