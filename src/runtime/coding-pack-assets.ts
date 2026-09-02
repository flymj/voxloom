// @ts-nocheck -- Bun file imports are resolved by the compiler, not TypeScript.
import completionEvidence from "../../../aerie/agent-packs/aerie.coding/assets/completion-evidence.yaml" with { type: "file" };
import intentCapabilities from "../../../aerie/agent-packs/aerie.coding/assets/intent-capabilities.yaml" with { type: "file" };
import clarificationEval from "../../../aerie/agent-packs/aerie.coding/evals/clarification.yaml" with { type: "file" };
import deliveryEval from "../../../aerie/agent-packs/aerie.coding/evals/delivery.yaml" with { type: "file" };
import noSkillEval from "../../../aerie/agent-packs/aerie.coding/evals/no-skill.yaml" with { type: "file" };
import packagingEval from "../../../aerie/agent-packs/aerie.coding/evals/packaging.yaml" with { type: "file" };
import packManifest from "../../../aerie/agent-packs/aerie.coding/pack.yaml" with { type: "file" };
import taskPrompt from "../../../aerie/agent-packs/aerie.coding/prompts/task.md" with { type: "file" };

export const AERIE_CODING_PACK_ASSETS: Readonly<Record<string, string>> = Object.freeze({
  "assets/completion-evidence.yaml": completionEvidence,
  "assets/intent-capabilities.yaml": intentCapabilities,
  "evals/clarification.yaml": clarificationEval,
  "evals/delivery.yaml": deliveryEval,
  "evals/no-skill.yaml": noSkillEval,
  "evals/packaging.yaml": packagingEval,
  "pack.yaml": packManifest,
  "prompts/task.md": taskPrompt,
});
