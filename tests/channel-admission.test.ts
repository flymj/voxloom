import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeRequireDedicated, decideChannelAdmission, decideWorkbenchAdmission, resolveWorkbenchSender, type ChannelAdmissionInput } from "../src/accounts/personal-tools/channel-admission.ts";
import { TaskModeApprovals } from "../src/accounts/personal-tools/task-mode-approvals.ts";
import { PLATFORM_OWNER_ACCOUNT_ID } from "../src/accounts/personal-tools/channel-ledger.ts";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";

const base = (over: Partial<ChannelAdmissionInput> = {}, settings: Partial<ChannelAdmissionInput["settings"]> = {}): ChannelAdmissionInput => ({
  userId: U1, intake: { hostAccountId: U1, ingressIsolated: true },
  settings: { channelTaskAccess: "bound_users", channelTaskUsers: [], localExecution: "disabled", ...settings },
  consoleIsolated: true, isolation: { dedicated: true, live: true, boundaryVerified: true }, approved: false, platformOwnerId: PLATFORM_OWNER_ACCOUNT_ID, ...over,
});

test("allowlist: only the list decides and no other gate matters", () => {
  const open = base({ consoleIsolated: false, intake: { hostAccountId: U2, ingressIsolated: false }, isolation: { dedicated: false, live: false, boundaryVerified: false } },
    { channelTaskAccess: "allowlist", localExecution: "allowed", channelTaskUsers: [U1] });
  expect(decideChannelAdmission(open)).toEqual({ allowed: true });
  expect(decideChannelAdmission({ ...open, userId: U2 })).toEqual({ allowed: false, reason: "sender_not_allowed" });
  expect(decideChannelAdmission(base({}, { channelTaskAccess: "allowlist" }))).toEqual({ allowed: false, reason: "sender_not_allowed" });
});

test("bound_users: every gate alone yields exactly its reason", () => {
  expect(decideChannelAdmission(base())).toEqual({ allowed: true });
  const cases: Array<[Partial<ChannelAdmissionInput>, Partial<ChannelAdmissionInput["settings"]>, string]> = [
    [{}, { localExecution: "allowed" }, "local_execution_enabled"],
    [{ consoleIsolated: false }, {}, "console_not_isolated"],
    [{ intake: { hostAccountId: U1, ingressIsolated: false } }, {}, "ingress_not_isolated"],
    [{ isolation: { dedicated: false, live: true, boundaryVerified: true } }, {}, "dedicated_executor_required"],
    [{ isolation: { dedicated: true, live: false, boundaryVerified: true } }, {}, "dedicated_executor_unavailable"],
    [{ isolation: { dedicated: true, live: true, boundaryVerified: false } }, {}, "dedicated_executor_unverified"],
    [{ intake: { hostAccountId: U2, ingressIsolated: true } }, {}, "task_mode_not_approved"],
  ];
  for (const [over, settings, reason] of cases) expect(decideChannelAdmission(base(over, settings))).toEqual({ allowed: false, reason } as never);
});

test("bound_users: the first failing gate in the documented order wins", () => {
  const all = base({ consoleIsolated: false, intake: { hostAccountId: U2, ingressIsolated: false }, isolation: { dedicated: false, live: false, boundaryVerified: false } }, { localExecution: "allowed" });
  const order = ["local_execution_enabled", "console_not_isolated", "ingress_not_isolated", "dedicated_executor_required", "dedicated_executor_unavailable", "dedicated_executor_unverified", "task_mode_not_approved"];
  let input = all;
  const fixes: Array<(i: ChannelAdmissionInput) => ChannelAdmissionInput> = [
    (i) => ({ ...i, settings: { ...i.settings, localExecution: "disabled" } }), (i) => ({ ...i, consoleIsolated: true }),
    (i) => ({ ...i, intake: { ...i.intake, ingressIsolated: true } }), (i) => ({ ...i, isolation: { dedicated: true, live: false, boundaryVerified: false } }),
    (i) => ({ ...i, isolation: { dedicated: true, live: true, boundaryVerified: false } }), (i) => ({ ...i, isolation: { dedicated: true, live: true, boundaryVerified: true } }),
  ];
  for (let n = 0; n < order.length; n += 1) {
    expect(decideChannelAdmission(input)).toEqual({ allowed: false, reason: order[n]! } as never);
    if (n < fixes.length) input = fixes[n]!(input);
  }
});

test("bound_users: own and platform-owned installations need no approval; another account's needs one", () => {
  expect(decideChannelAdmission(base({ intake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, ingressIsolated: true } }))).toEqual({ allowed: true });
  expect(decideChannelAdmission(base({ intake: { hostAccountId: U1, ingressIsolated: true } }))).toEqual({ allowed: true });
  expect(decideChannelAdmission(base({ intake: { hostAccountId: U2, ingressIsolated: true } })).allowed).toBe(false);
  expect(decideChannelAdmission(base({ intake: { hostAccountId: U2, ingressIsolated: true }, approved: true }))).toEqual({ allowed: true });
});

test("requireDedicated: bound_users or an invalid pool; a valid pool in allowlist mode does not force it", () => {
  expect(computeRequireDedicated({ channelTaskAccess: "allowlist", poolReason: null })).toBe(false);
  expect(computeRequireDedicated({ channelTaskAccess: "allowlist", poolReason: "pool_invalid" })).toBe(true);
  expect(computeRequireDedicated({ channelTaskAccess: "bound_users", poolReason: null })).toBe(true);
});

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const root = () => { const r = mkdtempSync(join(tmpdir(), "approvals-")); roots.push(r); mkdirSync(join(r, "control"), { recursive: true }); return r; };
const file = (r: string) => join(r, "control", "task-mode-approvals.json");
const A = { hostAccountId: U2, installationId: "inst-1", agentId: "agent-1", agentRevision: 3 };

