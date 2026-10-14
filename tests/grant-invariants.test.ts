import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrantError, GrantStore } from "../src/grants/store.ts";
import { GrantResolver } from "../src/grants/resolver.ts";
import { canChangeStatus, canIssue, canRevoke } from "../src/grants/authorize.ts";
import { GRANT_PLATFORM_HOST_ID, isCredentialFamily, type GrantActor, type GrantDraft } from "../src/grants/model.ts";
import { authorityForAccount, describeAuthority, type RunAuthority } from "../src/accounts/run-authority.ts";

const dirs: string[] = [];
const stores: GrantStore[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function open(): GrantStore {
  const root = mkdtempSync(join(tmpdir(), "grant-inv-")); dirs.push(root);
  const s = GrantStore.open(root); stores.push(s); return s;
}
const op: GrantActor = { kind: "operator" };
const acct = (accountId: string): GrantActor => ({ kind: "account", accountId });
const ACK = { acknowledged: ["grant:skill", "grant:mcp", "grant:plugin"] };
const platformSkill = (ref = "inst-1", epoch: number | null = 3, principal: GrantDraft["principal"] = { kind: "account", accountId: "u1" }): GrantDraft => ({
  family: "skill", principal, audience: { kind: "installation_members", hostAccountId: GRANT_PLATFORM_HOST_ID, ref, bindingEpoch: epoch }, items: [{ kind: "skill", name: "pdf-tools" }] });
const ctx = (installationId = "inst-1", bindingEpoch = 3) => ({ installationId, hostAccountId: GRANT_PLATFORM_HOST_ID, bindingEpoch });
function code(fn: () => unknown): string { try { fn(); } catch (e) { return e instanceof GrantError ? e.code : `other:${String(e)}`; } return "none"; }
const auth = authorityForAccount("someone");

test("a grant has exactly one principal: platform or one account", () => {
  const s = open();
  const a = s.create(op, platformSkill("a", 1, { kind: "platform" }), ACK);
  const b = s.create(op, platformSkill("b"), ACK);
  expect(a.principal).toEqual({ kind: "platform" });
  expect(b.principal).toEqual({ kind: "account", accountId: "u1" });
  expect(code(() => s.create(op, { ...platformSkill("c"), principal: { kind: "account", accountId: "u1", extra: 1 } as never }, ACK))).toBe("grant_invalid");
  expect(code(() => s.create(op, { ...platformSkill("c"), principal: { kind: "platform", accountId: "u1" } as never }, ACK))).toBe("grant_invalid");
  expect(isCredentialFamily("mcp") && isCredentialFamily("plugin") && !isCredentialFamily("skill")).toBe(true);
});

test("permission matrix: operator, issuer, principal and an unrelated account", () => {
  const s = open();
  // operator-issued platform grant with principal u1
  const g = s.create(op, platformSkill(), ACK);
  expect(code(() => s.suspend(acct("u1"), g.grantId, 1))).toBe("grant_forbidden");   // principal is not the issuer
  expect(code(() => s.suspend(acct("u2"), g.grantId, 1))).toBe("grant_forbidden");   // unrelated
  expect(code(() => s.update(acct("u1"), g.grantId, { items: [{ kind: "skill", name: "x" }] }, 1, ACK))).toBe("grant_forbidden");
  expect(code(() => s.revoke(acct("u2"), g.grantId, 1))).toBe("grant_forbidden");
  expect(s.suspend(op, g.grantId, 1).status).toBe("suspended");
  expect(s.resume(op, g.grantId, 2).status).toBe("active");
  // principal withdraws
  const w = s.revoke(acct("u1"), g.grantId, 3, "mine");
  expect(w.status).toBe("revoked");
  expect(s.audit(g.grantId).at(-1)!.action).toBe("withdrawn");
  expect(s.audit(g.grantId).at(-1)!.actor).toEqual(acct("u1"));
  // operator revoke is "revoked"
  const h = s.create(op, platformSkill("h"), ACK);
  s.revoke(op, h.grantId, 1);
  expect(s.audit(h.grantId).at(-1)!.action).toBe("revoked");
  // account-issued grant on its own installation: issuer may do everything, operator may suspend/revoke
  const own = s.create(acct("u3"), { ...platformSkill("own", null, { kind: "account", accountId: "u3" }),
    audience: { kind: "installation_members", hostAccountId: "u3", ref: "own", bindingEpoch: null } }, ACK);
  expect(code(() => s.suspend(acct("u4"), own.grantId, 1))).toBe("grant_forbidden");
  expect(s.suspend(acct("u3"), own.grantId, 1).status).toBe("suspended");
  expect(s.resume(op, own.grantId, 2).status).toBe("active");
  expect(s.update(acct("u3"), own.grantId, { items: [{ kind: "skill", name: "y" }] }, 3, ACK).revision).toBe(4);
  expect(code(() => s.update(op, own.grantId, { items: [{ kind: "skill", name: "z" }] }, 4, ACK))).toBe("grant_forbidden");
  expect(s.revoke(op, own.grantId, 4).status).toBe("revoked");
  // pure functions agree
  const parties = { principal: { kind: "account", accountId: "u1" } as const, audience: platformSkill().audience, issuedBy: op };
  expect(canChangeStatus(op, parties)).toBe(true);
  expect(canChangeStatus(acct("u1"), parties)).toBe(false);
  expect(canRevoke(acct("u1"), parties)).toBe(true);
  expect(canRevoke(acct("u2"), parties)).toBe(false);
});

test("an account can only issue for itself on its own installation", () => {
  const s = open();
  const own = (id: string, ref = "r"): GrantDraft => ({ ...platformSkill(ref, null, { kind: "account", accountId: id }),
    audience: { kind: "installation_members", hostAccountId: id, ref, bindingEpoch: null } });
  expect(code(() => s.create(acct("u1"), own("u1"), ACK))).toBe("none");
  expect(code(() => s.create(acct("u1"), own("u2", "r2"), ACK))).toBe("grant_forbidden");               // other principal
  expect(code(() => s.create(acct("u1"), { ...own("u1", "r3"), principal: { kind: "platform" } }, ACK))).toBe("grant_forbidden");
  expect(code(() => s.create(acct("u1"), platformSkill("r4"), ACK))).toBe("grant_forbidden");           // platform installation
  expect(code(() => s.create(acct("u1"), { ...own("u1", "r5"), audience: { ...own("u2").audience, ref: "r5" } }, ACK))).toBe("grant_forbidden"); // someone else's installation
  expect(canIssue(op, platformSkill())).toBe(true);
  expect(canIssue(op, own("u1"))).toBe(false);                                                            // operator only issues for platform installations
  expect(code(() => s.create(op, own("u1", "r6"), ACK))).toBe("grant_forbidden");
  expect(s.list().length).toBe(1);
});

test("resolver returns only active, matching, enabled grants", () => {
  const s = open();
  const enabled = new Set(["u1", "u2"]);
  const r = new GrantResolver(s, { accountEnabled: (id) => enabled.has(id) });
  const g = s.create(op, platformSkill(), ACK);
  expect(r.forRun(auth, ctx(), "skill").map((x) => x.grantId)).toEqual([g.grantId]);
  expect(r.forRun(auth, ctx(), "mcp")).toEqual([]);
  expect(r.forRun(auth, null, "skill")).toEqual([]);
  // other audience / host / epoch never leak
  expect(r.forRun(auth, ctx("inst-2"), "skill")).toEqual([]);
  expect(r.forRun(auth, { ...ctx(), hostAccountId: "other-host" }, "skill")).toEqual([]);
  expect(r.forRun(auth, ctx("inst-1", 4), "skill")).toEqual([]);
  expect(r.forRun(auth, ctx("inst-1", 2), "skill")).toEqual([]);
  // epoch-less grant matches any epoch
  const free = s.create(op, platformSkill("inst-9", null), ACK);
  expect(r.forRun(auth, ctx("inst-9", 77), "skill").map((x) => x.grantId)).toEqual([free.grantId]);
  // platform principal needs no enabled account
  const plat = s.create(op, platformSkill("inst-p", 1, { kind: "platform" }), ACK);
  expect(r.forRun(auth, ctx("inst-p", 1), "skill").map((x) => x.grantId)).toEqual([plat.grantId]);
  // suspended, resumed
  const sus = s.suspend(op, g.grantId, 1);
  expect(r.forRun(auth, ctx(), "skill")).toEqual([]);
  s.resume(op, g.grantId, sus.revision);
  expect(r.forRun(auth, ctx(), "skill").length).toBe(1);
  // disabled principal
  enabled.delete("u1");
  expect(r.forRun(auth, ctx(), "skill")).toEqual([]);
  expect(r.forRun(auth, ctx("inst-p", 1), "skill").length).toBe(1);
  enabled.add("u1");
  // revoked
  s.revoke(op, g.grantId, 3);
  expect(r.forRun(auth, ctx(), "skill")).toEqual([]);
});

test("the resolver does not mutate the RunAuthority and actorFromAuthority maps account principals only", () => {
  const s = open();
  const r = new GrantResolver(s, { accountEnabled: () => true });
  s.create(op, platformSkill(), ACK);
  const a: RunAuthority = authorityForAccount("u1");
  const before = JSON.stringify(a), desc = describeAuthority(a);
  Object.freeze(a); Object.freeze(a.principal); Object.freeze(a.requester);
  expect(r.forRun(a, ctx(), "skill").length).toBe(1);
  expect(JSON.stringify(a)).toBe(before); expect(describeAuthority(a)).toBe(desc);
  expect(r.actorFromAuthority(a)).toEqual({ kind: "account", accountId: "u1" });
  const delegated: RunAuthority = { principal: { kind: "account", accountId: "p" }, requester: { kind: "account", accountId: "q" }, delegation: null };
  expect(r.actorFromAuthority(delegated)).toEqual({ kind: "account", accountId: "p" });
  const host: RunAuthority = { principal: { kind: "host", hostAccountId: "h" }, requester: { kind: "account", accountId: "u1" }, delegation: null };
  expect(() => r.actorFromAuthority(host)).toThrow("run_authority_principal_not_account");
});
