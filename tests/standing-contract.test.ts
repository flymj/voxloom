// The cross-repo standing-approval contract (design D5): VoxLoom's boundary accepts and emits the exact canonical Flybots shapes.
// Flybots reaches the three control tools through the generic catalog-invoke door (`createChange` / POST /changes) with
// set {ownerAccountId, agentId, toolClass, ttlSeconds?}, revoke {approvalId}, list {} expecting {approvals: [...]}.
// This file pins that contract against the real catalog, the real MCP executor and the real service door.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { STANDING_ELIGIBLE_TOOLS } from "../src/accounts/personal-tools/standing-approvals.ts";
import { CONTROL_TOOLS, type ControlPrincipal } from "../src/control/catalog.ts";
import { executeControlTool, type ControlContext } from "../src/control/execute.ts";

const USER = "owner-1", AGENT = "agent-1";
const NOW = 1_700_000_000_000;
const cleanups: Array<() => void> = [];
afterEach(() => { setSystemTime(); for (const cleanup of cleanups.splice(0).reverse()) { try { cleanup(); } catch { /* best effort */ } } });

function serviceFixture(): PersonalToolsService {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "standing-contract-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, resolveAgent: () => null });
  cleanups.push(() => service.close());
  return service;
}

const caller: ControlPrincipal = { userId: USER, displayName: "Owner", preset: "management", channel: "app" };
const context = (service: PersonalToolsService, userId = USER): ControlContext => ({
  principal: { userId, displayName: "Owner", preset: "management", channel: "app" },
  service,
  agents: { list: () => [], get: () => ({ name: "助手" }) },
}) as unknown as ControlContext;

/** The exact argument object Flybots' main process sends for `set_standing_approval` (ipc-handlers.ts createStanding). */
const flybotsSetArgs = { ownerAccountId: USER, agentId: AGENT, toolClass: "update_config", ttlSeconds: 3600 };
/** The exact row shape Flybots' standingRowsOf reads from `list_standing_approvals`. */
const CANONICAL_KEYS = ["approvalId", "ownerAccountId", "agentId", "agentName", "toolClass", "label", "createdAt", "expiresAt", "revokedAt", "sourceApprovalId"];

const specOf = (name: string) => CONTROL_TOOLS.find(tool => tool.name === name)!;

