import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { PersonalControlStore } from "../src/accounts/personal-tools/control-store.ts";
import { DwsEventDecoder } from "../src/accounts/personal-tools/digital-twin/dws-port.ts";
import { PersonalToolsService } from "../src/accounts/personal-tools/service.ts";
import { personalWorkspaceScope } from "../src/accounts/personal-tools/workspace-scope.ts";
import { selfOperationStatuses } from "../src/accounts/personal-tools/self-context.ts";
import { taskDeliveryHint } from "../src/accounts/personal-tools/agent-run.ts";
import { installBuiltinFixture, removeBuiltinFixture } from "./helpers/plugin-builtins.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { Registry } from "../src/storage/registry.ts";
import { TwinDelivery, deliveryAuthorityFromAdmission } from "../src/accounts/personal-tools/digital-twin/delivery.ts";
import { TwinTriggerConsumer } from "../src/accounts/personal-tools/digital-twin/admission.ts";

function connectTwin(control: PersonalControlStore, identity: { ownerAccountId: string; organizationId: string; subjectId: string; generation: number }) {
  installBuiltinFixture(control, identity.ownerAccountId, "dws");
  const claim = control.claimProvider(identity.ownerAccountId, "dws", "auth");
  const attempt = randomUUID(), candidate = control.beginCandidate(claim, attempt);
  expect(candidate.generation).toBe(identity.generation);
  control.activateCandidate(claim, attempt, candidate.generation, { subjectId: identity.subjectId, organizationId: identity.organizationId, displayName: "Owner" }, [{ id: "dws", ready: true, reason: null }]);
  control.releaseClaim(claim);
}

function seedEnabledAgent(root: string, owner: string) {
  const paths = prepareAccountTenant(resolvePaths(root), owner).paths, registry = Registry.open(paths.registryDb);
  try { return registry.createAgent({ displayName: "Twin Agent", modelId: "fixture.model", knowloomKbs: [] }); }
  finally { registry.close(); }
}

test("twin delivery describes owner-controlled sending to the original group", () => {
  const hint = taskDeliveryHint({ provider: "digital_twin", connectionScope: "identity", conversationId: "room", messageId: "m1" });
  expect(hint).toContain("owner");
  expect(hint).toContain("group");
  expect(hint).not.toContain("automatically returns");
});

test("owner-sourced group tasks cannot expose or alter the owner's self configuration", () => {
  const statuses = selfOperationStatuses({ owned: true, sourceProvider: "digital_twin" as never });
  expect(statuses.find(item => item.op === "describe")?.available).toBe(true);
  expect(statuses.filter(item => item.available).map(item => item.op)).toEqual(["memory_search", "memory_get", "describe"]);
});

test("twin group and grant partitions never share a personal or another group workspace", () => {
  const agent = { ownerAccountId: "owner", agentId: "agent", revision: 1 };
  const base = { accountId: "owner", agent };
  const twin = { provider: "digital_twin" as const, connectionScope: "identity-1", conversationId: "group-a", messageId: "m1" };
  const scope = (source: typeof twin | {provider: "web"; connectionScope: string; conversationId: string; messageId: string}, partition?: string) => personalWorkspaceScope({ ...base, source, ...(partition === undefined ? {} : { partition }) }).contextKey;
  expect(scope(twin, "grant-1")).not.toBe(scope({ ...twin, conversationId: "group-b" }, "grant-1"));
  expect(scope(twin, "grant-1")).not.toBe(scope(twin, "grant-2"));
  expect(scope(twin, "grant-1")).not.toBe(scope({ provider: "web", connectionScope: "web", conversationId: "owner", messageId: "m1" }));
});

