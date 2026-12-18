// Skill files inside `.axe` bundles: listing them for the edit form, carrying
// them byte for byte into a rebuilt bundle, and packing new imports.
//
// Skills live under the conventional roots in `BUNDLE_SKILLS_ROOTS`
// (`.agents/skills`, then `skills`). This module lists and carries exactly
// those roots. It never parses a
// skill in order to write it back: a kept skill's entries are copied verbatim
// (bytes and mode), so helper skills, legacy flat skills and files that no
// parser understands all survive an edit unchanged.
import { z } from "zod";
import { parseSkillFrontmatter } from "../skill-frontmatter";
import {
  SKILL_LIMITS,
  SkillImportError,
  type SkillSnapshot,
  type SkillSource,
  SkillSourceSchema,
} from "../skills";
import type { BundleEntry } from "./pack";
import {
  isPathSafe,
  type RandomAccessSource,
  readDirectory,
  readEntryData,
  ZIP_ENTRY_MODE_EXECUTABLE,
  type ZipEntry,
} from "./reader";

export const SKILL_SOURCES_PATH = ".agents/skill-sources.json";

/** The conventional skills roots inside a bundle, in precedence order. */
export const BUNDLE_SKILLS_ROOTS = [".agents/skills", "skills"] as const;

/** Bounds for reading an existing bundle's skills; far above what an import can add. */
const BUNDLE_SKILL_LIMITS = {
  documents: 128,
  documentBytes: 1024 * 1024,
  carriedEntries: 4096,
  carriedBytes: 64 * 1024 * 1024,
};

/**
 * Field limits for a listed skill. Bundle text is untrusted and a document
 * can be 1 MiB, so the listing (sent by the validator, stored per release,
 * shown in the edit form) keeps only a bounded summary. Skill files are never
 * rewritten from it.
 */
const LISTING_LIMITS = {
  name: 128,
  description: 1024,
  path: 512,
  sourceUrl: 2048,
};

/**
 * One skill document found in a bundle's default roots. `path` is the skill
 * directory (`.agents/skills/x`) or the flat file (`skills/x.md`); it is what
 * a removal deletes. Source fields are empty when the bundle recorded none.
 */
export const BundleSkillSchema = z.object({
  name: z.string().max(LISTING_LIMITS.name),
  description: z.string().max(LISTING_LIMITS.description),
  internal: z.boolean(),
  path: z.string().max(LISTING_LIMITS.path),
  sourceUrl: z.string().max(LISTING_LIMITS.sourceUrl),
  commit: z.string().max(40),
  directory: z.string().max(LISTING_LIMITS.path),
});
export type BundleSkill = z.infer<typeof BundleSkillSchema>;

/** A skill document candidate and the name it falls back to (its file or directory name). */
interface SkillDocument {
  entry: ZipEntry;
  path: string;
  fallbackName: string;
}

/**
 * Finds the skill documents directly under one root: a
 * `<root>/<name>/SKILL.md` directory skill or a flat `<root>/<name>.md`.
 */
function skillDocuments(entries: ZipEntry[], root: string): SkillDocument[] {
  const documents: SkillDocument[] = [];
  for (const entry of entries) {
    if (!entry.path.startsWith(`${root}/`)) continue;
    const parts = entry.path.slice(root.length + 1).split("/");
    const [first, second] = parts;
    if (!first) continue;
    if (parts.length === 2 && second === "SKILL.md")
      documents.push({ entry, path: `${root}/${first}`, fallbackName: first });
    else if (parts.length === 1 && first.endsWith(".md"))
      documents.push({
        entry,
        path: entry.path,
        fallbackName: first.slice(0, -".md".length),
      });
  }
  return documents;
}

/** Reads the recorded import sources; a missing or malformed file records none. */
async function readSkillSources(
  source: RandomAccessSource,
  entries: ZipEntry[],
): Promise<SkillSource[]> {
  const entry = entries.find((item) => item.path === SKILL_SOURCES_PATH);
  if (!entry || entry.uncompressedSize > BUNDLE_SKILL_LIMITS.documentBytes)
    return [];
  const parsed = z
    .array(SkillSourceSchema.partial({ internal: true }))
    .safeParse(
      JSON.parse(new TextDecoder().decode(await readEntryData(source, entry))),
    );
  if (!parsed.success) return [];
  return parsed.data.map((item) => ({
    ...item,
    internal: item.internal ?? false,
  }));
}

