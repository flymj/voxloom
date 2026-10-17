import { expect, test } from "bun:test";
import { normalizeDingTalkCallback } from "../src/channels/dingtalk/payload.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { PLATFORM_OWNER_ACCOUNT_ID, type SubmitIntakeInput } from "../src/accounts/personal-tools/channel-ledger.ts";
import { PRIVATE_TASK_UNAVAILABLE_TEXT } from "../src/dispatch/private-task-intake.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

const payload = { conversationType: "1", conversationId: "conv", msgId: "msg-1", senderStaffId: "staff-1", senderId: "open-1", senderCorpId: "corp-1", senderNick: "Somebody", msgtype: "text", text: { content: "如何使用？" } };

test("DingTalk recipient identity is stamped only from the authenticated connection", () => {
  const raw = JSON.stringify({ ...payload, robotCode: "payload-bot", clientId: "payload-app", recipientClientId: "forged-app", recipientRobotCode: "forged-bot" });
  const first = normalizeDingTalkCallback("c1", raw, 1, { clientId: "authenticated-app-1", robotCode: "authenticated-bot-1" }).event;
  const second = normalizeDingTalkCallback("c2", raw, 1, { clientId: "authenticated-app-2", robotCode: "authenticated-bot-2" }).event;
  expect(first).toMatchObject({ recipientClientId: "authenticated-app-1", recipientRobotCode: "authenticated-bot-1" });
  expect(second).toMatchObject({ recipientClientId: "authenticated-app-2", recipientRobotCode: "authenticated-bot-2" });
  const untrusted = normalizeDingTalkCallback("c1", raw, 1).event;
  expect(untrusted).not.toHaveProperty("recipientClientId");
  expect(untrusted).not.toHaveProperty("recipientRobotCode");
});

function fixture(mode: "conversation" | "private_task" = "private_task", coding = false, conversationKind: "direct" | "group" = "direct", registered = true) {
  const f = makeDispatchFixture();
  const bound = f.bind("conv", "Assistant", "Answer", { conversationKind, ...(coding ? { capabilityPacks: ["assistant", "coding"], codingWorkspace: true } : {}) });
  const installation = mode === "private_task" ? f.registry.setInstallationTaskMode(bound.installationId, mode, bound.revision) : bound;
  const connection = f.registry.getConnection("c1")!;
  const event = normalizeDingTalkCallback("c1", JSON.stringify({ ...payload, conversationType: conversationKind === "direct" ? "1" : "2", isInAtList: true }), 1, connection).event;
  const inputs: SubmitIntakeInput[] = [];
  // R6-2: the host vouches for the sender (registered) or not (open); that alone decides between their own task and the shared read-only run.
  const inspectSender = () => registered ? { bound: true, personalExecution: true, selfRoute: "sender_registered" as const } : { bound: false, personalExecution: false, selfRoute: "sender_open" as const };
  const dispatcher = new Dispatcher({ ...f.dependencies, privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: { inspectSender, async submit(input) { inputs.push(input); return { created: true }; } } } });
  return { f, installation, connection, event, inputs, dispatcher };
}

test("a registered sender's message enters the identity-controlled coordinator without a Runtime Run", async () => {
  const h = fixture();
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.inputs).toHaveLength(1);
  expect(h.inputs[0]).toMatchObject({ sender: { clientId: h.connection.clientId, subjectId: "staff-1" }, ingressRobotCode: h.connection.robotCode });
  expect(h.f.runtime.calls).toEqual([]);
  expect(h.f.runtime.intakeCalls).toEqual([]);
  expect(h.f.workspaceManager.open(h.installation).inboundMessageCount()).toBe(0);
});

test.each((["conversation", "private_task"] as const).flatMap(mode => [false, true].flatMap(coding => (["direct", "group"] as const).map(kind => [mode, coding, kind] as const))))("ordinary DingTalk Q&A needs no binding and keeps only shared read authority (mode=%s, repository=%s, kind=%s)", async (mode, coding, kind) => {
  const h = fixture(mode, coding, kind, false);
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(h.inputs).toEqual([]);
  expect(h.f.runtime.calls).toHaveLength(1);
  const run = h.f.runtime.calls[0]!;
  expect(run.requestedCapabilities).toEqual(["read"]);
  expect(run.hostGrant).toBeUndefined();
  expect(run.sessionScopeId).toContain("public-read");
  expect(h.f.runtime.intakeCalls).toEqual([]);
  if (coding) {
    const repo = h.f.registry.getCodingWorkspace(h.installation.codingWorkspaceId!)!;
    expect(run.repositoryRoot).toBe(repo.rootPath);
    expect(run.repositories).toEqual([{ repositoryId: repo.codingWorkspaceId, rootPath: repo.rootPath, accessMode: "read_only" }]);
  }
});