test("approvals: approve, list, revoke, atomic 0600, revision change invalidates", () => {
  const r = root();
  const store = new TaskModeApprovals(r, { now: () => 42 });
  expect(store.read()).toEqual({ approvals: [], reason: null, present: false });
  store.approve(A);
  expect(statSync(file(r)).mode & 0o777).toBe(0o600);
  expect(store.list()).toEqual([{ ...A, approvedAt: 42 }]);
  expect(store.isApproved(A)).toBe(true);
  expect(store.isApproved({ ...A, agentRevision: 4 })).toBe(false);
  expect(store.isApproved({ ...A, agentId: "other" })).toBe(false);
  store.approve({ ...A, agentRevision: 4 });
  expect(store.list().length).toBe(1);
  expect(store.isApproved(A)).toBe(false);
  expect(store.revoke({ hostAccountId: U2, installationId: "inst-1" })).toBe(true);
  expect(store.revoke({ hostAccountId: U2, installationId: "inst-1" })).toBe(false);
  expect(store.list()).toEqual([]);
});

test("approvals: every file-safety or schema violation is no approvals plus a fixed reason", () => {
  const cases: Array<[string, (r: string) => void, string]> = [
    ["group/other bits", (r) => { writeFileSync(file(r), JSON.stringify({ version: 1, approvals: [{ ...A, approvedAt: 1 }] })); chmodSync(file(r), 0o640); }, "approvals_unsafe"],
    ["symlink", (r) => { writeFileSync(join(r, "real.json"), "{}", { mode: 0o600 }); symlinkSync(join(r, "real.json"), file(r)); }, "approvals_unsafe"],
    ["not json", (r) => writeFileSync(file(r), "nope", { mode: 0o600 }), "approvals_invalid"],
    ["extra key", (r) => writeFileSync(file(r), JSON.stringify({ version: 1, approvals: [], x: 1 }), { mode: 0o600 }), "approvals_invalid"],
    ["wrong version", (r) => writeFileSync(file(r), JSON.stringify({ version: 2, approvals: [] }), { mode: 0o600 }), "approvals_invalid"],
    ["duplicate", (r) => writeFileSync(file(r), JSON.stringify({ version: 1, approvals: [{ ...A, approvedAt: 1 }, { ...A, agentRevision: 9, approvedAt: 2 }] }), { mode: 0o600 }), "approvals_duplicate"],
    ["too many", (r) => writeFileSync(file(r), JSON.stringify({ version: 1, approvals: Array.from({ length: 501 }, (_, i) => ({ ...A, installationId: `i${i}`, approvedAt: 1 })) }), { mode: 0o600 }), "approvals_too_large"],
  ];
  for (const [name, setup, reason] of cases) {
    const r = root(); setup(r);
    const store = new TaskModeApprovals(r);
    expect([name, store.read().reason, store.list()]).toEqual([name, reason, []]);
    expect(store.isApproved(A)).toBe(false);
    expect(() => store.approve(A)).toThrow(reason);
  }
  const owned = root(); writeFileSync(file(owned), JSON.stringify({ version: 1, approvals: [] }), { mode: 0o600 });
  expect(new TaskModeApprovals(owned, { uid: 0 + 4242 }).read().reason).toBe("approvals_unsafe");
  expect(readFileSync(file(owned), "utf8")).toContain("approvals");
});

test("workbench admission: only ownership and the account state matter, no allow list or approval", () => {
  const own = { hostAccountId: U1, agentOwnerId: U1 };
  expect(decideWorkbenchAdmission({ userId: U1, intake: own, userEnabled: true })).toEqual({ allowed: true });
  expect(decideWorkbenchAdmission({ userId: U1, intake: own, userEnabled: false })).toEqual({ allowed: false, reason: "workbench_user_disabled" });
  expect(decideWorkbenchAdmission({ userId: U1, intake: { hostAccountId: U1, agentOwnerId: U2 }, userEnabled: true })).toEqual({ allowed: false, reason: "workbench_agent_not_own" });
  expect(decideWorkbenchAdmission({ userId: U1, intake: { hostAccountId: U2, agentOwnerId: U1 }, userEnabled: true })).toEqual({ allowed: false, reason: "workbench_agent_not_own" });
  expect(decideWorkbenchAdmission({ userId: U2, intake: own, userEnabled: true })).toEqual({ allowed: false, reason: "workbench_agent_not_own" });
});

test("workbench sender resolves only to the host account that owns the Agent and is enabled", () => {
  const sender = (over: Record<string, string> = {}) => ({ clientId: "c1", corpId: U1, subjectKind: "account" as const, subjectId: U1, displayName: "", ...over }) as never;
  const own = { hostAccountId: U1, agentOwnerId: U1 };
  expect(resolveWorkbenchSender(sender(), own, () => true)).toEqual({ userId: U1 });
  expect(resolveWorkbenchSender(sender(), own, () => false)).toBeNull();
  expect(resolveWorkbenchSender(sender({ subjectKind: "staff" }), own, () => true)).toBeNull();
  expect(resolveWorkbenchSender(sender({ subjectId: U2 }), own, () => true)).toBeNull();
  expect(resolveWorkbenchSender(sender({ corpId: U2 }), own, () => true)).toBeNull();
  expect(resolveWorkbenchSender(sender(), { hostAccountId: U1, agentOwnerId: U2 }, () => true)).toBeNull();
  expect(resolveWorkbenchSender(sender(), { hostAccountId: U2, agentOwnerId: U1 }, () => true)).toBeNull();
});