/** Reads the recorded sources, treating an unreadable file as recording none. */
async function readSkillSourcesOrNone(
  source: RandomAccessSource,
  entries: ZipEntry[],
): Promise<SkillSource[]> {
  try {
    return await readSkillSources(source, entries);
  } catch {
    return [];
  }
}

/** Decodes a skill document as UTF-8, or `undefined` when it is not a usable skill. */
async function readSkillText(
  source: RandomAccessSource,
  document: SkillDocument,
): Promise<string | undefined> {
  if (document.entry.uncompressedSize > BUNDLE_SKILL_LIMITS.documentBytes)
    return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      await readEntryData(source, document.entry),
    );
  } catch {
    return undefined;
  }
}

/**
 * Reads one skill document into its listing, or `undefined` when it is not
 * a usable skill (not UTF-8, or no body and no description).
 */
async function readBundleSkill(
  source: RandomAccessSource,
  document: SkillDocument,
  sources: SkillSource[],
): Promise<BundleSkill | undefined> {
  const text = await readSkillText(source, document);
  if (text === undefined) return undefined;
  const frontmatter = parseSkillFrontmatter(text);
  const description = frontmatter.description?.trim() ?? "";
  if (!description && !frontmatter.body.trim()) return undefined;
  if (document.path.length > LISTING_LIMITS.path) return undefined;
  const name = clip(
    frontmatter.name?.trim() || document.fallbackName,
    LISTING_LIMITS.name,
  );
  const origin = sources.find((item) => item.name === name);
  return {
    name,
    description: clip(description, LISTING_LIMITS.description),
    internal: frontmatter.internal,
    path: document.path,
    ...trustedOrigin(origin),
  };
}

/** Shortens `text` to at most `limit` characters, marking the cut. */
function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

/**
 * Keeps a recorded source only when it is a github.com HTTPS link at a full
 * commit SHA, the shape the importer writes. The sources file is bundle
 * content, so anything else (a `javascript:` link, another host) is dropped.
 */
function trustedOrigin(
  origin: SkillSource | undefined,
): Pick<BundleSkill, "sourceUrl" | "commit" | "directory"> {
  const none = { sourceUrl: "", commit: "", directory: "" };
  if (!origin || !/^[0-9a-f]{40}$/.test(origin.commit)) return none;
  if (
    origin.sourceUrl.length > LISTING_LIMITS.sourceUrl ||
    origin.directory.length > LISTING_LIMITS.path
  )
    return none;
  try {
    const url = new URL(origin.sourceUrl);
    if (url.protocol !== "https:" || url.hostname !== "github.com") return none;
  } catch {
    return none;
  }
  return {
    sourceUrl: origin.sourceUrl,
    commit: origin.commit,
    directory: origin.directory,
  };
}

/**
 * Lists every skill in the conventional roots, in root
 * order, including internal helpers and names hidden by an earlier root. A
 * document that is not UTF-8, or that has no body and no description, is
 * skipped. Reads only the SKILL.md documents.
 */
export async function listBundleSkills(
  source: RandomAccessSource,
): Promise<BundleSkill[]> {
  const { entries } = await readDirectory(source);
  const sources = await readSkillSourcesOrNone(source, entries);
  const skills: BundleSkill[] = [];
  for (const root of BUNDLE_SKILLS_ROOTS) {
    const documents = skillDocuments(entries, root);
    if (skills.length + documents.length > BUNDLE_SKILL_LIMITS.documents)
      throw new SkillImportError("invalid", "This agent has too many skills.");
    const inRoot: BundleSkill[] = [];
    for (const document of documents) {
      const skill = await readBundleSkill(source, document, sources);
      if (skill) inRoot.push(skill);
    }
    skills.push(...inRoot.sort(compareInRoot));
  }
  return skills;
}

