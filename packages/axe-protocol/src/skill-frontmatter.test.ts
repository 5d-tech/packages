// Runs the shared SKILL.md frontmatter cases. Another implementation that runs
// the same file reads every SKILL.md the same way.
import { expect, test } from "bun:test";
import fixtures from "../../../vendor/protocols/axe/specs/skill-frontmatter-vectors.json";
import { parseSkillFrontmatter } from "./skill-frontmatter";

for (const fixture of fixtures) {
  test(fixture.name, () => {
    const parsed = parseSkillFrontmatter(fixture.input);
    expect({
      name: parsed.name ?? null,
      description: parsed.description ?? null,
      internal: parsed.internal,
      body: parsed.body,
    }).toEqual(fixture.expected);
  });
}