test("trusted twin admission retains the real sender and reuses the task after a crash before settlement", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-admit-")));
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "owner-subject", generation: 1 };
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const service = new PersonalToolsService({ platformRoot: path, isUserEnabled: () => true, nativeCliOwner: () => identity.ownerAccountId, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: resolvePaths(path), executor: { mode: "local", link: () => ({ isLive: () => true } as never), boundaryVerified: () => true } } });
  try {
    connectTwin(control, identity);
    const store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1000);
    const [selected] = store.selectGroups(identity, [candidate!.id], 1001);
    const group = store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const message = { conversationId: "room", messageId: "m1", senderId: "external-open-id", senderName: "Alice", text: "help" };
    const now = Date.now();
    store.ingest(identity, { type: "message", ...message }, "self", now, 1);
    store.ingest(identity, { type: "mention", ...message }, "self", now, 1);
    const claim = store.claimTrigger(identity, now + 1, 1000)!;
    expect(typeof (service as any).admitDigitalTwinTask).toBe("function");
    expect(typeof (service as any).twinAdmissionPort).toBe("function");
    const input = { group, trigger: claim.record, agent: { ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 1 } };
    const first = await (service as any).admitDigitalTwinTask(input);
    store.ingest(identity, { type: "message", conversationId: "room", messageId: "later", senderId: "someone", text: "new context" }, "self", now + 2);
    const retried = await (service as any).admitDigitalTwinTask(input);
    expect(retried.request.requestId).toBe(first.request.requestId);
    expect(first.request.source.provider).toBe("digital_twin");
    expect(control.twinCleanupState(identity.ownerAccountId, first.request.requestId).request.source.digitalTwin).toMatchObject({ replyMode: "approval", groupRevision: group.revision });
    expect(control.readRequester(identity.ownerAccountId, first.request.requestId)).toMatchObject({ kind: "twin_member", subject_id: "external-open-id", organization_id: "org", display_name: "Alice" });
    const port = (service as any).twinAdmissionPort(identity.ownerAccountId, { list: () => [{ ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 1 }] });
    expect((await port.admit({ group, trigger: claim.record, context: [] })).taskId).toBe(first.request.requestId);
    await expect((service as any).admitDigitalTwinTask({ ...input, trigger: { ...input.trigger, senderId: "forged" } })).rejects.toThrow();
    await expect(service.admitDigitalTwinTask({ ...input, agent: { ...input.agent, ownerAccountId: "22222222-2222-4222-8222-222222222222" } })).rejects.toThrow();
    await expect(service.admitDigitalTwinTask({ ...input, group: { ...group, id: "unselected" } })).rejects.toThrow();
    expect(port.isCurrent(first.request.requestId)).toBe(true);
    const savedSource=control.readRequest(identity.ownerAccountId,first.request.requestId).source,rawSource=new Database(join(path,"control/personal-tools.sqlite"));
    rawSource.query("UPDATE personal_requests SET source_json=? WHERE request_id=?").run(JSON.stringify({...savedSource,digitalTwin:{...savedSource.digitalTwin,version:3}}),first.request.requestId);
    expect(port.isCurrent(first.request.requestId)).toBe(false);
    rawSource.query("UPDATE personal_requests SET source_json=? WHERE request_id=?").run(JSON.stringify(savedSource),first.request.requestId);rawSource.close();
    expect(port.snapshot(first.request.requestId)).toMatchObject({ identity, conversationId: "room", triggerMessageId: "m1", senderId: "external-open-id", configRevision: 2, groupRevision: group.revision, replyMode: "approval", agentId: "agent", agentRevision: 1 });
    const taskId=first.request.requestId,digest=createHash("sha256").update("answer").digest("hex"),source={taskId,runRound:0,sourceSeq:0};
    expect(port.isResultCurrent(taskId,digest)).toBe(false);
    service.runEventLog.appendBatch(taskId,identity.ownerAccountId,true,[{source,event:{kind:"body.commit",outputId:"result",text:"  answer\u0001  "}},{source,event:{kind:"terminal",code:"completed",resultOutputId:"result"}}],"completed");
    const restarted=new PersonalToolsService({platformRoot:path,isUserEnabled:()=>true,nativeCliOwner:()=>identity.ownerAccountId,resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:["dws.doc.search"]}),execution:{paths:resolvePaths(path),executor:{mode:"local",link:()=>null,boundaryVerified:()=>true}}});
    try {
      const resultPort=restarted.twinAdmissionPort(identity.ownerAccountId,{list:()=>[{ownerAccountId:identity.ownerAccountId,agentId:"agent",revision:1}]});
      expect(await restarted.channelTaskOutcome(identity.ownerAccountId,taskId)).toMatchObject({status:"completed",resultText:"answer"});
      expect(resultPort.isResultCurrent!(taskId,digest)).toBe(true);
      expect(resultPort.isResultCurrent!(taskId,createHash("sha256").update("changed").digest("hex"))).toBe(false);
      const slot=control.reserveRuntimeStart(identity.ownerAccountId,taskId,control.readRequest(identity.ownerAccountId,taskId).revision);
      expect(resultPort.isResultCurrent!(taskId,digest)).toBe(false);control.cancelReservedRuntime(slot);
      expect(resultPort.isResultCurrent!(taskId,digest)).toBe(true);
      const consumer=new TwinTriggerConsumer(store,identity,resultPort);
      const firstDelivery=new TwinDelivery(store,consumer,deliveryAuthorityFromAdmission(resultPort),()=>({send:async()=>({status:"failed",reason:"unexpected"})}));
      const draft=(await firstDelivery.onTaskResult(taskId,{status:"completed",text:"answer"}))!;
      expect(draft.status).toBe("awaiting_approval");await firstDelivery.drain();await consumer.drain();
      restarted.close();
      const reopened=new PersonalToolsService({platformRoot:path,isUserEnabled:()=>true,nativeCliOwner:()=>identity.ownerAccountId,resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:["dws.doc.search"]}),execution:{paths:resolvePaths(path),executor:{mode:"local",link:()=>null,boundaryVerified:()=>true}}});
      try {
        const reopenedPort=reopened.twinAdmissionPort(identity.ownerAccountId,{list:()=>[{ownerAccountId:identity.ownerAccountId,agentId:"agent",revision:1}]});
        const reopenedConsumer=new TwinTriggerConsumer(store,identity,reopenedPort);let sends=0;
        const delivery=new TwinDelivery(store,reopenedConsumer,deliveryAuthorityFromAdmission(reopenedPort),permits=>({send:async(identity,input)=>{if(!permits.acquire({identity,input})?.isCurrent())throw Error("denied");sends++;return {status:"accepted"};}}));
        expect((await delivery.decide(identity.ownerAccountId,draft.id,{revision:draft.revision,digest:draft.digest,decision:"approve"})).status).toBe("accepted");
        expect(sends).toBe(1);await delivery.drain();await reopenedConsumer.drain();
        reopened.runEventLog.appendBatch(taskId,identity.ownerAccountId,true,[{source,event:{kind:"terminal",code:"failed"}}],"failed");
        expect(reopenedPort.isCurrent!(taskId)).toBe(true);expect(reopenedPort.isResultCurrent!(taskId,digest)).toBe(false);
        expect(store.deliveryDraft(draft.id)?.status).toBe("accepted");
        reopened.runEventLog.appendBatch(taskId,identity.ownerAccountId,true,[{source:{taskId:"other-task",runRound:0,sourceSeq:0},event:{kind:"body.commit",outputId:"foreign",text:"answer"}},{source,event:{kind:"terminal",code:"completed",resultOutputId:"foreign"}}],"completed");
        expect(reopenedPort.isResultCurrent!(taskId,digest)).toBe(false);
        reopened.runEventLog.appendBatch(taskId,identity.ownerAccountId,true,[{source,event:{kind:"terminal",code:"completed"}}],"completed");
        expect(reopenedPort.isResultCurrent!(taskId,digest)).toBe(false);
      } finally {reopened.close();}
    } finally {restarted.close();}
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: false }, 2);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 3);
    expect(port.isCurrent(first.request.requestId)).toBe(false);
  } finally { service.close(); control.close(); removeBuiltinFixture(path); }
});

