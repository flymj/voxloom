// Standing approvals over the real Agent API (design D5): approve_always grants and applies, ineligible kinds keep their one-off
// card, both owner doors list/revoke/TTL in the canonical Flybots shapes, revocation is immediate, and every door fails closed
// without a management credential or for another account.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { runFixtureCleanups, setup } from "./agent-api-fixture.ts";

setDefaultTimeout(90_000);
afterEach(() => { setSystemTime(); return runFixtureCleanups(); });

type Setup = Awaited<ReturnType<typeof setup>>;
const ref = (f: Setup) => `${f.agent.ownerAccountId}/${f.agent.agentId}`;
const revisionOf = async (f: Setup): Promise<number> => (await f.call(f.token, "get_agent", { ref: ref(f) })).payload.revision;
const change = (f: Setup, tool: string, args: Record<string, unknown>, token = f.token) => f.api(token, "POST", "/changes", { tool, args });
const update = async (f: Setup, patch: Record<string, unknown>) => change(f, "update_agent", { ref: ref(f), expectedRevision: await revisionOf(f), ...patch });
const decide = (f: Setup, id: string, digest: string, decision: unknown = "approve", token = f.token) => f.api(token, "POST", `/changes/${id}`, { decision, digest });
const listStanding = (f: Setup, token = f.token) => f.api(token, "GET", "/standing-approvals");
const CANONICAL_KEYS = ["approvalId", "ownerAccountId", "agentId", "agentName", "toolClass", "label", "createdAt", "expiresAt", "revokedAt", "sourceApprovalId"];

test("approve_always on an eligible Agent-scoped change grants the scope and applies; the next same-kind change applies with no card", async () => {
  const f = await setup();
  const before = await revisionOf(f);
  const made = await update(f, { thinkingEffort: "low" });
  expect(made.status).toBe(201);
  const c = made.body.change;
  expect(c).toMatchObject({ tool: "update_agent", state: "pending", standingEligible: true });
  expect(c.standingScope).toMatchObject({ ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId, toolClass: "update_agent" });
  expect(await revisionOf(f)).toBe(before); // nothing written yet
  const decided = await decide(f, c.changeId, c.digest, "approve_always");
  expect(decided.status).toBe(200);
  expect(decided.body.change).toMatchObject({ state: "applied" });
  expect(await revisionOf(f)).toBe(before + 1);
  // GET lists the canonical view the Flybots Settings page reads.
  const listed = await listStanding(f);
  expect(listed.status).toBe(200);
  expect(Object.keys(listed.body)).toEqual(["approvals"]);
  expect(listed.body.approvals).toHaveLength(1);
  const row = listed.body.approvals[0];
  expect(Object.keys(row).sort()).toEqual(CANONICAL_KEYS.slice().sort());
  expect(row).toMatchObject({ ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId, agentName: "接口助手", toolClass: "update_agent",
    createdAt: expect.any(Number), expiresAt: null, revokedAt: null, sourceApprovalId: c.changeId });
  expect(typeof row.approvalId).toBe("string");
  expect(typeof row.label).toBe("string");
  // The next confirm-tier config change of the same Agent applies directly under the grant.
  const again = await update(f, { thinkingEffort: "high" });
  expect(again.status).toBe(201);
  expect(again.body.change).toMatchObject({ tool: "update_agent", state: "applied" });
  expect(again.body.result.revision).toBe(before + 2);
});

test("approve_always on an ineligible or destructive change is refused and creates nothing", async () => {
  const f = await setup();
  const revision = await revisionOf(f);
  const widening = await change(f, "publish_agent", { ref: ref(f), expectedRevision: revision, audience: "public" });
  expect(widening.status).toBe(201);
  expect(widening.body.change).toMatchObject({ state: "pending", standingEligible: false });
  const refused = await decide(f, widening.body.change.changeId, widening.body.change.digest, "approve_always");
  expect(refused.status).toBe(400);
  // The one-off decision still works for the same record.
  const approved = await decide(f, widening.body.change.changeId, widening.body.change.digest, "approve");
  expect(approved.body.change).toMatchObject({ state: "applied" });
  // delete_agent only proposes once the Agent is disabled; it is destructive and never standing-eligible.
  const disabled = await change(f, "update_agent", { ref: ref(f), expectedRevision: await revisionOf(f), enabled: false });
  expect(disabled.status).toBe(201);
  const destructive = await change(f, "delete_agent", { ref: ref(f), expectedRevision: await revisionOf(f) });
  expect(destructive.status).toBe(201);
  expect(destructive.body.change).toMatchObject({ state: "pending", standingEligible: false });
  const refusedToo = await decide(f, destructive.body.change.changeId, destructive.body.change.digest, "approve_always");
  expect(refusedToo.status).toBe(400);
  expect((await listStanding(f)).body.approvals).toEqual([]);
});

