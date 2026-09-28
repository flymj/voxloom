import { expect, test } from "bun:test";

import { createFeedbackAcceptance } from "../src/app.ts";
import { Dispatcher } from "../src/dispatch/dispatcher.ts";
import { feedbackActorIsHuman } from "../src/knowledge/memory-feedback.ts";
import type { MemoryActor } from "../src/knowledge/memory-lifecycle.ts";
import type { WorkspaceStore } from "../src/workspaces/workspace-store.ts";
import { makeDispatchFixture } from "./helpers/dispatch-fixture.ts";

/**
 * Plan 2.10.2 M5 "👎 反馈" through production boundaries: the Dispatcher
 * answers with frozen memory injections, the feedback acceptance used by
 * the channel adapters records the callback, and the outbound worker
 * delivers the reply.
 */

const operator: MemoryActor = { actorId: null, role: "operator", via: "cli" };

function world() {
  const fixture = makeDispatchFixture();
  const installation = fixture.bind("g1", "Agent", "协助群成员。");
  const store = fixture.workspaceManager.open(installation);
  fixture.registry.addMemorySteward({ installationId: installation.installationId, actorId: "carol", addedBy: "operator:cli" });
  let n = 0;
  const ask = async (text: string) => {
    const inbox = fixture.acceptMention("g1", `m5f-${++n}`, text, "alice");
    await new Dispatcher(fixture.dependencies).tick(Date.now());
    return inbox;
  };
  const feedback = async (inboxId: string, actorId: string, eventId: string, sentiment: "negative" | "positive" = "negative") =>
    await createFeedbackAcceptance(fixture.registry, fixture.workspaceManager)({
      provider: "dingtalk", connectionId: "c1", providerEventId: eventId,
      responseId: fixture.registry.ensureMessageEffect(inboxId).outTrackId, actorId, sentiment, occurredAt: Date.now(),
    });
  const deliver = async () => await new Dispatcher(fixture.dependencies).tick(Date.now());
  return { fixture, installation, store, ask, feedback, deliver };
}

function confirmed(store: WorkspaceStore, title: string, content: string, use: "profile" | "retrieval") {
  const created = store.memory().create({ origin: "operator", sourceRuntimeRunId: `op:${title}`, title, content, learning: null,
    activate: { tier: "confirmed", actor: operator, use }, createdAt: Date.now() });
  if (created.outcome !== "created") throw new Error(created.outcome);
  return created.entry;
}

test("M5 👎 by a member: one retire proposal for the entries the answer used; the reply lists short codes only", async () => {
  const { fixture, store, ask, feedback, deliver } = world();
  const profile = confirmed(store, "周报格式", "周报格式 profilefalcon：三段式", "profile");
  const retrieval = confirmed(store, "端口", "部署端口 portfalcon 是 9443", "retrieval");
  const inbox = await ask("portfalcon 端口是多少");
  const used = store.memoryInjections().list(inbox).filter(row => row.state === "submitted").map(row => row.candidateId);
  expect(new Set(used)).toEqual(new Set([profile.candidateId, retrieval.candidateId]));
  const sentBefore = fixture.channel.sent.length;
  await feedback(inbox, "bob", "fb-1");
  const [action] = store.memoryActions().list();
  expect(action).toMatchObject({ action: "retire", source: "feedback", status: "pending", proposerActorId: "bob",
    sourceEventId: "feedback:dingtalk:fb-1" });
  expect(new Set(action!.targets.map(target => target.candidate_id))).toEqual(new Set(used));
  expect(store.memory().get(profile.candidateId)!.status).toBe("active");
  await deliver();
  const reply = fixture.channel.sent.slice(sentBefore).map(item => item.message.text).join("\n");
  expect(reply).toContain(profile.shortCode);
  expect(reply).toContain(retrieval.shortCode);
  expect(reply).toContain(`确认提议 ${action!.shortCode}`);
  expect(reply).not.toContain("profilefalcon");
  expect(reply).not.toContain("portfalcon");
  // The reply goes to the answer's own conversation.
  expect(fixture.channel.sent.at(-1)!.target.conversationId).toBe("g1");
}, 60_000);