test("group context and trigger input are independently bounded with truncation markers", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-budget-")));
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const service = new PersonalToolsService({ platformRoot: path, isUserEnabled: () => true, nativeCliOwner: () => identity.ownerAccountId, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: resolvePaths(path), executor: { mode: "local", link: () => ({ isLive: () => true } as never), boundaryVerified: () => true } } });
  try {
    connectTwin(control, identity);
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    const group = store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    for (let n = 0; n < 30; n++) store.ingest(identity, { type: "message", conversationId: "room", messageId: `m${n}`, senderId: "sender", text: "你".repeat(5000) }, "self", 100);
    const trigger = { type: "message" as const, conversationId: "room", messageId: "trigger", senderId: "sender", text: "问".repeat(10000) };
    store.ingest(identity, trigger, "self", Date.now(), 1); store.ingest(identity, { ...trigger, type: "mention" }, "self", Date.now(), 1);
    const task = await service.admitDigitalTwinTask({ group, trigger, agent: { ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 1 } });
    expect(Buffer.byteLength(task.input, "utf8")).toBeLessThanOrEqual(65_536);
    expect(task.input).toContain("已截断");
  } finally { service.close(); control.close(); removeBuiltinFixture(path); }
});

test("unreadable attachments carry an explicit marker instead of an empty body", () => {
  const decoder = new DwsEventDecoder();
  const records = decoder.stdout(JSON.stringify({ type: "user_im_message_receive_group", conversation_id: "room", message_id: "m1", sender_open_dingtalk_id: "sender", content: { file: "opaque" } }) + "\n");
  expect(records[0]).toMatchObject({ messageId: "m1", text: "[无法读取的附件或不支持的消息内容]" });
});

test("a mention projection without content leaves the message body unknown", () => {
  const decoder = new DwsEventDecoder();
  const records = decoder.stdout(JSON.stringify({type:"user_im_message_receive_at",conversation_id:"room",message_id:"m",sender_open_dingtalk_id:"person"}) + "\n");
  expect(records).toMatchObject([{type:"mention",text:""}]);
});

