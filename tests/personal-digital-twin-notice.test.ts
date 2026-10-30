import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { TwinDelivery } from "../src/accounts/personal-tools/digital-twin/delivery.ts";
import { TwinAdmissionInvalidError, TwinTriggerConsumer } from "../src/accounts/personal-tools/digital-twin/admission.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";

const owner = "11111111-1111-4111-8111-111111111111";
test("a group without host-workspace consent is refused before admission with an original-group notice", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-consent-refusal-"))), control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  const service = new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, nativeCliOwner: () => owner, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: [] }) });
  try {
    installBuiltinFixture(control, owner, "dws"); const claim = control.claimProvider(owner, "dws", "auth"), attempt = randomUUID(), candidate = control.beginCandidate(claim, attempt);
    control.activateCandidate(claim, attempt, candidate.generation, { subjectId: "subject", organizationId: "org", displayName: "Owner" }, [{ id: "dws", ready: true, reason: null }]); control.releaseClaim(claim);
    const identity = { ownerAccountId: owner, organizationId: "org", subjectId: "subject", generation: candidate.generation }, store = control.digitalTwins();
    store.saveConfig(owner, { agentId: "agent", identity }, 0); store.saveConfig(owner, { agentId: "agent", identity, enabled: true }, 1);
    const [candidateGroup] = store.saveCandidates(identity, [{ conversationId: "room", name: "Team" }], Date.now());
    const [selected] = store.selectGroups(identity, [candidateGroup!.id], Date.now()); store.updateGroup(owner, selected!.id, { enabled: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "request" };
    store.ingest(identity, { type: "message", ...event }, "self", Date.now(), 1); store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), 1);
    const port = service.twinAdmissionPort(owner, { list: () => [{ ownerAccountId: owner, agentId: "agent", revision: 1 }] });
    const consumer = new TwinTriggerConsumer(store, identity, port, { resourceNotices: true });
    await expect(consumer.consumeNext()).rejects.toMatchObject({ reason: "resource_unavailable" });
    expect(store.deliveryHistory(owner)[0]).toMatchObject({ kind: "resource_notice", status: "awaiting_approval", authority: { conversationId: "room", senderId: "sender" } });
    expect(store.activeForOwner(owner)).toEqual([]);
    await consumer.drain();
  } finally { await service.drain(); service.close(); removeBuiltinFixture(root); control.close(); rmSync(root, { recursive: true, force: true }); }
});
test("resource refusal records a unique approval notice and sends only to its original group", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-notice-"))), control = PersonalControlStore.open(root, { isUserEnabled: () => true });
  try {
    installBuiltinFixture(control, owner, "dws"); const claim = control.claimProvider(owner, "dws", "auth"), attempt = randomUUID(), candidate = control.beginCandidate(claim, attempt);
    control.activateCandidate(claim, attempt, candidate.generation, { subjectId: "subject", organizationId: "org", displayName: "Owner" }, [{ id: "dws", ready: true, reason: null }]); control.releaseClaim(claim);
    const identity = { ownerAccountId: owner, organizationId: "org", subjectId: "subject", generation: candidate.generation }, store = control.digitalTwins();
    store.saveConfig(owner, { agentId: "agent", identity }, 0); store.saveConfig(owner, { agentId: "agent", identity, enabled: true }, 1);
    const [candidateGroup] = store.saveCandidates(identity, [{ conversationId: "room", name: "Team" }], Date.now()); const [selected] = store.selectGroups(identity, [candidateGroup!.id], Date.now()); store.updateGroup(owner, selected!.id, { enabled: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "private request" };
    store.ingest(identity, { type: "message", ...event }, "self", Date.now(), 1); store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), 1);
    const consumer = new TwinTriggerConsumer(store, identity, { admit: async () => { throw new TwinAdmissionInvalidError("resource_unavailable"); }, cancel: async () => {}, result: async () => ({ status: "failed", text: null }) }, { resourceNotices: true } as never);
    await expect(consumer.consumeNext()).rejects.toThrow();
    const draft = store.deliveryHistory(owner)[0]!;
    expect(draft).toMatchObject({ kind: "resource_notice", status: "awaiting_approval" }); expect(draft.text).not.toContain("private request");
    expect(draft.text).toContain("未执行");
    expect(store.pendingTriggers(identity)).toEqual([]); expect(store.triggerHistory(owner)).toMatchObject([{ reason: "resource_unavailable" }]);
    expect(store.ingest(identity, { type: "mention", ...event }, "self", Date.now(), 1)).toBeNull();
    let sends = 0; const replies: string[] = [];
    const delivery = new TwinDelivery(store, { recoverActive: () => [], result: async () => ({ status: "failed", text: null }), complete: async () => {} }, {
      snapshot: () => { throw Error("no task"); }, isCurrent: () => false, isResultCurrent: () => false,
      isNoticeCurrent: (value: unknown) => (store as any).noticeCurrent(value) && control.currentBinding(owner, "dws", identity.generation).state === "connected",
    } as never, permits => ({ send: async (bound, input) => { const permit = permits.acquire({ identity: bound, input }); expect(permit?.isCurrent()).toBe(true); expect(input).toMatchObject({ conversationId: "room", expectedSenderId: "sender" }); replies.push(input.replyToMessageId); sends++; return { status: "accepted" }; } }));
    expect((await delivery.decide(owner, draft.id, { revision: draft.revision, digest: draft.digest, decision: "approve" })).status).toBe("accepted"); expect(sends).toBe(1);
    const second = { ...event, messageId: "m2" };
    store.ingest(identity, { type: "message", ...second }, "self", Date.now(), 1); store.ingest(identity, { type: "mention", ...second }, "self", Date.now(), 1);
    const claimed = store.claimTrigger(identity)!; store.markTriggerAdmitted(identity, claimed.token, "task-2");
    const authority = { ...draft.authority, triggerMessageId: "m2" };
    const { kind: _kind, ...taskDraft } = draft;
    const oldDraft = { ...taskDraft, id: randomUUID(), taskId: "task-2", authority, text: "private model result", digest: "old", idempotencyKey: randomUUID(), status: "awaiting_approval" as const };
    store.insertDelivery(oldDraft);
    const refusal = store.noticeForTask("task-2", authority, "resource_changed")!;
    expect(refusal).toMatchObject({ kind: "resource_notice", status: "awaiting_approval", authority: { conversationId: "room", triggerMessageId: "m2", senderId: "sender" } });
    expect(refusal.text).not.toContain("private model result");
    expect(refusal.text).toContain("结果未发送"); expect(refusal.text).not.toContain("未执行");
    expect(store.deliveryDraft(oldDraft.id)?.status).toBe("cancelled");
    expect(store.noticeForTask("task-2", authority, "resource_changed")?.id).toBe(refusal.id);
    expect(() => store.noticeForTask("task-2", { ...authority, senderId: "other" }, "resource_changed")).toThrow();
    store.completeAdmittedTrigger(identity, "room", "task-2");
    const group = store.updateGroup(owner, selected!.id, { replyMode: "automatic" }, 2);
    const third = { ...event, messageId: "m3" };
    store.ingest(identity, { type: "message", ...third }, "self", Date.now(), 1); store.ingest(identity, { type: "mention", ...third }, "self", Date.now(), 1);
    const thirdClaim = store.claimTrigger(identity)!;
    const automatic = store.refuseWithNotice(identity, thirdClaim.token, "resource_changed");
    expect(automatic.status).toBe("pending");
    expect((await delivery.resumePending(owner, automatic.id)).status).toBe("accepted"); expect(sends).toBe(2); expect(replies).toEqual(["m1", "m3"]);
    const fourth = { ...event, messageId: "m4" };
    store.ingest(identity, { type: "message", ...fourth }, "self", Date.now(), 1); store.ingest(identity, { type: "mention", ...fourth }, "self", Date.now(), 1);
    const fourthClaim = store.claimTrigger(identity)!;
    store.observeTwinOwnerReply(identity, "room", "m4", "owner-reply", Date.now());
    expect(store.refuseWithNotice(identity, fourthClaim.token, "resource_unavailable").status).toBe("cancelled");
    expect(group.replyMode).toBe("automatic");
    const fifth = { ...event, messageId: "m5" };
    store.ingest(identity, { type: "message", ...fifth }, "self", Date.now(), 1); store.ingest(identity, { type: "mention", ...fifth }, "self", Date.now(), 1);
    const fifthClaim = store.claimTrigger(identity)!; store.markTriggerAdmitted(identity, fifthClaim.token, "task-5");
    const fifthAuthority = { ...authority, triggerMessageId: "m5", groupRevision: group.revision, replyMode: "automatic" as const };
    store.insertDelivery({ ...oldDraft, id: randomUUID(), taskId: "task-5", authority: fifthAuthority, status: "accepted" });
    expect(store.noticeForTask("task-5", fifthAuthority, "resource_changed")).toBeNull();
    await delivery.drain(); await consumer.drain();
  } finally { removeBuiltinFixture(root); control.close(); rmSync(root, { recursive: true, force: true }); }
});

