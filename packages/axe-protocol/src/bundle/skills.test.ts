// Bundle skill tests: listing follows the conventional skills roots, and an edit carries
// kept skills byte for byte while dropping only removed ones.
import { expect, test } from "bun:test";
import { type BundleEntry, packBundle } from "./pack";
import { memorySource, readDirectory } from "./reader";
import {
  carriedSkillEntries,
  importedSkillEntries,
  listBundleSkills,
  SKILL_SOURCES_PATH,
  skillSourcesEntry,
} from "./skills";

const encoder = new TextEncoder();

/** A text entry at `path`. */
function text(path: string, content: string): BundleEntry {
  return { path, bytes: encoder.encode(content) };
}

/** Packs `entries` into an in-memory bundle source. */
async function bundle(entries: BundleEntry[]) {
  return memorySource(await packBundle(entries));
}

const source = {
  name: "example",
  description: "Example skill",
  internal: false,
  sourceUrl: "https://github.com/acme/skills/tree/commit/example",
  commit: "a".repeat(40),
  directory: "example",
};

test("lists directory, flat and helper skills in root order with their sources", async () => {
  const skills = await listBundleSkills(
    await bundle([
      text(
        ".agents/skills/example/SKILL.md",
        "---\nname: example\ndescription: Use when: asked\n---\nBody\n",
      ),
      text(
        ".agents/skills/helper/SKILL.md",
        "---\nname: helper\ndescription: Helps\nmetadata:\n  internal: true\n---\n",
      ),
      text("skills/legacy.md", "Just a body, no frontmatter.\n"),
      text("skills/example/SKILL.md", "---\ndescription: Hidden\n---\n"),
      text("skills/empty/SKILL.md", "---\nname: empty\n---\n"),
      text("skills/deep/nested/SKILL.md", "---\nname: deep\n---\nBody\n"),
      ...skillSourcesEntry([source]),
    ]),
  );
  expect(
    skills.map(({ name, description, internal, path, sourceUrl }) => ({
      name,
      description,
      internal,
      path,
      sourceUrl,
    })),
  ).toEqual([
    {
      name: "example",
      description: "Use when: asked",
      internal: false,
      path: ".agents/skills/example",
      sourceUrl: source.sourceUrl,
    },
    {
      name: "helper",
      description: "Helps",
      internal: true,
      path: ".agents/skills/helper",
      sourceUrl: "",
    },
    {
      name: "example",
      description: "Hidden",
      internal: false,
      path: "skills/example",
      sourceUrl: source.sourceUrl,
    },
    {
      name: "legacy",
      description: "",
      internal: false,
      path: "skills/legacy.md",
      sourceUrl: "",
    },
  ]);
});

test("a malformed sources file records no sources and does not fail the listing", async () => {
  const skills = await listBundleSkills(
    await bundle([
      text(".agents/skills/a/SKILL.md", "---\nname: a\ndescription: A\n---\n"),
      text(SKILL_SOURCES_PATH, "not json"),
    ]),
  );
  expect(skills.map((skill) => skill.sourceUrl)).toEqual([""]);
});

test("untrusted sources are dropped and long text is clipped", async () => {
  const skills = await listBundleSkills(
    await bundle([
      text(
        ".agents/skills/a/SKILL.md",
        `---\nname: a\ndescription: ${"x".repeat(5000)}\n---\n`,
      ),
      text(".agents/skills/b/SKILL.md", "---\nname: b\ndescription: B\n---\n"),
      ...skillSourcesEntry([
        { ...source, name: "a", sourceUrl: "javascript:alert(1)" },
        { ...source, name: "b", sourceUrl: "https://evil.example/skills" },
      ]),
    ]),
  );
  expect(skills.map((skill) => skill.sourceUrl)).toEqual(["", ""]);
  expect(skills[0]?.description).toHaveLength(1024);
  expect(skills[0]?.description.endsWith("…")).toBe(true);
});

test("carrying keeps bytes and modes and drops only removed skills", async () => {
  const script = {
    path: ".agents/skills/keep/run.sh",
    bytes: new Uint8Array([0, 255, 42]),
    executable: true,
  };
  const archive = await bundle([
    text(
      ".agents/skills/keep/SKILL.md",
      "---\nname: keep\ndescription: K\n---\n",
    ),
    script,
    text(
      ".agents/skills/drop/SKILL.md",
      "---\nname: drop\ndescription: D\n---\n",
    ),
    text(".agents/skills/drop/notes.md", "notes"),
    text(
      ".agents/skills/dropped-not/SKILL.md",
      "---\nname: other\ndescription: O\n---\n",
    ),
    text("skills/legacy.md", "Body\n"),
    text("SOUL.md", "not a skill file"),
  ]);
  const skills = await listBundleSkills(archive);
  const removed = skills.filter((skill) => skill.name === "drop");
  const carried = await carriedSkillEntries(archive, removed);
  expect(carried.map((entry) => entry.path).sort()).toEqual([
    ".agents/skills/dropped-not/SKILL.md",
    ".agents/skills/keep/SKILL.md",
    ".agents/skills/keep/run.sh",
    "skills/legacy.md",
  ]);
  expect(carried.find((entry) => entry.path === script.path)).toEqual(script);
  const rebuilt = await bundle(carried);
  const mode = (await readDirectory(rebuilt)).entries.find(
    (entry) => entry.path === script.path,
  )?.mode;
  expect(mode).toBe(0o755);
});

test("imported skills pack under their names and refuse unsafe paths", () => {
  const snapshot = {
    ...source,
    files: [
      { path: "SKILL.md", content: "YWJj", executable: false },
      { path: "scripts/run.sh", content: "AP8q", executable: true },
    ],
  };
  expect(importedSkillEntries([snapshot]).map((entry) => entry.path)).toEqual([
    ".agents/skills/example/SKILL.md",
    ".agents/skills/example/scripts/run.sh",
  ]);
  expect(() =>
    importedSkillEntries([
      {
        ...snapshot,
        files: [{ path: "../secret", content: "", executable: false }],
      },
    ]),
  ).toThrow("Unsafe");
  expect(() => importedSkillEntries([{ ...snapshot, name: "a/b" }])).toThrow(
    '"a/b"',
  );
});
