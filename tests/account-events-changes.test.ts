// The Change observer behind `change.pending` / `change.settled` (SelfApprovals.observe), against the real Change records.
import { expect, test } from "bun:test";
import { SelfApprovals } from "../src/accounts/personal-tools/self-approvals.ts";

test("a Change entering pending and every later state is told to its owner, once, with ids only", async () => {
  let now = 1_000;
  const approvals = new SelfApprovals(() => now);
  const told: Array<[string, string, string]> = [];
  approvals.observe((userId, changeId, state) => { told.push([userId, changeId, state]); });
  const frozen = (key: string) => ({ kind: "control_tool" as const, expectedRevision: 1, patch: {}, items: [],
    control: { tool: "attach_agent_skills", args: {}, summary: "s", items: [{ key, label: "l", before: "a", after: "b" }] } });
  const create = (requestId: string) => approvals.create({ userId: "u", requestId, ownerAccountId: "u", agentId: "a1", origin: "app", tool: "attach_agent_skills", change: frozen(`skills+:${requestId}`) });

  const approved = create("r1");
  expect(told).toEqual([["u", approved.approvalId, "pending"]]);
  expect(create("r1").approvalId).toBe(approved.approvalId); // the identical pending Change is returned, not announced twice
  expect(told).toHaveLength(1);
  approvals.decide("u", "r1", approved.approvalId, approved.revision, "approve");
  approvals.finish(approved.approvalId, "applied");
  expect(told.slice(1)).toEqual([["u", approved.approvalId, "approved"], ["u", approved.approvalId, "applied"]]);

  const rejected = create("r2");
  approvals.decide("u", "r2", rejected.approvalId, rejected.revision, "reject");
  expect(told.at(-1)).toEqual(["u", rejected.approvalId, "rejected"]);

  const lapsing = create("r3");
  now += 30 * 24 * 60 * 60_000;
  approvals.sweep(now);
  expect(told.at(-1)).toEqual(["u", lapsing.approvalId, "expired"]);

  // An observer that throws never fails the decision.
  approvals.observe(() => { throw new Error("boom"); });
  const last = create("r4");
  expect(() => approvals.decide("u", "r4", last.approvalId, last.revision, "reject")).not.toThrow();
  expect(approvals.change("u", last.approvalId)!.state).toBe("rejected");
});
