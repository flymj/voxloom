import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AERIE_CODING_PACK_ASSETS } from "./coding-pack-assets.ts";

const ASSISTANT_PACK_ID = "voxloom.assistant";
export const ASSISTANT_PACK_DIR = "voxloom.assistant";
export const CODING_PACK_DIR = "aerie.coding";

function writeUtf8(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, "utf8");
}

function materializeAssistantPack(root: string): void {
  mkdirSync(join(root, "prompts"), { recursive: true });
  mkdirSync(join(root, "intent"), { recursive: true });

  writeUtf8(
    join(root, "prompts", "task.md"),
    [
      "# VoxLoom Assistant",
      "",
      "Follow the supplied installation instructions and answer the user's request with the tools this Run exposes.",
      "Keep channel and application identities outside the model context.",
      "A phase may be skipped when it adds nothing to the task.",
      "",
    ].join("\n"),
  );

  const intentPack = JSON.stringify({
    schema_version: "flyclaw.host-intent-pack.v2",
    pack_id: ASSISTANT_PACK_ID,
    version: "1.1.0",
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
  writeUtf8(join(root, "intent", "host-intent-pack.json"), intentPack);

  const digest = `sha256:${createHash("sha256").update(intentPack, "utf8").digest("hex")}`;
  writeUtf8(
    join(root, "pack.yaml"),
    [
      "schema: flyclaw.agent-pack.v1",
      `id: ${ASSISTANT_PACK_ID}`,
      "version: 1.1.0",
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
      "    - understand",
      "    - act",
      "    - verify_if_applicable",
      "evidence: []",
      "evidence_conditions: {}",
      "intent_pack:",
      "  file: intent/host-intent-pack.json",
      "  schema: flyclaw.host-intent-pack.v2",
      `  digest: ${digest}`,
      "",
    ].join("\n"),
  );
}

function materializeCodingPack(root: string): void {
  for (const [relative, source] of Object.entries(AERIE_CODING_PACK_ASSETS)) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, readFileSync(source));
  }
}

export function materializeRuntimePack(root: string): void {
  mkdirSync(root, { recursive: true });
  materializeAssistantPack(join(root, ASSISTANT_PACK_DIR));
  materializeCodingPack(join(root, CODING_PACK_DIR));
  // Discovery stops at a parent that itself contains pack.yaml.
  try {
    unlinkSync(join(root, "pack.yaml"));
  } catch {
    // Older data dirs may already be a pack parent without a root manifest.
  }
}

let processPackRoot: string | null = null;

export function processRuntimePackRoot(): string {
  if (processPackRoot === null) {
    const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-pack-"));
    materializeRuntimePack(root);
    processPackRoot = root;
    process.once("exit", () => {
      rmSync(root, { recursive: true, force: true });
    });
  }
  return processPackRoot;
}
