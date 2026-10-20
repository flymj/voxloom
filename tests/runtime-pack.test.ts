import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ASSISTANT_PACK_DIR,
  CODING_PACK_DIR,
  materializeRuntimePack,
} from "../src/runtime/pack.ts";

test("materializes assistant and embedded Aerie coding packs for unified delivery", () => {
  const root = mkdtempSync(join(tmpdir(), "voxloom-runtime-pack-"));
  try {
    writeFileSync(join(root, "pack.yaml"), "legacy-root-pack\n");
    materializeRuntimePack(root);
    expect(existsSync(join(root, "pack.yaml"))).toBe(false);
    const assistant = readFileSync(join(root, ASSISTANT_PACK_DIR, "pack.yaml"), "utf8");
    const coding = readFileSync(join(root, CODING_PACK_DIR, "pack.yaml"), "utf8");
    expect(assistant).toContain("id: voxloom.assistant");
    expect(assistant).toContain("version: 1.1.0");
    expect(assistant).toContain("verify_if_applicable");
    expect(assistant).toContain("evidence_conditions: {}");
    expect(assistant).not.toContain("tests_pass");
    expect(coding).toContain("id: aerie.coding");
    expect(existsSync(join(root, CODING_PACK_DIR, "prompts", "task.md"))).toBe(true);
    expect(existsSync(join(root, CODING_PACK_DIR, "assets", "intent-capabilities.yaml"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