test("revocation takes effect immediately through both doors: the next matching change parks a card again", async () => {
  const f = await setup();
  const created = await f.api(f.token, "POST", "/standing-approvals", { agentId: f.agent.agentId, toolClass: "update_agent" });
  expect(created.status).toBe(201);
  expect(Object.keys(created.body)).toEqual(["approval"]);
  const grant = created.body.approval;
  expect(grant).toMatchObject({ toolClass: "update_agent", agentId: f.agent.agentId, expiresAt: null, revokedAt: null });
  const applied = await update(f, { thinkingEffort: "low" });
  expect(applied.body.change).toMatchObject({ state: "applied" });
  // Revoke through the generic catalog-invoke door (the Flybots Settings path).
  const revoked = await change(f, "revoke_standing_approval", { approvalId: grant.approvalId });
  expect(revoked.status).toBe(201);
  expect(revoked.body.change).toMatchObject({ tool: "revoke_standing_approval", state: "applied" });
  const parked = await update(f, { thinkingEffort: "high" });
  expect(parked.body.change).toMatchObject({ state: "pending" });
  expect((await listStanding(f)).body.approvals[0]).toMatchObject({ approvalId: grant.approvalId, revokedAt: expect.any(Number) });
  // The HTTP revoke door agrees; a second revoke is not_found.
  const fresh = (await f.api(f.token, "POST", "/standing-approvals", { agentId: f.agent.agentId, toolClass: "update_agent" })).body.approval;
  const viaHttp = await f.api(f.token, "POST", `/standing-approvals/${fresh.approvalId}/revoke`, {});
  expect(viaHttp.status).toBe(200);
  expect(viaHttp.body).toEqual({ revoked: true });
  expect((await f.api(f.token, "POST", `/standing-approvals/${fresh.approvalId}/revoke`, {})).status).toBe(404);
  // Decide the parked card so the next update starts clean, then confirm the grant is really gone.
  await decide(f, parked.body.change.changeId, parked.body.change.digest, "reject");
  const again = await update(f, { thinkingEffort: "high" });
  expect(again.body.change).toMatchObject({ state: "pending" });
});

test("TTL: ttlSeconds sets an epoch-ms expiry, null clears it, and an expired grant parks the next change", async () => {
  const f = await setup();
  // Without a grant the confirm-tier config change parks.
  const first = await update(f, { thinkingEffort: "low" });
  expect(first.body.change).toMatchObject({ state: "pending" });
  await decide(f, first.body.change.changeId, first.body.change.digest, "reject");
  // The canonical set door maps ttlSeconds x1000 onto the expiry.
  const created = await f.api(f.token, "POST", "/standing-approvals", { agentId: f.agent.agentId, toolClass: "update_agent", ttlSeconds: 3600 });
  expect(created.status).toBe(201);
  const grant = created.body.approval;
  expect(grant.expiresAt - grant.createdAt).toBe(3_600_000);
  const applied = await update(f, { thinkingEffort: "low" });
  expect(applied.body.change).toMatchObject({ tool: "update_agent", state: "applied" });
  // Flybots standingSetTtl: the same scope with ttlSeconds null clears the expiry in place.
  const cleared = await change(f, "set_standing_approval", { ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId, toolClass: "update_agent", ttlSeconds: null });
  expect(cleared.status).toBe(201);
  expect(cleared.body.result.approval).toMatchObject({ approvalId: grant.approvalId, expiresAt: null });
  // The expiry route can also lapse it; an expired grant never auto-applies (fail closed to a card).
  const expired = await f.api(f.token, "POST", `/standing-approvals/${grant.approvalId}/expiry`, { expiresAt: Date.now() - 1 });
  expect(expired.status).toBe(200);
  const parked = await update(f, { thinkingEffort: "high" });
  expect(parked.body.change).toMatchObject({ state: "pending" });
});