/**
 * Orders skills inside one root: by name, then a flat file
 * before a directory, so a name collision resolves the same way every time.
 */
function compareInRoot(left: BundleSkill, right: BundleSkill): number {
  if (left.name !== right.name) return left.name < right.name ? -1 : 1;
  const leftFlat = left.path.endsWith(".md");
  const rightFlat = right.path.endsWith(".md");
  if (leftFlat !== rightFlat) return leftFlat ? -1 : 1;
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

/** True when `path` is inside the default roots and belongs to none of the removed skills. */
function isCarried(path: string, removed: readonly BundleSkill[]): boolean {
  const inRoot = BUNDLE_SKILLS_ROOTS.some((root) =>
    path.startsWith(`${root}/`),
  );
  return (
    inRoot &&
    !removed.some(
      (skill) => path === skill.path || path.startsWith(`${skill.path}/`),
    )
  );
}

/**
 * Copies every entry under the default skill roots into the rebuilt bundle,
 * except the entries of `removed` skills. Bytes and the executable mode are
 * kept exactly; nothing is parsed.
 */
export async function carriedSkillEntries(
  source: RandomAccessSource,
  removed: readonly BundleSkill[],
): Promise<BundleEntry[]> {
  const { entries } = await readDirectory(source);
  const carried = entries.filter(
    (entry) => !entry.path.endsWith("/") && isCarried(entry.path, removed),
  );
  const total = carried.reduce((sum, entry) => sum + entry.uncompressedSize, 0);
  if (
    carried.length > BUNDLE_SKILL_LIMITS.carriedEntries ||
    total > BUNDLE_SKILL_LIMITS.carriedBytes
  )
    throw new SkillImportError(
      "invalid",
      "This agent's skill files are too large to edit on the web.",
    );
  const result: BundleEntry[] = [];
  for (const entry of carried)
    result.push({
      path: entry.path,
      bytes: await readEntryData(source, entry),
      executable: entry.mode === ZIP_ENTRY_MODE_EXECUTABLE,
    });
  return result;
}

/** Rejects names that cannot form one safe bundle directory. */
function assertBundleSkillName(name: string): void {
  if (
    name === "." ||
    !isPathSafe(name) ||
    name.includes("/") ||
    name.includes("\\") ||
    name.length > 64
  )
    throw new SkillImportError(
      "invalid",
      `The skill name "${name}" cannot be used as a bundle directory.`,
    );
}

/** Packs imported snapshots under `.agents/skills/<name>/` within the import limits. */
export function importedSkillEntries(
  skills: readonly SkillSnapshot[],
): BundleEntry[] {
  if (skills.length > SKILL_LIMITS.skills)
    throw new SkillImportError("invalid", "Add at most 32 skills at once.");
  const entries: BundleEntry[] = [];
  let size = 0;
  for (const skill of skills) {
    assertBundleSkillName(skill.name);
    for (const file of skill.files) {
      if (!isPathSafe(file.path) || file.path.includes("\\"))
        throw new SkillImportError("invalid", "Unsafe skill file path.");
      const bytes = Buffer.from(file.content, "base64");
      size += bytes.length;
      if (
        bytes.length > SKILL_LIMITS.fileBytes ||
        size > SKILL_LIMITS.totalBytes ||
        entries.length >= SKILL_LIMITS.files
      )
        throw new SkillImportError(
          "invalid",
          "The added skills exceed 256 files or 8 MiB.",
        );
      entries.push({
        path: `.agents/skills/${skill.name}/${file.path}`,
        bytes,
        executable: file.executable,
      });
    }
  }
  return entries;
}

/** The provenance file recording where each imported skill came from, or none when empty. */
export function skillSourcesEntry(
  sources: readonly SkillSource[],
): BundleEntry[] {
  if (sources.length === 0) return [];
  return [
    {
      path: SKILL_SOURCES_PATH,
      bytes: new TextEncoder().encode(
        JSON.stringify(
          sources.map((item) => ({
            name: item.name,
            description: item.description,
            internal: item.internal,
            sourceUrl: item.sourceUrl,
            commit: item.commit,
            directory: item.directory,
          })),
        ),
      ),
    },
  ];
}
