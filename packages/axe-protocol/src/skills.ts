// The skill contract shared by the GitHub importer, agent authoring, and the
// bundle validator: import limits, immutable snapshots, and import metadata policy.
import { z } from "zod";
import { parseSkillFrontmatter } from "./skill-frontmatter";

export const SKILL_LIMITS = {
  skills: 32,
  files: 256,
  fileBytes: 1024 * 1024,
  totalBytes: 8 * 1024 * 1024,
  treeBytes: 8 * 1024 * 1024,
  timeoutMs: 30_000,
  /** Unexpired staged file bytes one user may hold across all imports. */
  stagedBytesPerUser: 32 * 1024 * 1024,
  /** Raw file downloads in flight at once for one import. */
  downloadConcurrency: 8,
};
const SkillFileSchema = z.object({
  path: z.string(),
  content: z.string(),
  executable: z.boolean(),
});
/** Where a skill came from. Empty strings mean the bundle recorded no source. */
export const SkillSourceSchema = z.object({
  name: z.string(),
  description: z.string(),
  /** `metadata.internal`: a helper another skill calls; the model is not offered it. */
  internal: z.boolean(),
  sourceUrl: z.string(),
  commit: z.string(),
  directory: z.string(),
});
export const SkillSnapshotSchema = SkillSourceSchema.extend({
  files: z.array(SkillFileSchema),
});
export type SkillSnapshot = z.infer<typeof SkillSnapshotSchema>;
export type SkillFile = z.infer<typeof SkillFileSchema>;
export type SkillSource = z.infer<typeof SkillSourceSchema>;

/** A safe, user-facing import refusal; upstream response bodies never escape. */
export class SkillImportError extends Error {
  constructor(
    readonly kind: "invalid" | "unavailable" | "limited",
    message: string,
  ) {
    super(message);
    this.name = "SkillImportError";
  }
}

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Reads SKILL.md metadata (see `skill-frontmatter.ts`), then applies the import
 * policy: a lowercase hyphenated name (it becomes a directory name) and a
 * non-empty description. `where` names the skill directory in the message.
 */
export function parseSkillMetadata(text: string, where: string) {
  const frontmatter = parseSkillFrontmatter(text);
  const name = frontmatter.name?.trim() ?? "";
  const description = frontmatter.description?.trim() ?? "";
  if (name.length > 64 || !SKILL_NAME.test(name) || !description)
    throw new SkillImportError(
      "invalid",
      `The skill in "${where || "/"}" needs a lowercase name and a description in SKILL.md.`,
    );
  if (description.length > 4096)
    throw new SkillImportError(
      "invalid",
      `The description of "${name}" is longer than 4096 characters.`,
    );
  return { name, description, internal: frontmatter.internal };
}
