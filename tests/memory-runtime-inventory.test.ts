import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryPort } from "@aerie/agent-core";

import { runCli } from "../src/cli.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { inspectRuntimeNativeMemory } from "../src/runtime/runtime-memory-inventory.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

const PRINCIPAL = "inventory-principal-secretive";
const MARKER = "INVENTORY_CONTENT_MARKER_COPPERFALCON";

async function seedNativeMemory(runtimeDataDir: string): Promise<void> {
  const port = memoryPort.resolveMemoryPort({ root: join(runtimeDataDir, "memory") });
  const principal = { kind: "principal" as const, principalId: PRINCIPAL };
  const kept = await port.write(principal, { kind: "fact", status: "active", content: `${MARKER} principal` });
  await port.write({ ...principal, kind: "profile", profileId: "plan" }, {
    kind: "fact",
    status: "active",
    content: `${MARKER} profile`,
  });
  await port.write({ ...principal, kind: "session", sessionId: "inventory-session" }, {
    kind: "fact",
    status: "proposed",
    content: `${MARKER} session`,
  });
  const forgotten = await port.write(principal, { kind: "fact", status: "active", content: `${MARKER} forgotten` });
  await port.forget(principal, forgotten.id);
  expect(kept.id).not.toBe(forgotten.id);
}

test("M1R R3 inventory reports absent storage without creating it", () => {
  const root = tempRoot("voxloom-runtime-inventory-absent-");
  const runtimeDataDir = join(root, "runtime");

  expect(inspectRuntimeNativeMemory(runtimeDataDir)).toEqual({
    status: "absent",
    records: 0,
    byScopeKind: {},
    byStatus: {},
    legacyFiles: [],
  });
  expect(existsSync(join(runtimeDataDir, "memory"))).toBe(false);
});

test("M1R R3 inventory counts native records by scope kind and status without content or identities", async () => {
  const root = tempRoot("voxloom-runtime-inventory-");
  const runtimeDataDir = join(root, "runtime");
  await seedNativeMemory(runtimeDataDir);
  writeFileSync(join(runtimeDataDir, "memory", "items.json"), JSON.stringify([{ content: MARKER }]));

  const inventory = inspectRuntimeNativeMemory(runtimeDataDir);

  expect(inventory).toEqual({
    status: "present",
    records: 4,
    byScopeKind: { principal: 2, profile: 1, session: 1 },
    byStatus: { active: 2, proposed: 1, tombstoned: 1 },
    legacyFiles: ["items.json"],
  });
  const serialized = JSON.stringify(inventory);
  expect(serialized).not.toContain(MARKER);
  expect(serialized).not.toContain(PRINCIPAL);
  expect(serialized).not.toContain("inventory-session");
});

test("M1R R3 inventory reports a corrupt store as unreadable without echoing its bytes", () => {
  const root = tempRoot("voxloom-runtime-inventory-corrupt-");
  const runtimeDataDir = join(root, "runtime");
  mkdirSync(join(runtimeDataDir, "memory"), { recursive: true });
  writeFileSync(join(runtimeDataDir, "memory", "memory.sqlite3"), `not a database ${MARKER}`);

  const inventory = inspectRuntimeNativeMemory(runtimeDataDir);

  expect(inventory.status).toBe("unreadable");
  expect(inventory.records).toBe(0);
  expect(JSON.stringify(inventory)).not.toContain(MARKER);
});

test("M1R R3 plain doctor reports existing Runtime native memory counts only", async () => {
  const dataDir = tempRoot("voxloom-doctor-runtime-memory-");
  const paths = resolvePaths(dataDir);
  await seedNativeMemory(paths.runtimeDataDir);

  const result = await runCli(["--data-dir", dataDir, "doctor", "--json"]);
  const report = JSON.parse(result.stdout);

  expect(report.runtimeNativeMemory).toEqual({
    status: "present",
    records: 4,
    byScopeKind: { principal: 2, profile: 1, session: 1 },
    byStatus: { active: 2, proposed: 1, tombstoned: 1 },
    legacyFiles: [],
  });
  expect(result.stdout).not.toContain(MARKER);
  expect(result.stdout).not.toContain(PRINCIPAL);
  // Reporting is not cleanup: the pre-isolation rows remain for the owner to decide.
  expect(inspectRuntimeNativeMemory(paths.runtimeDataDir).records).toBe(4);
}, 60_000);
