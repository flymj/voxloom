import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SelfApprovals, SelfApprovalError } from "../src/accounts/personal-tools/self-approvals.ts";
import { StandingApprovals, STANDING_ELIGIBLE_TOOLS } from "../src/accounts/personal-tools/standing-approvals.ts";
import { StandingStore } from "../src/accounts/personal-tools/standing-store.ts";

const USER = "u1", OWNER = "o1", AGENT = "a1";

function standing(now: () => number, db?: Database) {
  return new StandingApprovals(now, db ? new StandingStore(db) : null);
}

describe("StandingApprovals scope + lifetime", () => {
  test("create is idempotent per (owner,agent,tool) and matches only that scope", () => {
    let t = 1000;
    const s = standing(() => t);
    const a = s.create({ userId: USER, ownerAccountId: OWNER, agentId: AGENT, tool: "remember" });
    const b = s.create({ userId: USER, ownerAccountId: OWNER, agentId: AGENT, tool: "remember" });
    expect(b.standingId).toBe(a.standingId);
    expect(s.matches(USER, OWNER, AGENT, "remember")?.standingId).toBe(a.standingId);
    // different agent / tool / owner never match
    expect(s.matches(USER, OWNER, "a2", "remember")).toBeNull();
    expect(s.matches(USER, OWNER, AGENT, "create_schedule")).toBeNull();
    expect(s.matches(USER, "o2", AGENT, "remember")).toBeNull();
    expect(s.matches("u2", OWNER, AGENT, "remember")).toBeNull();
  });

  test("revoke stops matching immediately and is irreversible", () => {
    let t = 1000;
    const s = standing(() => t);
    const a = s.create({ userId: USER, ownerAccountId: OWNER, agentId: AGENT, tool: "remember" });
    expect(s.revoke(USER, a.standingId)).toBe(true);
    expect(s.matches(USER, OWNER, AGENT, "remember")).toBeNull();
    expect(s.revoke(USER, a.standingId)).toBe(false);
    // a new create after revoke makes a fresh grant
    const c = s.create({ userId: USER, ownerAccountId: OWNER, agentId: AGENT, tool: "remember" });
    expect(c.standingId).not.toBe(a.standingId);
  });

  test("TTL expiry stops matching; setExpiry can clear or extend", () => {
    let t = 1000;
    const s = standing(() => t);
    const a = s.create({ userId: USER, ownerAccountId: OWNER, agentId: AGENT, tool: "remember", ttlMs: 500 });
    expect(s.matches(USER, OWNER, AGENT, "remember")).not.toBeNull();
    t = 1600;
    expect(s.matches(USER, OWNER, AGENT, "remember")).toBeNull();
    expect(s.setExpiry(USER, a.standingId, null)).toBe(true);
    expect(s.matches(USER, OWNER, AGENT, "remember")).not.toBeNull();
    expect(s.setExpiry(USER, a.standingId, 1700)).toBe(true);
    t = 1800;
    expect(s.matches(USER, OWNER, AGENT, "remember")).toBeNull();
  });

  test("only low-risk reversible tools are eligible; destructive never", () => {
    const s = standing(() => 1000);
    for (const tool of ["delete_agent", "forget_memory", "remove_library_skill", "revoke_a2a_invite", "connect_account", "publish_agent"]) {
      expect(STANDING_ELIGIBLE_TOOLS.has(tool)).toBe(false);
      expect(() => s.create({ userId: USER, ownerAccountId: OWNER, agentId: AGENT, tool })).toThrow();
    }
    for (const tool of ["remember", "create_schedule", "update_config"]) {
      expect(STANDING_ELIGIBLE_TOOLS.has(tool)).toBe(true);
    }
  });

  test("durable store round-trips active and revoked grants across reload", () => {
    const db = new Database(":memory:");
    let t = 1000;
    const s1 = standing(() => t, db);
    const a = s1.create({ userId: USER, ownerAccountId: OWNER, agentId: AGENT, tool: "remember", sourceApprovalId: "ap1" });
    const b = s1.create({ userId: USER, ownerAccountId: OWNER, agentId: AGENT, tool: "create_schedule" });
    s1.revoke(USER, b.standingId);
    const s2 = standing(() => t, db);
    expect(s2.matches(USER, OWNER, AGENT, "remember")?.standingId).toBe(a.standingId);
    expect(s2.matches(USER, OWNER, AGENT, "remember")?.sourceApprovalId).toBe("ap1");
    expect(s2.matches(USER, OWNER, AGENT, "create_schedule")).toBeNull();
    expect(s2.list(USER).length).toBe(2);
  });
});

function controlChange(tool: string, agentId: string) {
  return {
    kind: "control_tool" as const,
    control: { tool, args: {}, summary: `sum ${tool}`, items: [{ key: "k", label: "L", before: "b", after: "a" }] },
    expectedRevision: 1, patch: {}, items: [],
  };
}

describe("SelfApprovals approve_always", () => {
  test("approve_always on an eligible Agent-scoped change creates the standing grant", () => {
    const db = new Database(":memory:");
    const standingApprovals = standing(() => 1000, db);
    const approvals = new SelfApprovals(() => 1000, null, standingApprovals);
    const view = approvals.create({ userId: USER, requestId: "r1", ownerAccountId: OWNER, agentId: AGENT, change: controlChange("remember", AGENT) });
    expect(view.standingEligible).toBe(true);
    expect(view.standingScope?.tool).toBe("remember");
    const apply = approvals.decide(USER, "r1", view.approvalId, view.revision, "approve_always");
    expect(apply).not.toBeNull();
    expect(standingApprovals.matches(USER, OWNER, AGENT, "remember")).not.toBeNull();
    expect(standingApprovals.matches(USER, OWNER, AGENT, "remember")?.sourceApprovalId).toBe(view.approvalId);
  });

  test("approve_always on a destructive / platform-wide change is refused and creates nothing", () => {
    const standingApprovals = standing(() => 1000);
    const approvals = new SelfApprovals(() => 1000, null, standingApprovals);
    const del = approvals.create({ userId: USER, requestId: "r1", ownerAccountId: OWNER, agentId: AGENT, change: controlChange("delete_agent", AGENT) });
    expect(del.standingEligible).toBe(false);
    expect(del.standingScope).toBeNull();
    expect(() => approvals.decide(USER, "r1", del.approvalId, del.revision, "approve_always")).toThrow(SelfApprovalError);
    expect(standingApprovals.list(USER).length).toBe(0);
    // plain approve still works for the same record
    const apply = approvals.decide(USER, "r1", del.approvalId, del.revision, "approve");
    expect(apply).not.toBeNull();
  });

  test("plain approve does not create a standing grant", () => {
    const standingApprovals = standing(() => 1000);
    const approvals = new SelfApprovals(() => 1000, null, standingApprovals);
    const view = approvals.create({ userId: USER, requestId: "r1", ownerAccountId: OWNER, agentId: AGENT, change: controlChange("remember", AGENT) });
    approvals.decide(USER, "r1", view.approvalId, view.revision, "approve");
    expect(standingApprovals.matches(USER, OWNER, AGENT, "remember")).toBeNull();
  });
});