test("queued trigger payloads expire after a day and remain deduplicated with a visible reason", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-queue-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1000);
    const [group] = store.selectGroups(identity, [candidate!.id], 1001);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const message = { conversationId: "room", messageId: "m1", senderId: "sender", text: "private payload" };
    store.ingest(identity, { type: "message", ...message }, "self", 2000, 1);
    store.ingest(identity, { type: "mention", ...message }, "self", 2000, 1);
    expect(store.claimTrigger(identity, 2000 + 86_400_000, 1000)).toBeNull();
    expect(store.triggerHistory(identity.ownerAccountId)).toMatchObject([{ messageId: "m1", reason: "expired" }]);
    expect(store.pendingTriggers(identity)).toEqual([]);
    const db = new Database(join(path, "control/personal-tools.sqlite"), { readonly: true });
    try {
      expect(db.query("SELECT message_json FROM twin_events WHERE message_id='m1'").get()).toEqual({ message_json: null });
      expect(db.query("SELECT message_json FROM twin_context WHERE message_id='m1'").get()).toMatchObject({ message_json: expect.stringContaining("private payload") });
    } finally { db.close(); }
    expect(store.ingest(identity, { type: "mention", ...message }, "self", 2001 + 86_400_000)).toBeNull();
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("an idle consumer expires pending payloads without another event or claim", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-idle-retention-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "payload" };
    const queuedAt = Date.now() - 86_400_000 + 100;
    store.ingest(identity, { type: "message", ...event }, "self", queuedAt, 1); store.ingest(identity, { type: "mention", ...event }, "self", queuedAt, 1);
    const { TwinTriggerConsumer } = await import("../src/accounts/personal-tools/digital-twin/admission.ts");
    const consumer = new TwinTriggerConsumer(store, identity, { admit: async () => ({ taskId: "unused" }), cancel: async () => {}, result: async () => ({ status: "failed", text: null }) });
    expect(typeof (consumer as any).startRetention).toBe("function");
    const stop = (consumer as any).startRetention();
    try {
      await Bun.sleep(180);
      expect(store.pendingTriggers(identity)).toEqual([]);
      expect(store.triggerHistory(identity.ownerAccountId)).toMatchObject([{ messageId: "m1", reason: "expired" }]);
    } finally { stop(); }
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("settling a trigger erases its queue payload but retains the bounded group context", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-settle-context-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [group] = store.selectGroups(identity, [candidate!.id], 2);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "visible group message" };
    store.ingest(identity, { type: "message", ...event }, "self", 100, 1);
    store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
    const claim = store.claimTrigger(identity, 101, 1000)!;
    store.settleTrigger(identity, claim.token, 102);
    expect(store.pendingTriggers(identity)).toEqual([]);
    expect(store.context(identity, "room")).toMatchObject([event]);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("a claimed trigger blocks another claim in its group until the first finishes", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-serial-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [group] = store.selectGroups(identity, [candidate!.id], 2);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    for (const id of ["m1", "m2"]) {
      const event = { conversationId: "room", messageId: id, senderId: "sender", text: id };
      store.ingest(identity, { type: "message", ...event }, "self", 100, 1);
      store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
    }
    const claim = store.claimTrigger(identity, 101, 1000)!;
    expect(store.claimTrigger(identity, 102, 1000)).toBeNull();
    expect(typeof (store as any).markTriggerAdmitted).toBe("function");
    (store as any).markTriggerAdmitted(identity, claim.token, "task-1", 102);
    store.settleTrigger(identity, claim.token, 103);
    expect(store.claimTrigger(identity, 104, 1000)).toBeNull();
    const restarted = PersonalControlStore.open(path, { isUserEnabled: () => true });
    try {
      expect(restarted.digitalTwins().activeTriggers(identity)).toMatchObject([{ conversationId: "room", messageId: "m1", senderId: "sender", taskId: "task-1" }]);
      restarted.digitalTwins().completeAdmittedTrigger(identity, "room", "task-1");
    } finally { restarted.close(); }
    expect(store.claimTrigger(identity, 105, 1000)?.record.messageId).toBe("m2");
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("a pending run in one group does not block a different selected group", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-parallel-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const candidates = store.saveCandidates(identity, [{ conversationId: "a", name: "A" }, { conversationId: "b", name: "B" }], 1);
    const groups = store.selectGroups(identity, candidates.map(item => item.id), 2);
    for (const group of groups) store.updateGroup(identity.ownerAccountId, group.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    for (const conversationId of ["a", "b"]) {
      const event = { conversationId, messageId: "m1", senderId: "sender", text: "question" };
      store.ingest(identity, { type: "message", ...event }, "self", 100, 1);
      store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
    }
    const first = store.claimTrigger(identity, 101, 1000)!;
    const second = store.claimTrigger(identity, 102, 1000)!;
    expect([first.record.conversationId, second.record.conversationId].sort()).toEqual(["a", "b"]);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("a reauthorized identity waits for the old task in the same organization and group to close", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-rebind-lock-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [group] = store.selectGroups(identity, [candidate!.id], 2);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
    store.ingest(identity, { type: "message", ...event }, "self", 100, 1); store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
    const claim = store.claimTrigger(identity, 101, 1000)!;
    store.markTriggerAdmitted(identity, claim.token, "task-1", 102); store.settleTrigger(identity, claim.token, 103);
    const rebound = { ...identity, generation: 2 };
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity: rebound }, 2);
    expect(typeof (store as any).activeForOwner).toBe("function");
    expect((store as any).activeForOwner(identity.ownerAccountId)).toMatchObject([{ identity, taskId: "task-1", conversationId: "room" }]);
    const [candidate2] = store.saveCandidates(rebound, [{ conversationId: "room", name: "Room" }], 200);
    const [group2] = store.selectGroups(rebound, [candidate2!.id], 201);
    store.updateGroup(identity.ownerAccountId, group2!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity: rebound, enabled: true }, 3);
    store.ingest(rebound, { type: "message", ...event, messageId: "m2" }, "self", 202, 1);
    store.ingest(rebound, { type: "mention", ...event, messageId: "m2" }, "self", 202, 1);
    expect(store.claimTrigger(rebound, 203, 1000)).toBeNull();
    store.completeAdmittedTrigger(identity, "room", "task-1");
    expect(store.claimTrigger(rebound, 204, 1000)?.record.messageId).toBe("m2");
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("the same conversation string in another organization is not blocked by an older active task", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-other-org-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org-a", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [group] = store.selectGroups(identity, [candidate!.id], 2); store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
    store.ingest(identity, { type: "message", ...event }, "self", 100, 1); store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
    const claim = store.claimTrigger(identity, 101, 1000)!;
    store.markTriggerAdmitted(identity, claim.token, "task-1", 102); store.settleTrigger(identity, claim.token, 103);
    const other = { ...identity, organizationId: "org-b", generation: 2 };
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity: other }, 2);
    const [candidate2] = store.saveCandidates(other, [{ conversationId: "room", name: "Room" }], 200);
    const [group2] = store.selectGroups(other, [candidate2!.id], 201); store.updateGroup(identity.ownerAccountId, group2!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity: other, enabled: true }, 3);
    store.ingest(other, { type: "message", ...event, messageId: "m2" }, "self", 202, 1); store.ingest(other, { type: "mention", ...event, messageId: "m2" }, "self", 202, 1);
    expect(store.claimTrigger(other, 203, 1000)?.record.messageId).toBe("m2");
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("recent context never crosses selected groups or accepts an unselected private conversation", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-context-isolation-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const candidates = store.saveCandidates(identity, [{ conversationId: "a", name: "A" }, { conversationId: "b", name: "B" }], 1);
    for (const group of store.selectGroups(identity, candidates.map(item => item.id), 2)) store.updateGroup(identity.ownerAccountId, group.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    for (const [conversationId, text] of [["a", "A-only"], ["b", "B-only"], ["private", "DM-secret"]]) {
      store.ingest(identity, { type: "message", conversationId: conversationId!, messageId: "m1", senderId: "sender", text: text! }, "self", 100, 1);
    }
    expect(store.context(identity, "a").map(item => item.text)).toEqual(["A-only"]);
    expect(store.context(identity, "b").map(item => item.text)).toEqual(["B-only"]);
    expect(store.context(identity, "private")).toEqual([]);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("consumer persists admission before settlement and restores active work for the result owner", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-consumer-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
    store.ingest(identity, { type: "message", ...event }, "self", 100, 1);
    store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
    const module = await import("../src/accounts/personal-tools/digital-twin/admission.ts").catch(() => null);
    expect(typeof module?.TwinTriggerConsumer).toBe("function");
    let revoked = false, cancelled = 0;
    const port = { admit: async () => ({ taskId: "task-1" }), cancel: async () => { cancelled++; }, result: async () => revoked ? ({ status: "cancelled", text: null, reason: "authority_changed" }) : ({ status: "running", text: null }), isCurrent: () => !revoked };
    const consumer = new module!.TwinTriggerConsumer(store, identity, port);
    expect(await consumer.consumeNext(101)).toMatchObject({ taskId: "task-1", senderId: "sender", messageId: "m1" });
    expect(store.pendingTriggers(identity)).toEqual([]);
    expect(store.activeTriggers(identity)).toMatchObject([{ taskId: "task-1", senderId: "sender" }]);
    expect(await consumer.consumeNext(102)).toBeNull();
    await expect(consumer.complete("room", "task-1", "completed")).rejects.toThrow();
    revoked = true;
    await consumer.reconcileActive();
    expect(cancelled).toBe(1);
    expect(consumer.active()).toHaveLength(1);
    expect(await consumer.result("task-1")).toMatchObject({ status: "cancelled", text: null, reason: "authority_changed" });
    await expect(consumer.complete("room", "task-1", "completed")).rejects.toThrow();
    await consumer.complete("room", "task-1", "cancelled");
    expect(store.activeTriggers(identity)).toEqual([]);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("drain fences new calls and joins in-flight admission, result acknowledgement and reconciliation", async () => {
  const { TwinTriggerConsumer } = await import("../src/accounts/personal-tools/digital-twin/admission.ts");
  for (const phase of ["admit", "result", "complete", "reconcile"] as const) {
    const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-drain-")));
    const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
    const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    try {
      const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
      const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1); const [selected] = store.selectGroups(identity, [candidate!.id], 2); store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
      const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
      store.ingest(identity, { type: "message", ...event }, "self", 100, 1); store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
      let release!: () => void, entered!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; }); const started = new Promise<void>(resolve => { entered = resolve; });
      const wait = async () => { entered(); await blocked; };
      const port = { admit: async () => { if (phase === "admit") await wait(); return { taskId: "task-1" }; }, cancel: async () => { if (phase === "reconcile") await wait(); }, result: async () => { if (phase === "result" || phase === "complete") await wait(); return { status: "completed", text: "done" }; }, isCurrent: () => phase !== "reconcile" };
      const consumer = new TwinTriggerConsumer(store, identity, port);
      let work: Promise<unknown>;
      if (phase === "admit") work = consumer.consumeNext(101);
      else { await consumer.consumeNext(101); work = phase === "result" ? consumer.result("task-1") : phase === "complete" ? consumer.complete("room", "task-1", "completed") : consumer.reconcileActive(); }
      await started;
      let drained = false; const draining = consumer.drain().then(() => { drained = true; });
      await Bun.sleep(0); expect(drained).toBe(false);
      await expect(consumer.consumeNext(102)).rejects.toThrow("twin_consumer_stopped");
      await expect(consumer.result("task-1")).rejects.toThrow("twin_consumer_stopped");
      await expect(consumer.complete("room", "task-1", "completed")).rejects.toThrow("twin_consumer_stopped");
      await expect(consumer.reconcileActive()).rejects.toThrow("twin_consumer_stopped");
      expect(() => consumer.reconcilePending()).toThrow("twin_consumer_stopped");
      expect(() => consumer.active()).toThrow("twin_consumer_stopped");
      expect(() => consumer.recoverActive()).toThrow("twin_consumer_stopped");
      expect(() => consumer.startRetention()).toThrow("twin_consumer_stopped");
      release(); await work; await draining; expect(drained).toBe(true);
      control.close();
      await expect(consumer.consumeNext()).rejects.toThrow("twin_consumer_stopped");
      expect(() => consumer.recoverActive()).toThrow("twin_consumer_stopped");
    } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
  }
});

