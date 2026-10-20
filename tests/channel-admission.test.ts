import { expect, test } from "bun:test";

import { computeRequireDedicated, decideChannelAdmission, decideWorkbenchAdmission, resolveWorkbenchSender, taskPermissionSource, type ChannelAdmissionInput } from "../src/accounts/personal-tools/channel-admission.ts";
import { rejectionText } from "../src/accounts/personal-tools/channel-messages.ts";

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";

type Settings = ChannelAdmissionInput["settings"];
const base = (over: Partial<ChannelAdmissionInput> = {}, isolation: Partial<Settings["isolation"]> = {}): ChannelAdmissionInput => ({
  userId: U1, intake: { ingressIsolated: true },
  settings: { isolation: { mode: "dedicated_executors", localExecution: "disabled", ...isolation } },
  consoleIsolated: true, isolation: { dedicated: true, live: true, boundaryVerified: true }, ...over,
});
const shared = (over: Partial<ChannelAdmissionInput> = {}): ChannelAdmissionInput => base({ consoleIsolated: false, intake: { ingressIsolated: false }, isolation: { dedicated: false, live: false, boundaryVerified: false }, ...over },
  { mode: "shared_host", localExecution: "allowed" });

test("shared_host: the task-permission row is the only rule; no row means enabled; no technical gate matters", () => {
  expect(decideChannelAdmission(shared())).toEqual({ allowed: true });
  expect(decideChannelAdmission(shared({ accountTaskPermission: null }))).toEqual({ allowed: true });
  expect(decideChannelAdmission(shared({ accountTaskPermission: true }))).toEqual({ allowed: true });
  expect(decideChannelAdmission(shared({ accountTaskPermission: false }))).toEqual({ allowed: false, reason: "sender_not_allowed" });
  expect(taskPermissionSource(null)).toBe("default");
  expect(taskPermissionSource(undefined)).toBe("default");
  expect(taskPermissionSource(true)).toBe("row");
  expect(taskPermissionSource(false)).toBe("row");
});

test("dedicated_executors: every technical gate alone yields exactly its reason", () => {
  expect(decideChannelAdmission(base())).toEqual({ allowed: true });
  expect(decideChannelAdmission(base({ accountTaskPermission: true }))).toEqual({ allowed: true });
  const cases: Array<[Partial<ChannelAdmissionInput>, Partial<Settings["isolation"]>, string]> = [
    [{}, { localExecution: "allowed" }, "local_execution_enabled"],
    [{ consoleIsolated: false }, {}, "console_not_isolated"],
    [{ intake: { ingressIsolated: false } }, {}, "ingress_not_isolated"],
    [{ isolation: { dedicated: false, live: true, boundaryVerified: true } }, {}, "dedicated_executor_required"],
    [{ isolation: { dedicated: true, live: false, boundaryVerified: true } }, {}, "dedicated_executor_unavailable"],
    [{ isolation: { dedicated: true, live: true, boundaryVerified: false } }, {}, "dedicated_executor_unverified"],
  ];
  for (const [over, isolation, reason] of cases) expect(decideChannelAdmission(base(over, isolation))).toEqual({ allowed: false, reason } as never);
});

test("dedicated_executors: the permission row applies first, then the gates in the documented order", () => {
  expect(decideChannelAdmission(base({ accountTaskPermission: false }))).toEqual({ allowed: false, reason: "sender_not_allowed" });
  expect(decideChannelAdmission(base({ accountTaskPermission: false, consoleIsolated: false }, { localExecution: "allowed" }))).toEqual({ allowed: false, reason: "sender_not_allowed" });
  const all = base({ consoleIsolated: false, intake: { ingressIsolated: false }, isolation: { dedicated: false, live: false, boundaryVerified: false } }, { localExecution: "allowed" });
  const order = ["local_execution_enabled", "console_not_isolated", "ingress_not_isolated", "dedicated_executor_required", "dedicated_executor_unavailable", "dedicated_executor_unverified"];
  let input = all;
  const fixes: Array<(i: ChannelAdmissionInput) => ChannelAdmissionInput> = [
    (i) => ({ ...i, settings: { isolation: { ...i.settings.isolation, localExecution: "disabled" } } }), (i) => ({ ...i, consoleIsolated: true }),
    (i) => ({ ...i, intake: { ingressIsolated: true } }), (i) => ({ ...i, isolation: { dedicated: true, live: false, boundaryVerified: false } }),
    (i) => ({ ...i, isolation: { dedicated: true, live: true, boundaryVerified: false } }),
  ];
  for (let n = 0; n < order.length; n += 1) {
    expect(decideChannelAdmission(input)).toEqual({ allowed: false, reason: order[n]! } as never);
    if (n < fixes.length) input = fixes[n]!(input);
  }
  expect(decideChannelAdmission({ ...input, isolation: { dedicated: true, live: true, boundaryVerified: true } })).toEqual({ allowed: true });
});

test("another account's installation needs no approval: the gates and the permission row are the whole decision", () => {
  const foreign = { ingressIsolated: true, hostAccountId: U2 } as never;
  expect(decideChannelAdmission(base({ intake: foreign }))).toEqual({ allowed: true });
  expect(decideChannelAdmission(base({ intake: foreign, accountTaskPermission: false }))).toEqual({ allowed: false, reason: "sender_not_allowed" });
  expect(rejectionText("sender_not_allowed")).toContain("管理员已关闭你的钉钉任务权限");
});

test("requireDedicated: dedicated_executors or an invalid pool; a valid pool in shared_host does not force it", () => {
  expect(computeRequireDedicated({ isolationMode: "shared_host", poolReason: null })).toBe(false);
  expect(computeRequireDedicated({ isolationMode: "shared_host", poolReason: "pool_invalid" })).toBe(true);
  expect(computeRequireDedicated({ isolationMode: "dedicated_executors", poolReason: null })).toBe(true);
});

test("workbench admission: only ownership and the account state matter, no task permission or isolation gate", () => {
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
