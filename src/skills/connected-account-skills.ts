import { A1_PROVIDER_SKILL_NAMES, DWS_PROVIDER_SKILL_NAMES } from "./default-provider-skills.ts";

/** Documentation descriptors for supported personal accounts; these never grant a route or capability. */
export interface ConnectedAccountSkillDescriptor {
  readonly provider: "a1" | "dws" | "github";
  readonly label: string;
  readonly cli: "a1" | "dws" | "gh";
  readonly builtinSkill: string;
  readonly referencePath: string;
  readonly providerSkillNames: readonly string[];
  readonly capabilityIds: readonly ("a1" | "acode" | "dws" | "github")[];
}

/** Explicit supported providers, separate from ambient Plugin/Skill inventories and account state. */
export const CONNECTED_ACCOUNT_SKILLS: readonly ConnectedAccountSkillDescriptor[] = [
  {
    provider: "a1", label: "Aone / Code", cli: "a1", builtinSkill: "voxloom-connected-accounts",
    referencePath: "references/a1.md", providerSkillNames: A1_PROVIDER_SKILL_NAMES, capabilityIds: ["a1", "acode"],
  },
  {
    provider: "dws", label: "钉钉 DWS", cli: "dws", builtinSkill: "voxloom-connected-accounts",
    referencePath: "references/dws.md", providerSkillNames: DWS_PROVIDER_SKILL_NAMES, capabilityIds: ["dws"],
  },
  {
    provider: "github", label: "GitHub", cli: "gh", builtinSkill: "voxloom-connected-accounts",
    referencePath: "references/github.md", providerSkillNames: [], capabilityIds: ["github"],
  },
];