test("consumer reuses the actual persisted task after a crash between admission and settlement", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-consumer-replay-")));
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const service = new PersonalToolsService({ platformRoot: path, isUserEnabled: () => true, nativeCliOwner: () => identity.ownerAccountId, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: resolvePaths(path), executor: { mode: "local", link: () => ({ isLive: () => true } as never), boundaryVerified: () => true } } });
  try {
    connectTwin(control, identity);
    const store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    const group = store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
    const now = Date.now();
    store.ingest(identity, { type: "message", ...event }, "self", now, 1);
    store.ingest(identity, { type: "mention", ...event }, "self", now, 1);
    const port = service.twinAdmissionPort(identity.ownerAccountId, { list: () => [{ ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 1 }] });
    const claim = store.claimTrigger(identity, now + 1, 1000)!;
    const original = await port.admit({ group, trigger: claim.record, context: [] });
    expect(store.activeTriggers(identity)).toMatchObject([{ taskId: original.taskId, messageId: "m1", senderId: "sender" }]);
    store.expirePending(identity.ownerAccountId, now + 86_400_000);
    expect(store.triggerHistory(identity.ownerAccountId).some(item => item.messageId === "m1" && item.reason === "expired")).toBe(false);
    store.ingest(identity, { type: "message", ...event, messageId: "later" }, "self", now + 2);
    const { TwinTriggerConsumer } = await import("../src/accounts/personal-tools/digital-twin/admission.ts");
    const consumer = new TwinTriggerConsumer(store, identity, port);
    await consumer.reconcileActive();
    expect(consumer.recoverActive()).toMatchObject([{ taskId: original.taskId, messageId: "m1", senderId: "sender" }]);
    expect(store.pendingTriggers(identity)).toEqual([]);
    expect((await service.tasks(identity.ownerAccountId, 20))).toHaveLength(1);
    expect(consumer.active()).toMatchObject([{ taskId: original.taskId }]);
  } finally { service.close(); control.close(); removeBuiltinFixture(path); }
});

