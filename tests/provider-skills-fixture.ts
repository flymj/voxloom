import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PROVIDER_SKILLS_VERSION, DEFAULT_PROVIDER_SKILL_NAMES } from "../src/skills/default-provider-skills.ts";

export function seedDefaultProviderSkills(dataRoot: string): string {
  const bundle = join(dataRoot, "provider-skills", DEFAULT_PROVIDER_SKILLS_VERSION);
  for (const name of DEFAULT_PROVIDER_SKILL_NAMES) {
    mkdirSync(join(bundle, name, "references"), { recursive: true });
    writeFileSync(join(bundle, name, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture ${name}\n---\n# ${name}\n`);
    writeFileSync(join(bundle, name, "references", "guide.md"), `# ${name}\n`);
  }
  return bundle;
}