describe("the catalog declares the canonical Flybots argument shapes", () => {
  test("set takes ownerAccountId?/agentId/toolClass/ttlSeconds; the enum is exactly the eligible classes", () => {
    const schema = specOf("set_standing_approval").inputSchema;
    expect(schema.required).toEqual(["agentId", "toolClass"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual(["agentId", "ownerAccountId", "toolClass", "ttlSeconds"]);
    expect((schema.properties.toolClass as { enum: string[] }).enum.slice().sort()).toEqual([...STANDING_ELIGIBLE_TOOLS].sort());
    expect(schema.properties.ttlSeconds).toMatchObject({ type: ["integer", "null"], minimum: 1 });
    // The old internal names are gone from the boundary (a clean switch, not aliases).
    expect(schema.properties.tool).toBeUndefined();
    expect(schema.properties.ttlMs).toBeUndefined();
  });
  test("revoke takes approvalId; list takes nothing", () => {
    const revoke = specOf("revoke_standing_approval").inputSchema;
    expect(revoke.required).toEqual(["approvalId"]);
    expect(revoke.additionalProperties).toBe(false);
    expect(revoke.properties.standingId).toBeUndefined();
    expect(specOf("list_standing_approvals").inputSchema.properties).toEqual({});
  });
});

describe("the MCP executor accepts the exact Flybots args and emits the exact Flybots result", () => {
  test("set_standing_approval accepts the Flybots arg object; ttlSeconds maps to epoch-ms expiry (x1000)", async () => {
    setSystemTime(new Date(NOW));
    const service = serviceFixture();
    const outcome = await executeControlTool("set_standing_approval", { ...flybotsSetArgs }, context(service));
    expect(outcome.isError).toBe(false);
    const approval = (outcome.payload as { approval: Record<string, unknown> }).approval;
    expect(Object.keys(approval).sort()).toEqual(CANONICAL_KEYS.slice().sort());
    expect(approval).toMatchObject({ ownerAccountId: USER, agentId: AGENT, toolClass: "update_config", createdAt: NOW, expiresAt: NOW + 3_600_000, revokedAt: null, sourceApprovalId: null });
    expect(typeof approval.approvalId).toBe("string");
    expect(typeof approval.label).toBe("string");
    // The internal grant really exists and matches the scope.
    expect(service.standingMatch(USER, USER, AGENT, "update_config")).not.toBeNull();
  });

  test("list_standing_approvals returns {approvals:[canonical rows]}; approvalId is the internal standingId, toolClass the internal tool", async () => {
    setSystemTime(new Date(NOW));
    const service = serviceFixture();
    const internal = service.setStandingApproval(USER, { agentId: AGENT, tool: "remember" });
    const outcome = await executeControlTool("list_standing_approvals", {}, context(service));
    expect(outcome.isError).toBe(false);
    const payload = outcome.payload as { approvals: Array<Record<string, unknown>> };
    expect(Object.keys(payload)).toEqual(["approvals"]);
    expect(payload.approvals).toHaveLength(1);
    expect(Object.keys(payload.approvals[0]!).sort()).toEqual(CANONICAL_KEYS.slice().sort());
    expect(payload.approvals[0]).toMatchObject({ approvalId: internal.standingId, ownerAccountId: USER, agentId: AGENT, toolClass: "remember", label: internal.label, createdAt: NOW, expiresAt: null, revokedAt: null, sourceApprovalId: null });
  });

  test("revoke_standing_approval takes {approvalId} and stops the grant matching immediately", async () => {
    const service = serviceFixture();
    const internal = service.setStandingApproval(USER, { agentId: AGENT, tool: "remember" });
    const outcome = await executeControlTool("revoke_standing_approval", { approvalId: internal.standingId }, context(service));
    expect(outcome.isError).toBe(false);
    expect(service.standingMatch(USER, USER, AGENT, "remember")).toBeNull();
    const listed = await executeControlTool("list_standing_approvals", {}, context(service));
    expect((listed.payload as { approvals: Array<{ revokedAt: number | null }> }).approvals[0]!.revokedAt).not.toBeNull();
    // Unknown id and the old {standingId} shape are refused, never silently applied.
    expect((await executeControlTool("revoke_standing_approval", { approvalId: "nope" }, context(service))).isError).toBe(true);
    expect((await executeControlTool("revoke_standing_approval", { standingId: internal.standingId }, context(service))).isError).toBe(true);
  });

  test("fail closed: another owner's account, an ineligible class, the old shape and bad TTLs are refused and create nothing", async () => {
    const service = serviceFixture();
    const foreign = await executeControlTool("set_standing_approval", { ...flybotsSetArgs, ownerAccountId: "someone-else" }, context(service));
    expect(foreign.isError).toBe(true);
    expect((foreign.payload as { code: string }).code).toBe("forbidden");
    const destructive = await executeControlTool("set_standing_approval", { agentId: AGENT, toolClass: "delete_agent" }, context(service));
    expect((destructive.payload as { code: string }).code).toBe("invalid_arguments");
    const oldShape = await executeControlTool("set_standing_approval", { agentId: AGENT, tool: "update_config", ttlMs: 60_000 }, context(service));
    expect((oldShape.payload as { code: string }).code).toBe("invalid_arguments");
    for (const ttlSeconds of [0, -5, 1.5, "60"]) {
      const bad = await executeControlTool("set_standing_approval", { agentId: AGENT, toolClass: "update_config", ttlSeconds }, context(service));
      expect((bad.payload as { code: string }).code).toBe("invalid_arguments");
    }
    expect(service.standingApprovals(USER)).toEqual([]);
    // A usage preset never reaches the standing tools.
    const usage = { ...context(service), principal: { userId: USER, displayName: "Owner", preset: "usage", channel: "app" } } as unknown as ControlContext;
    expect((await executeControlTool("list_standing_approvals", {}, usage)).isError).toBe(true);
  });

  test("ttlSeconds omitted keeps the current expiry; null clears it (Flybots standingSetTtl)", async () => {
    setSystemTime(new Date(NOW));
    const service = serviceFixture();
    await executeControlTool("set_standing_approval", { ...flybotsSetArgs }, context(service));
    const kept = await executeControlTool("set_standing_approval", { ownerAccountId: USER, agentId: AGENT, toolClass: "update_config" }, context(service));
    expect((kept.payload as { approval: { expiresAt: number } }).approval.expiresAt).toBe(NOW + 3_600_000);
    const cleared = await executeControlTool("set_standing_approval", { ownerAccountId: USER, agentId: AGENT, toolClass: "update_config", ttlSeconds: null }, context(service));
    expect((cleared.payload as { approval: { expiresAt: null } }).approval.expiresAt).toBeNull();
    expect(service.standingApprovals(USER)).toHaveLength(1); // one grant, refreshed in place
  });
});

describe("the generic catalog-invoke door (submitChange / POST /changes) answers the same contract", () => {
  test("list/set/revoke with the exact Flybots objects apply and return the canonical result envelopes", async () => {
    setSystemTime(new Date(NOW));
    const service = serviceFixture();
    const set = await service.submitChange(caller, "set_standing_approval", { ...flybotsSetArgs });
    expect(set.kind).toBe("applied");
    if (set.kind !== "applied") throw new Error("expected applied");
    expect(set.change).toMatchObject({ tool: "set_standing_approval", state: "applied" });
    expect(set.result.approval).toMatchObject({ ownerAccountId: USER, agentId: AGENT, toolClass: "update_config", expiresAt: NOW + 3_600_000 });
    const approvalId = (set.result.approval as { approvalId: string }).approvalId;

    const listed = await service.submitChange(caller, "list_standing_approvals", {});
    expect(listed.kind).toBe("applied");
    if (listed.kind !== "applied") throw new Error("expected applied");
    expect(listed.change).toMatchObject({ tool: "list_standing_approvals", state: "applied" });
    expect(Object.keys(listed.result)).toEqual(["approvals"]);
    expect(listed.result.approvals).toEqual([expect.objectContaining({ approvalId, toolClass: "update_config", ownerAccountId: USER, agentId: AGENT })]);

    const revoked = await service.submitChange(caller, "revoke_standing_approval", { approvalId });
    expect(revoked.kind).toBe("applied");
    if (revoked.kind !== "applied") throw new Error("expected applied");
    expect(revoked.change).toMatchObject({ tool: "revoke_standing_approval", state: "applied" });
    expect(service.standingMatch(USER, USER, AGENT, "update_config")).toBeNull();
    // The set receipt is undoable by revoking the grant it created.
    expect(set.change.undoable).toBe(true);
  });

  test("fail closed at the door: presets, foreign owner, ineligible class and unknown ids are refused", async () => {
    const service = serviceFixture();
    const usage: ControlPrincipal = { ...caller, preset: "usage" };
    for (const tool of ["list_standing_approvals", "set_standing_approval", "revoke_standing_approval"]) {
      expect((await service.submitChange(usage, tool, {})).kind).toBe("refused");
    }
    const foreign = await service.submitChange(caller, "set_standing_approval", { ...flybotsSetArgs, ownerAccountId: "someone-else" });
    expect(foreign).toMatchObject({ kind: "refused", code: "forbidden" });
    const destructive = await service.submitChange(caller, "set_standing_approval", { agentId: AGENT, toolClass: "forget_memory" });
    expect(destructive).toMatchObject({ kind: "refused", code: "invalid_arguments" });
    const missing = await service.submitChange(caller, "revoke_standing_approval", { approvalId: "nope" });
    expect(missing).toMatchObject({ kind: "refused", code: "not_found" });
    expect(service.standingApprovals(USER)).toEqual([]);
  });
});