test("configuration changed by the final resolver callback rolls back admission and creates no active lock", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-admit-race-")));
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  let calls = 0, invalidate = () => {};
  const service = new PersonalToolsService({ platformRoot: path, isUserEnabled: () => true, nativeCliOwner: () => identity.ownerAccountId, resolveAgent: () => { if (++calls === 2) invalidate(); return { revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }; }, execution: { paths: resolvePaths(path), executor: { mode: "local", link: () => ({ isLive: () => true } as never), boundaryVerified: () => true } } });
  try {
    connectTwin(control, identity);
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    const group = store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
    const now = Date.now(); store.ingest(identity, { type: "message", ...event }, "self", now, 1); store.ingest(identity, { type: "mention", ...event }, "self", now, 1);
    invalidate = () => { store.updateGroup(identity.ownerAccountId, group.id, { enabled: false }, group.revision); };
    await expect(service.admitDigitalTwinTask({ group, trigger: store.pendingTriggers(identity)[0]!, agent: { ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 1 } })).rejects.toThrow();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(await service.tasks(identity.ownerAccountId, 20)).toEqual([]);
    expect(store.activeForOwner(identity.ownerAccountId)).toEqual([]);
  } finally { service.close(); control.close(); removeBuiltinFixture(path); }
});

test("revoked unstarted task produces only a cancellation acknowledgement and then releases its group", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-cancel-ack-")));
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const service = new PersonalToolsService({ platformRoot: path, isUserEnabled: () => true, nativeCliOwner: () => identity.ownerAccountId, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: resolvePaths(path), executor: { mode: "local", link: () => ({ isLive: () => true } as never), boundaryVerified: () => true } } });
  try {
    connectTwin(control, identity);
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    const group = store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
    const now = Date.now();
    store.ingest(identity, { type: "message", ...event }, "self", now, 1); store.ingest(identity, { type: "mention", ...event }, "self", now, 1);
    const { TwinTriggerConsumer } = await import("../src/accounts/personal-tools/digital-twin/admission.ts");
    const consumer = new TwinTriggerConsumer(store, identity, service.twinAdmissionPort(identity.ownerAccountId, { list: () => [{ ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 1 }] }));
    const active = await consumer.consumeNext(now + 1);
    store.updateGroup(identity.ownerAccountId, group.id, { enabled: false }, group.revision);
    await consumer.reconcileActive();
    expect(await consumer.result(active!.taskId)).toEqual({ status: "cancelled", text: null, reason: "authority_changed" });
    await consumer.complete("room", active!.taskId, "cancelled");
    expect(consumer.active()).toEqual([]);
  } finally { service.close(); control.close(); removeBuiltinFixture(path); }
});

test("trigger admission refuses a changed Agent revision and missing captured revision", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-agent-revision-")));
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const service = new PersonalToolsService({ platformRoot: path, isUserEnabled: () => true, nativeCliOwner: () => identity.ownerAccountId, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: resolvePaths(path), executor: { mode: "local", link: () => ({ isLive: () => true } as never), boundaryVerified: () => true } } });
  try {
    connectTwin(control, identity);
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    const group = store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
    const now = Date.now();
    store.ingest(identity, { type: "message", ...event }, "self", now, 1);
    store.ingest(identity, { type: "mention", ...event }, "self", now, 1);
    await expect(service.admitDigitalTwinTask({ group, trigger: store.pendingTriggers(identity)[0]!, agent: { ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 2 } })).rejects.toThrow();
    const missing = { ...event, messageId: "m2" };
    store.ingest(identity, { type: "message", ...missing }, "self", now + 1);
    store.ingest(identity, { type: "mention", ...missing }, "self", now + 1);
    expect(store.pendingTriggers(identity).map(item => item.messageId)).not.toContain("m2");
    expect(store.triggerHistory(identity.ownerAccountId)).toContainEqual(expect.objectContaining({ messageId: "m2", reason: "agent_evidence_missing" }));
    const { TwinTriggerConsumer } = await import("../src/accounts/personal-tools/digital-twin/admission.ts");
    const consumer = new TwinTriggerConsumer(store, identity, service.twinAdmissionPort(identity.ownerAccountId, { list: () => [{ ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 2 }] }));
    consumer.reconcilePending(now + 2);
    expect(store.pendingTriggers(identity)).toEqual([]);
    expect(store.triggerHistory(identity.ownerAccountId)).toContainEqual(expect.objectContaining({ messageId: "m1", reason: "agent_changed" }));
    const fresh = { ...event, messageId: "m3" };
    store.ingest(identity, { type: "message", ...fresh }, "self", now + 3, 2);
    store.ingest(identity, { type: "mention", ...fresh }, "self", now + 3, 2);
    expect((await consumer.consumeNext(now + 4))?.messageId).toBe("m3");
  } finally { service.close(); control.close(); removeBuiltinFixture(path); }
});

test("a configured identity without a connected matching DWS generation cannot admit work", async () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-identity-missing-")));
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const service = new PersonalToolsService({ platformRoot: path, isUserEnabled: () => true, nativeCliOwner: () => identity.ownerAccountId, resolveAgent: () => ({ revision: 1, catalogRevision: 1, actionIds: ["dws.doc.search"] }), execution: { paths: resolvePaths(path), executor: { mode: "local", link: () => ({ isLive: () => true } as never), boundaryVerified: () => true } } });
  try {
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    const group = store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
    store.ingest(identity, { type: "message", ...event }, "self", 100, 1); store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
    await expect(service.admitDigitalTwinTask({ group, trigger: store.pendingTriggers(identity)[0]!, agent: { ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 1 } })).rejects.toThrow();
    const { TwinTriggerConsumer } = await import("../src/accounts/personal-tools/digital-twin/admission.ts");
    const consumer = new TwinTriggerConsumer(store, identity, service.twinAdmissionPort(identity.ownerAccountId, { list: () => [{ ownerAccountId: identity.ownerAccountId, agentId: "agent", revision: 1 }] }));
    consumer.reconcilePending(101);
    expect(store.pendingTriggers(identity)).toEqual([]);
    expect(store.triggerHistory(identity.ownerAccountId)).toMatchObject([{ messageId: "m1", reason: "identity_changed" }]);
  } finally { service.close(); control.close(); removeBuiltinFixture(path); }
});

