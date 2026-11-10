import { expect, test } from "bun:test";
import { TwinSharePlanner } from "../src/accounts/personal-tools/digital-twin/share-plan.ts";
import { TwinResourceAuthority } from "../src/accounts/personal-tools/digital-twin/resource-authority.ts";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("confirmation is bound to current owner, group revision and actual resource evidence", async () => {
  let version = "v1", revision = 1;
  const scope = { plugins: [{ pluginId: "dws", requestedLevel: "write" as const, confirmedLevel: "write" as const }], mcp: [], skills: { items: [], maxLevel: "read" as const }, confirmations: [] };
  const planner = new TwinSharePlanner({ snapshot: () => ({ configRevision: 1, groupRevision: revision, identity: "bound", agentRevision: 1, knowledgeFingerprint: "knowledge-v1" }),
    prepare: async () => ({ scope, proof: version, preview: ["DWS · 写"] }), current: (_owner, _group, proof) => proof === version,
    commit: (_owner, _group, expected, value) => { if (expected !== revision) throw Error("stale"); revision++; return value; }, now: () => 100 });
  const plan = await planner.plan("owner", "group", { plugins: [{ id: "dws", level: "write" }], skills: [], mcp: [] });
  expect(plan.preview).toEqual(["DWS · 写"]);
  await expect(planner.confirm("other", "group", plan.token)).rejects.toThrow();
  version = "v2"; await expect(planner.confirm("owner", "group", plan.token)).rejects.toThrow();
  const fresh = await planner.plan("owner", "group", { plugins: [{ id: "dws", level: "write" }], skills: [], mcp: [] });
  expect(await planner.confirm("owner", "group", fresh.token)).toEqual(scope);
  await expect(planner.confirm("owner", "group", fresh.token)).rejects.toThrow();
});
test("missing server resource evidence denies a nonempty scope while an empty scope remains usable", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-resource-")));
  const control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  try {
    const authority = new TwinResourceAuthority(control, resolvePaths(root), { list: () => [], tools: async () => ({ ok: false, reason: "unknown_server" }) } as never);
    const empty = { plugins: [], mcp: [], confirmations: [], skills: { items: [], maxLevel: "read" as const }, fingerprint: "x" };
    expect(authority.current("owner", empty)).toBe(true);
    expect(authority.current("owner", { ...empty, plugins: [{ pluginId: "dws", confirmedLevel: "read" }] })).toBe(false);
    expect(authority.issue("owner", { ...empty, plugins: [{ pluginId: "dws", confirmedLevel: "read" }] })).toBe("changed");
  } finally { control.close(); rmSync(root, { recursive: true, force: true }); }
});
