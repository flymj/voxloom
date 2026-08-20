import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PACK_ID = "voxloom.assistant";

export function materializeRuntimePack(root: string): void {
  mkdirSync(join(root, "prompts"), { recursive: true });
  mkdirSync(join(root, "intent"), { recursive: true });

  writeFileSync(
    join(root, "prompts", "task.md"),
    [
      "# VoxLoom Assistant",
      "",
      "Follow the supplied installation instructions and answer the user's request.",
      "Keep channel and application identities outside the model context.",
      "",
    ].join("\n"),
    "utf8",
  );

  const intentPack = JSON.stringify({
    schema_version: "flyclaw.host-intent-pack.v2",
    pack_id: PACK_ID,
    version: "1.0.0",
    host_id: "voxloom",
    capability_definitions: [],
    invocation_definitions: [],
    defaults: {},
    degraded_policy: {
      policy_id: "voxloom.degraded",
      version: "1.0.0",
      mode: "clarify",
      allowed_effects: [],
    },
    provenance: {},
  });
  writeFileSync(join(root, "intent", "host-intent-pack.json"), intentPack, "utf8");

  const digest = `sha256:${createHash("sha256").update(intentPack, "utf8").digest("hex")}`;
  writeFileSync(
    join(root, "pack.yaml"),
    [
      "schema: flyclaw.agent-pack.v1",
      `id: ${PACK_ID}`,
      "version: 1.0.0",
      "kind: task",
      "title: VoxLoom Assistant",
      "prompts:",
      "  - id: task-prompt",
      "    file: prompts/task.md",
      "    section: VoxLoom Assistant",
      "compatibility:",
      "  runtime: flyclaw.coding.v3",
      "strategy:",
      "  phases:",
      "    - analyze",
      "    - implement",
      "evidence:",
      "  - tests_pass",
      "evidence_conditions:",
      '  "tool:test-run":',
      "    - tests_pass",
      "intent_pack:",
      "  file: intent/host-intent-pack.json",
      "  schema: flyclaw.host-intent-pack.v2",
      `  digest: ${digest}`,
      "",
    ].join("\n"),
    "utf8",
  );
}