test("MCP approval audit is durable, idempotent and scoped to identity, group and level", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-mcp-audit-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins() as any;
    expect(typeof store.recordMcpDecision).toBe("function");
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [group] = store.selectGroups(identity, [candidate.id], 2);
    const row = { identity, groupId: group.id, approvalId: "approval-1", serverId: "server", tool: "write", fingerprint: "fp", level: "write", outcome: "approved", at: 1000 };
    store.recordMcpDecision(row); store.recordMcpDecision(row);
    expect(() => store.recordMcpDecision({ ...row, fingerprint: "other" })).toThrow();
    control.close(); control = PersonalControlStore.open(path, { isUserEnabled: () => true });
    const reopened = control.digitalTwins() as any;
    expect(reopened.countMcpApproved(identity, group.id, "write", 0)).toBe(1);
    expect(reopened.countMcpApproved(identity, "g2", "write", 0)).toBe(0);
    expect(reopened.countMcpApproved({ ...identity, generation: 2 }, group.id, "write", 0)).toBe(0);
    expect(reopened.countMcpApproved(identity, group.id, "high", 0)).toBe(0);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("overflow and group disable erase pending payloads and retain reasons across reopen", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-overflow-")));
  let control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    let store = control.digitalTwins();
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1000);
    const [group] = store.selectGroups(identity, [candidate!.id], 1001);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    for (let n = 0; n < 501; n++) {
      const record = { conversationId: "room", messageId: `m${n}`, senderId: "sender", text: "body" };
      store.ingest(identity, { type: "message", ...record }, "self", 2000, 1);
      store.ingest(identity, { type: "mention", ...record }, "self", 2000, 1);
    }
    expect(store.pendingTriggers(identity)).toHaveLength(500);
    expect(store.triggerHistory(identity.ownerAccountId)).toMatchObject([{ messageId: "m500", reason: "overflow" }]);
    store.updateGroup(identity.ownerAccountId, group!.id, { enabled: false }, 2);
    control.close(); control = PersonalControlStore.open(path, { isUserEnabled: () => true }); store = control.digitalTwins();
    expect(store.pendingTriggers(identity)).toEqual([]);
    expect(store.triggerHistory(identity.ownerAccountId).filter(row => row.reason === "group_changed")).toHaveLength(500);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test("changing group reply mode cancels pending work instead of silently changing its delivery authority", () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "twin-mode-change-")));
  const control = PersonalControlStore.open(path, { isUserEnabled: () => true });
  const identity = { ownerAccountId: "11111111-1111-4111-8111-111111111111", organizationId: "org", subjectId: "subject", generation: 1 };
  try {
    const store = control.digitalTwins(); store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity }, 0);
    store.saveConfig(identity.ownerAccountId, { agentId: "agent", identity, enabled: true }, 1);
    const [candidate] = store.saveCandidates(identity, [{ conversationId: "room", name: "Room" }], 1);
    const [selected] = store.selectGroups(identity, [candidate!.id], 2);
    const group = store.updateGroup(identity.ownerAccountId, selected!.id, { enabled: true, hostExecutionAuthorized: true }, 1);
    const event = { conversationId: "room", messageId: "m1", senderId: "sender", text: "question" };
    store.ingest(identity, { type: "message", ...event }, "self", 100, 1); store.ingest(identity, { type: "mention", ...event }, "self", 100, 1);
    store.updateGroup(identity.ownerAccountId, group.id, { replyMode: "automatic" }, group.revision);
    expect(store.pendingTriggers(identity)).toEqual([]);
    expect(store.triggerHistory(identity.ownerAccountId)).toMatchObject([{ messageId: "m1", reason: "group_changed" }]);
  } finally { control.close(); rmSync(path, { recursive: true, force: true }); }
});

test('instance batch preserves full requests, durable attachments and immutable replay',async()=>{
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-batch-admit-'))),identity={ownerAccountId:'11111111-1111-4111-8111-111111111111',organizationId:'org',subjectId:'person',generation:1};
 const control=PersonalControlStore.open(path,{isUserEnabled:()=>true});const service=new PersonalToolsService({platformRoot:path,isUserEnabled:()=>true,nativeCliOwner:()=>identity.ownerAccountId,resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:['dws.doc.search']}),execution:{paths:resolvePaths(path),executor:{mode:'local',link:()=>({isLive:()=>true} as never),boundaryVerified:()=>true}}});
 try{
  connectTwin(control,identity);const definition=seedEnabledAgent(path,identity.ownerAccountId),instances=control.twinInstances(()=>true),twin=instances.create(identity.ownerAccountId,{name:'A',agentId:definition.agentId,identity,defaultAliases:['a']});
  const [candidate]=instances.saveCandidates(identity.ownerAccountId,twin.id,[{conversationId:'room',name:'Room'}],1);const [group]=instances.selectGroups(identity.ownerAccountId,twin.id,[candidate!.id],2);
  instances.updateGroupRouting(identity.ownerAccountId,twin.id,group!.id,1,{enabled:true,hostExecutionAuthorized:true});instances.update(identity.ownerAccountId,twin.id,1,{enabled:true});
  const receipts=control.twinReceipts(()=>1),now=Date.now(),text='@a '+ '全文'.repeat(30000);
  for(const [id,body] of [['one',text],['two',text],['three','@a second question']])receipts.ingest(identity,{type:'message',conversationId:'room',messageId:id!,senderId:'member',text:body!},'self',now-3000);
  const claim=receipts.claimBatch(identity.ownerAccountId,twin.id,now)!;
  const agent={ownerAccountId:identity.ownerAccountId,agentId:definition.agentId,revision:definition.revision};
  // Caller-supplied records cannot replace the durable source texts.
  const first=await service.admitDigitalTwinInstanceTask({twinId:twin.id,claim:{...claim,records:[{...claim.record,text:'tampered'}]},agent});
  const stored=control.authoritativeRequest(identity.ownerAccountId,first.request.requestId),body=JSON.parse(stored.input);
  expect(body.collection).toEqual({messageCount:3,requestGroupCount:2});expect(body.sourceFile).toBe('group-batch.json');
  expect(stored.source.digitalTwin?.batchMessageIds).toEqual(['one','two','three']);
  const {readPersonalInboundFiles}=await import('../src/media/inbound-file-store.ts');
  const inbox=stored.source.digitalTwin?.batchFilesInboxId;
  expect(inbox).toBeString();const files=readPersonalInboundFiles(path,identity.ownerAccountId,inbox!)!;
  expect(files).toHaveLength(1);const full=JSON.parse(await Bun.file(files[0]!.path).text());
  expect(full.requests[0]).toMatchObject({messageIds:['one','two'],text});expect(full.requests[1].text).toBe('@a second question');
  receipts.ingest(identity,{type:'message',conversationId:'room',messageId:'later',senderId:'member',text:'@a later'},'self',Date.now());
  const replay=await service.admitDigitalTwinInstanceTask({twinId:twin.id,claim,agent});
  expect(replay.request.requestId).toBe(first.request.requestId);expect(replay.input).toBe(stored.input);
  expect(receipts.claimBatch(identity.ownerAccountId,twin.id,Date.now()+3000)).toBeNull();
 }finally{service.close();control.close();removeBuiltinFixture(path);}
});