test("public conversation never resumes a previous write-capable foreground admission", async () => {
  const h = fixture("conversation", true, "direct", false);
  let replayReads = 0;
  Object.assign(h.f.runtime, { prepareForegroundReplay: async () => { replayReads++; throw new Error("old write run must not resume"); } });
  h.f.registry.acceptEvent(h.event);
  await h.dispatcher.tick();
  expect(replayReads).toBe(0);
  expect(h.f.runtime.calls[0]?.requestedCapabilities).toEqual(["read"]);
});

test("persisted normalized inbox identity survives a later bot configuration change and is rejected", async () => {
  const h = fixture();
  h.f.registry.acceptEvent(h.event);
  h.f.registry.configureConnection("c1", { ...h.connection, clientId: "different-app", robotCode: "different-bot" }, h.connection.revision);
  await h.dispatcher.tick();
  expect(h.inputs).toEqual([]);
  expect(h.f.runtime.calls).toEqual([]);
  expect(h.f.channel.sent.map(s => s.message.text)).toEqual([PRIVATE_TASK_UNAVAILABLE_TEXT]);
});

test("an inbox without a trusted recipient client cannot borrow the live connection identity", async () => {
  const h = fixture();
  const { recipientClientId: _client, recipientRobotCode: _bot, ...event } = h.event;
  h.f.registry.acceptEvent(event);
  await h.dispatcher.tick();
  expect(h.inputs).toEqual([]);
  expect(h.f.runtime.calls).toEqual([]);
  expect(h.f.channel.sent.map(s => s.message.text)).toEqual([PRIVATE_TASK_UNAVAILABLE_TEXT]);
});

test("missing trusted bot code remains absent in intake so proactive DM can fail closed", async () => {
  const h = fixture();
  const { recipientRobotCode: _bot, ...event } = h.event;
  h.f.registry.acceptEvent(event);
  await h.dispatcher.tick();
  expect(h.inputs).toHaveLength(1);
  expect(h.inputs[0]).not.toHaveProperty("ingressRobotCode");
  expect(h.inputs[0]!.sender.clientId).toBe(h.connection.clientId);
  expect(h.f.runtime.calls).toEqual([]);
});

test("a persisted foreground replay cannot bypass DingTalk identity routing or select an old Agent revision", async () => {
  const h = fixture();
  const current = h.f.registry.getAgent(h.installation.agentId)!;
  const changed = h.f.registry.updateAgent(current.agentId, current.revision, { instructions: "Current instructions" });
  const accepted = h.f.registry.acceptEvent(h.event);
  let replayReads = 0;
  Object.assign(h.f.runtime, { prepareForegroundReplay: async () => {
    replayReads++;
    return { inboxId: accepted.inboxId, installationId: h.installation.installationId, bindingEpoch: h.installation.bindingEpoch,
      agentId: current.agentId, agentRevision: current.revision, sessionScopeId: "old-scope", runtimeSessionId: "old-session", clientRequestId: "old-request",
      frozenAt: 1, acceptedRunId: "old-run", acceptedAt: 1, allowQuestionReply: true, legacy: true, sourceForgetEpoch: 0,
      admissionFormat: "legacy", admissionSeq: null, submitManifest: null };
  } });
  await h.dispatcher.tick();
  expect(h.inputs).toHaveLength(1);
  expect(h.inputs[0]!.agentRevision).toBe(changed.revision);
  expect(h.f.runtime.calls).toEqual([]);
  expect(replayReads).toBe(0);
});

test("a registered sender runs as themselves even in conversation mode; the shared run never starts", async () => {
  const h = fixture("conversation", true);
  h.f.registry.acceptEvent({ ...h.event, text: "替我修改 rivet 的源码" });
  await h.dispatcher.tick();
  expect(h.inputs).toHaveLength(1);
  expect(h.f.runtime.calls).toEqual([]);
});

test("shared repository reads remain available when personal local execution is disabled", async () => {
  const h = fixture("private_task", true);
  const dispatcher = new Dispatcher({ ...h.f.dependencies, localExecutionDisabled: true,
    privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: { inspectSender: () => ({ bound: false, personalExecution: false, selfRoute: "sender_open" as const }), async submit(input) { h.inputs.push(input); return { created: true }; } } },
  });
  h.f.registry.acceptEvent(h.event);
  await dispatcher.tick();
  expect(h.inputs).toEqual([]);
  expect(h.f.runtime.calls[0]?.requestedCapabilities).toEqual(["read"]);
  expect(h.f.runtime.calls[0]?.repositories?.[0]?.accessMode).toBe("read_only");
});

test("a sender the host cannot vouch for (no inspector) is an open sender: shared read-only run, never a task", async () => {
  const h = fixture("conversation", true, "group", true);
  const dispatcher = new Dispatcher({ ...h.f.dependencies, privateTaskIntake: { hostAccountId: PLATFORM_OWNER_ACCOUNT_ID, port: { async submit(input) { h.inputs.push(input); return { created: true }; } } } });
  h.f.registry.acceptEvent(h.event);
  await dispatcher.tick();
  expect(h.inputs).toEqual([]);
  expect(h.f.runtime.calls).toHaveLength(1);
  expect(h.f.runtime.calls[0]!.requestedCapabilities).toEqual(["read"]);
});