test("the generic catalog-invoke door speaks the exact Flybots contract over HTTP", async () => {
  const f = await setup();
  // The exact arg object Flybots' createStanding sends.
  const set = await change(f, "set_standing_approval", { ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId, toolClass: "update_config", ttlSeconds: 60 });
  expect(set.status).toBe(201);
  expect(set.body.change).toMatchObject({ tool: "set_standing_approval", state: "applied" });
  expect(Object.keys(set.body.result)).toEqual(["approval"]);
  expect(set.body.result.approval).toMatchObject({ ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId, toolClass: "update_config", expiresAt: expect.any(Number), revokedAt: null });
  // The exact list call Flybots' listStanding sends: {} -> {approvals: [canonical rows]}.
  const listed = await change(f, "list_standing_approvals", {});
  expect(listed.status).toBe(201);
  expect(listed.body.change).toMatchObject({ tool: "list_standing_approvals", state: "applied" });
  expect(Object.keys(listed.body.result)).toEqual(["approvals"]);
  expect(listed.body.result.approvals).toHaveLength(1);
  expect(Object.keys(listed.body.result.approvals[0]).sort()).toEqual(CANONICAL_KEYS.slice().sort());
  expect(listed.body.result.approvals[0].approvalId).toBe(set.body.result.approval.approvalId);
  // The exact revoke call Flybots' standingRevoke sends.
  const revoked = await change(f, "revoke_standing_approval", { approvalId: set.body.result.approval.approvalId });
  expect(revoked.status).toBe(201);
  expect(revoked.body.change).toMatchObject({ tool: "revoke_standing_approval", state: "applied" });
  expect((await change(f, "list_standing_approvals", {})).body.result.approvals[0].revokedAt).toEqual(expect.any(Number));
});

test("fail closed: unauthenticated, usage preset and other-owner calls never read or write a grant", async () => {
  const f = await setup();
  const created = await f.api(f.token, "POST", "/standing-approvals", { agentId: f.agent.agentId, toolClass: "update_agent" });
  const grant = created.body.approval;
  // No credential at all.
  expect((await f.api(null, "GET", "/standing-approvals")).status).toBe(401);
  expect((await f.api(null, "POST", "/changes", { tool: "list_standing_approvals", args: {} })).status).toBe(401);
  // A usage-preset key is not the owner's Settings door.
  const usage = await (await f.cookieCall(f.alice, "/api/auth/v1/tokens", "POST", { scope: "mcp", preset: "usage" })).json() as { token: string };
  expect((await f.api(usage.token, "GET", "/standing-approvals")).status).toBe(403);
  expect((await f.api(usage.token, "POST", "/standing-approvals", { agentId: f.agent.agentId, toolClass: "update_agent" })).status).toBe(403);
  for (const tool of ["list_standing_approvals", "set_standing_approval", "revoke_standing_approval"]) {
    const refused = await change(f, tool, {}, usage.token);
    expect([tool, refused.status, refused.body.code]).toEqual([tool, 403, "scope_required"]);
  }
  // Another account's management key sees none of it and cannot touch it.
  const bobToken = await f.mcpToken(f.bob);
  expect((await listStanding(f, bobToken)).body.approvals).toEqual([]);
  expect((await f.api(bobToken, "POST", `/standing-approvals/${grant.approvalId}/revoke`, {})).status).toBe(404);
  expect((await f.api(bobToken, "POST", `/standing-approvals/${grant.approvalId}/expiry`, { expiresAt: null })).status).toBe(404);
  // ownerAccountId is checked against the principal, never trusted from the body.
  const foreign = await f.api(bobToken, "POST", "/standing-approvals", { ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId, toolClass: "update_agent" });
  expect(foreign.status).toBe(403);
  const viaChanges = await change(f, "set_standing_approval", { ownerAccountId: f.agent.ownerAccountId, agentId: f.agent.agentId, toolClass: "update_agent" }, bobToken);
  expect(viaChanges.status).toBe(400);
  expect(viaChanges.body.details.toolCode).toBe("forbidden");
  expect((await listStanding(f)).body.approvals).toHaveLength(1); // alice's grant untouched
  expect((await listStanding(f)).body.approvals[0]).toMatchObject({ approvalId: grant.approvalId, revokedAt: null });
});