test('same message and reusable Agent admit separate instance tasks with scoped context',async()=>{
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-multi-admit-'))),identity={ownerAccountId:'11111111-1111-4111-8111-111111111111',organizationId:'org',subjectId:'person',generation:1};
 const control=PersonalControlStore.open(path,{isUserEnabled:()=>true});const service=new PersonalToolsService({platformRoot:path,isUserEnabled:()=>true,nativeCliOwner:()=>identity.ownerAccountId,resolveAgent:()=>({revision:1,catalogRevision:1,actionIds:['dws.doc.search']}),execution:{paths:resolvePaths(path),executor:{mode:'local',link:()=>({isLive:()=>true} as never),boundaryVerified:()=>true}}});
 try{connectTwin(control,identity);const definition=seedEnabledAgent(path,identity.ownerAccountId),instances=control.twinInstances(()=>true),a=instances.create(identity.ownerAccountId,{name:'A',agentId:definition.agentId,identity,defaultAliases:['a']}),b=instances.create(identity.ownerAccountId,{name:'B',agentId:definition.agentId,identity,defaultAliases:['b']});
  for(const twin of [a,b]){const [candidate]=instances.saveCandidates(identity.ownerAccountId,twin.id,[{conversationId:'room',name:'Room'}],1);const [group]=instances.selectGroups(identity.ownerAccountId,twin.id,[candidate!.id],2);instances.updateGroupRouting(identity.ownerAccountId,twin.id,group!.id,1,{enabled:true,hostExecutionAuthorized:true});instances.update(identity.ownerAccountId,twin.id,1,{enabled:true});}
  const receipts=control.twinReceipts(()=>1),event={type:'message' as const,conversationId:'room',messageId:'m',senderId:'member',text:'@a @b task'};receipts.ingest(identity,event,'self',Date.now());const ca=receipts.claimNext(identity.ownerAccountId,a.id,Date.now())!,cb=receipts.claimNext(identity.ownerAccountId,b.id,Date.now())!;
  const agent={ownerAccountId:identity.ownerAccountId,agentId:definition.agentId,revision:definition.revision};const first=await (service as any).admitDigitalTwinInstanceTask({twinId:a.id,claim:ca,agent});
  // Pre-batch releases persisted no batchMessageIds; replay must keep their original input.
  const compatibilityDb=new Database(join(path,'control/personal-tools.sqlite')),compatibilitySource=control.readRequest(identity.ownerAccountId,first.request.requestId).source;
  delete compatibilitySource.digitalTwin!.batchMessageIds;
  compatibilityDb.query('UPDATE personal_requests SET source_json=? WHERE request_id=?').run(JSON.stringify(compatibilitySource),first.request.requestId);compatibilityDb.close();
  receipts.ingest(identity,{type:'message',conversationId:'room',messageId:'later',senderId:'member',text:'additional context'},'self',Date.now());const replay=await (service as any).admitDigitalTwinInstanceTask({twinId:a.id,claim:ca,agent});expect(replay.request.requestId).toBe(first.request.requestId);const second=await (service as any).admitDigitalTwinInstanceTask({twinId:b.id,claim:cb,agent});expect(first.request.requestId).not.toBe(second.request.requestId);expect(control.readRequest(identity.ownerAccountId,first.request.requestId).source.digitalTwin?.twinId).toBe(a.id);expect(control.readRequest(identity.ownerAccountId,second.request.requestId).source.digitalTwin?.twinId).toBe(b.id);const port=service.twinAdmissionPort(identity.ownerAccountId,{list:()=>[{ownerAccountId:identity.ownerAccountId,agentId:definition.agentId,revision:definition.revision}]});expect(port.isCurrent!(first.request.requestId)).toBe(true);expect(port.isCurrent!(second.request.requestId)).toBe(true);const raw=new Database(join(path,'control/personal-tools.sqlite'));const source=control.readRequest(identity.ownerAccountId,second.request.requestId).source;raw.query('UPDATE personal_requests SET source_json=? WHERE request_id=?').run(JSON.stringify({...source,digitalTwin:{...source.digitalTwin,version:3}}),second.request.requestId);expect(port.isCurrent!(second.request.requestId)).toBe(false);raw.close();
 }finally{service.close();control.close();removeBuiltinFixture(path);}
});