test("M5 👎 by a steward executes the retire at once; the next answer no longer carries the entries", async () => {
  const { store, ask, feedback, deliver, fixture } = world();
  const entry = confirmed(store, "暗号", "部署暗号 stewardfalcon", "profile");
  const inbox = await ask("你好");
  await feedback(inbox, "carol", "fb-steward");
  expect(store.memoryActions().list()[0]).toMatchObject({ status: "applied", decidedByActorId: "carol" });
  expect(store.memory().get(entry.candidateId)!.status).toBe("retired");
  await deliver();
  expect(fixture.channel.sent.at(-1)!.message.text).toContain(`已根据你的反馈撤下这次回答用到的群记忆：\`${entry.shortCode}\``);
  await ask("再问一次");
  expect(fixture.runtime.calls.at(-1)!.instructions.join("\n")).not.toContain("stewardfalcon");
}, 60_000);

test("M5 👎 idempotency: the same callback twice gives one proposal and one reply", async () => {
  const { fixture, store, ask, feedback, deliver } = world();
  confirmed(store, "端口", "部署端口 portfalcon 是 9443", "retrieval");
  const inbox = await ask("portfalcon 端口是多少");
  const before = fixture.channel.sent.length;
  const first = await feedback(inbox, "bob", "fb-dup");
  const second = await feedback(inbox, "bob", "fb-dup");
  expect(first.duplicate).toBe(false);
  expect(second.duplicate).toBe(true);
  await deliver();
  await deliver();
  expect(store.memoryActions().list()).toHaveLength(1);
  expect(fixture.channel.sent.slice(before).filter(item => item.message.text.includes("确认提议"))).toHaveLength(1);
  // A different callback (another person) is its own proposal.
  await feedback(inbox, "dave", "fb-other");
  expect(store.memoryActions().list()).toHaveLength(2);
}, 60_000);

test("M5 👎 replay completes an interrupted first attempt (feedback recorded, proposal missing)", async () => {
  const { store, ask, feedback, fixture } = world();
  confirmed(store, "端口", "部署端口 portfalcon 是 9443", "retrieval");
  const inbox = await ask("portfalcon 端口是多少");
  // First delivery: only the feedback row made it (as if the process died right after).
  store.recordFeedback({ providerEventId: "fb-crash", responseId: fixture.registry.ensureMessageEffect(inbox).outTrackId,
    sourceInboxId: inbox, provider: "dingtalk", actorId: "bob", sentiment: "negative", occurredAt: Date.now(), recordedAt: Date.now() });
  expect(store.memoryActions().list()).toHaveLength(0);
  const replayed = await feedback(inbox, "bob", "fb-crash");
  expect(replayed.duplicate).toBe(true);
  expect(store.memoryActions().list()).toHaveLength(1);
}, 60_000);

test("M5 👎 with memoryPrompts=off records the proposal but sends no reply; 👍 and answers without memory make none", async () => {
  const { fixture, installation, store, ask, feedback, deliver } = world();
  const inboxWithout = await ask("你好");
  await feedback(inboxWithout, "bob", "fb-none");
  expect(store.memoryActions().list()).toHaveLength(0);
  confirmed(store, "端口", "部署端口 portfalcon 是 9443", "retrieval");
  const inbox = await ask("portfalcon 端口是多少");
  await feedback(inbox, "bob", "fb-up", "positive");
  expect(store.memoryActions().list()).toHaveLength(0);
  fixture.registry.setMemoryPrompts({ installationId: installation.installationId, mode: "off", changedBy: "operator:test" });
  const before = fixture.channel.sent.length;
  await feedback(inbox, "bob", "fb-off");
  await deliver();
  expect(store.memoryActions().list()).toHaveLength(1);
  expect(fixture.channel.sent.slice(before)).toEqual([]);
}, 60_000);

test("M5 👎 human rule: actorId plus provider rules, not humanTriggeredEvent", () => {
  const connection = { clientId: "app-1", robotCode: "robot-1" };
  expect(feedbackActorIsHuman({ provider: "dingtalk", actorId: "u-1" }, connection)).toBe(true);
  expect(feedbackActorIsHuman({ provider: "feishu", actorId: "ou_1" }, connection)).toBe(true);
  expect(feedbackActorIsHuman({ provider: "dingtalk", actorId: "  " }, connection)).toBe(false);
  expect(feedbackActorIsHuman({ provider: "dingtalk", actorId: "robot-1" }, connection)).toBe(false);
  expect(feedbackActorIsHuman({ provider: "dingtalk", actorId: "app-1" }, connection)).toBe(false);
  expect(feedbackActorIsHuman({ provider: "workbench", actorId: "operator" }, connection)).toBe(false);
});