test("real service rejects unsafe host targets before model dispatch, including an ENV-only owner pin", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "twin-service-gate-")));
  const previous = process.env.VOXLOOM_NATIVE_CLI_USER_ID;
  const originalGetuid = process.getuid!, originalGeteuid = process.geteuid!;
  const group = { identity: { ownerAccountId: owner }, hostExecutionAuthorized: true } as never;
  const trigger = { type: "message", conversationId: "room", messageId: "m", senderId: "member", text: "do work" } as never;
  let calls = 0;
  const link = { isLive: () => true, dispatchRun: async () => { calls++; throw Error("unexpected"); } } as never;
  const { resolvePaths } = await import("../src/config/paths.ts");
  const make = (overrides: Record<string, unknown> = {}) => new PersonalToolsService({ platformRoot: root, isUserEnabled: () => true, resolveAgent: () => null, nativeCliOwner: () => null,
    execution: { paths: resolvePaths(root), executor: { mode: "local", link: () => link, boundaryVerified: () => true } }, ...overrides } as never);
  const reject = async (service: PersonalToolsService, selected = group) => {
    try { await expect(service.twinAdmissionPort(owner, { list: () => [] }).admit({ group: selected, trigger, context: [] })).rejects.toMatchObject({ reason: "resource_unavailable" }); }
    finally { service.close(); }
  };
  try {
    process.env.VOXLOOM_NATIVE_CLI_USER_ID = owner;
    await reject(make());
    process.env.VOXLOOM_NATIVE_CLI_USER_ID = "22222222-2222-4222-8222-222222222222";
    await reject(make({ nativeCliOwner: () => owner }));
    process.env.VOXLOOM_NATIVE_CLI_USER_ID = owner;
    await reject(make({ nativeCliOwner: () => owner }), { identity: { ownerAccountId: owner }, hostExecutionAuthorized: false } as never);
    await reject(make({ nativeCliOwner: () => owner, rehearsal: true }));
    await reject(make({ nativeCliOwner: () => owner, execution: { paths: resolvePaths(root), executor: { mode: "isolated", link: () => link } } }));
    await reject(make({ nativeCliOwner: () => owner, execution: { paths: resolvePaths(root), executor: { mode: "local", link: () => link, requireDedicated: () => true } } }));
    await reject(make({ nativeCliOwner: () => owner, execution: { paths: resolvePaths(root), executor: { mode: "local", link: () => ({ isLive: () => false }) } } }));
    const rootService = make({ nativeCliOwner: () => owner });
    process.getuid = () => 0;
    await reject(rootService);
    process.getuid = originalGetuid;
    const effectiveRootService = make({ nativeCliOwner: () => owner });
    process.geteuid = () => 0;
    await reject(effectiveRootService);
    process.geteuid = originalGeteuid;
    expect(calls).toBe(0);
  } finally {
    process.getuid = originalGetuid; process.geteuid = originalGeteuid;
    if (previous === undefined) delete process.env.VOXLOOM_NATIVE_CLI_USER_ID; else process.env.VOXLOOM_NATIVE_CLI_USER_ID = previous;
    removeBuiltinFixture(root); rmSync(root, { recursive: true, force: true });
  }
});
