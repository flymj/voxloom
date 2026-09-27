import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { REGISTRY_SCHEMA_VERSION, Registry } from "../src/storage/registry.ts";
import { robotTokenFingerprint } from "../src/notify/robot-store.ts";

const roots: string[] = [];
const registries: Registry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) { try { registry.close(); } catch { /* closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function open(path?: string) {
  const file = path ?? join((() => { const root = mkdtempSync(join(tmpdir(), "vox-robot-ann-")); roots.push(root); return root; })(), "registry.sqlite");
  const registry = Registry.open(file);
  registries.push(registry);
  return { registry, path: file, store: registry.announcements(), robots: registry.notifyRobots() };
}

function robotFixture(registry: Registry, name = "运维群", rate = 15) {
  const robots = registry.notifyRobots();
  const agent = registry.createAgent({ displayName: "发布助手", modelId: "fixture:model" });
  const robot = robots.createRobot({
    displayName: name,
    securityMode: "sign",
    secretRef: `notify-robot:${crypto.randomUUID()}`,
    secretGeneration: 1,
    tokenFingerprint: robotTokenFingerprint(crypto.randomUUID()),
    ratePerMinute: rate,
  });
  const binding = robots.bind({ agentId: agent.agentId, robotId: robot.robotId });
  return { agent, robot, binding };
}

const conversation = (id: string) => ({
  targetId: `target-${id}`,
  installationId: `installation-${id}`,
  provider: "dingtalk" as const,
  connectionId: "connection-1",
  conversationId: `conversation-${id}`,
  conversationKind: "group" as const,
  senderId: `sender-${id}`,
  displayName: id,
});

function robotDraft(store: ReturnType<typeof open>["store"], f: ReturnType<typeof robotFixture>, id: string, now: number, extra: Record<string, unknown> = {}) {
  return store.createDraft({
    commandId: `draft-${id}`,
    announcementId: id,
    agentId: f.agent.agentId,
    agentRevision: f.agent.revision,
    agentDisplayName: f.agent.displayName,
    prompt: "构建完成",
    body: "全部通过",
    title: "构建完成",
    links: [{ title: "查看详情", url: "https://ci.example.com/1" }],
    targets: [{ kind: "robot", targetId: `t-${id}`, bindingId: f.binding.bindingId, robotId: f.robot.robotId, displayName: f.robot.displayName }],
    now,
    ...extra,
  });
}

describe("registry v43", () => {
  test("upgrades a v42 announcement history without losing rows, events or sequence", () => {
    const first = open();
    const store = first.store;
    store.createDraft({
      commandId: "legacy-draft", announcementId: "legacy", agentId: "agent-1", agentRevision: 1,
      agentDisplayName: "Legacy", prompt: "p", body: "b", targets: [conversation("a")], now: 10,
    });
    store.confirm({ commandId: "legacy-confirm", announcementId: "legacy", expectedRevision: 1, now: 11 });
    const before = store.get("legacy")!;
    const events = store.listEvents("legacy");
    first.registry.close();
    registries.splice(registries.indexOf(first.registry), 1);

    // Rewind the three rebuilt tables to their exact v42 shape.
    const legacy = new Database(first.path);
    legacy.exec(`
      CREATE TABLE s42 AS SELECT announcement_id,target_id,ordinal,installation_id,provider,connection_id,conversation_id,
        conversation_kind,sender_id,display_name,status,attempt_count,lease_owner,lease_until,available_at,provider_message_id,
        last_error,delivered_at,memory_retained,created_at,updated_at FROM agent_announcement_delivery_schedule;
      CREATE TABLE a42 AS SELECT announcement_id,agent_id,agent_revision,agent_display_name,prompt,body,status,revision,
        target_count,delivered_count,failed_count,created_at,confirmed_at,updated_at FROM agent_announcements;
      DROP TABLE agent_announcement_delivery_schedule; DROP TABLE agent_announcements;
      ALTER TABLE s42 RENAME TO agent_announcement_delivery_schedule; ALTER TABLE a42 RENAME TO agent_announcements;
      UPDATE schema_meta SET version=42 WHERE singleton=1;
      UPDATE sqlite_sequence SET seq=1000 WHERE name='agent_announcement_events';
    `);
    legacy.close();

    const upgraded = open(first.path);
    expect(upgraded.registry.schemaVersion()).toBe(REGISTRY_SCHEMA_VERSION);
    expect(REGISTRY_SCHEMA_VERSION).toBe(43);
    const after = upgraded.store.get("legacy")!;
    expect(after).toMatchObject({ status: before.status, origin: "operator", title: "", links: [], request: null });
    expect(after.targets).toEqual([expect.objectContaining({ kind: "conversation", installationId: "installation-a", status: "pending" })]);
    expect(upgraded.store.listEvents("legacy").map((event) => [event.sequence, event.type])).toEqual(events.map((event) => [event.sequence, event.type]));
    upgraded.store.rebuildProjection("legacy");
    expect(upgraded.store.get("legacy")).toEqual(after);
    // The AUTOINCREMENT cursor continues past the copied sequence.
    upgraded.store.createDraft({
      commandId: "next", announcementId: "next", agentId: "agent-1", agentRevision: 1,
      agentDisplayName: "Legacy", prompt: "p", body: "b", targets: [conversation("b")], now: 20,
    });
    expect(upgraded.store.listEvents("next")[0]!.sequence).toBe(1001);
  });

  test("robot targets and Agent requests round-trip through replayable events", () => {
    const { registry, store } = open();
    const f = robotFixture(registry);
    const draft = robotDraft(store, f, "robot-1", 100);
    expect(draft.targets).toEqual([expect.objectContaining({ kind: "robot", robotId: f.robot.robotId, bindingId: f.binding.bindingId, status: "draft" })]);
    expect(draft).toMatchObject({ title: "构建完成", links: [{ title: "查看详情", url: "https://ci.example.com/1" }] });
    expect(() => store.createDraft({
      commandId: "dupe", announcementId: "dupe", agentId: f.agent.agentId, agentRevision: 1, agentDisplayName: "x",
      prompt: "p", body: "b", now: 1,
      targets: [
        { kind: "robot", targetId: "a", bindingId: f.binding.bindingId, robotId: f.robot.robotId, displayName: "x" },
        { kind: "robot", targetId: "b", bindingId: f.binding.bindingId, robotId: f.robot.robotId, displayName: "x" },
      ],
    })).toThrow("unique");
    const request = { installationId: "inst-1", senderId: "u-1", displayName: "张三", sourceKind: "conversation" as const,
      sourceId: "inbox-1", sourceRunId: "run-1", intentAnchor: "none" as const };
    const pending = store.createAgentRequest({
      commandId: "req-1", announcementId: "req-1", agentId: f.agent.agentId, agentRevision: 1, agentDisplayName: "发布助手",
      prompt: "推到运维群", body: "b", title: "t", targets: [{ kind: "robot", targetId: "rt-1", bindingId: f.binding.bindingId, robotId: f.robot.robotId, displayName: "运维群" }],
      request: { ...request, confirmCode: "ABC123", expiresAt: 1_000 }, now: 200, direct: false,
    } as never);
    expect(pending).toMatchObject({ status: "draft", origin: "agent_request", request: { confirmCode: "ABC123", intentAnchor: "none" } });
    expect(() => store.confirm({ commandId: "op", announcementId: "req-1", expectedRevision: 1, now: 201 })).toThrow("only the requester");
    expect(() => store.editDraft({ commandId: "ed", announcementId: "req-1", expectedRevision: 1, body: "x", now: 201 })).toThrow("cannot be edited");
    expect(store.findRequestByCode({ installationId: "inst-1", senderId: "other", code: "abc123" })).toBeNull();
    expect(store.requestCodeExists("inst-1", "abc123")).toBe(true);
    expect(() => store.respondToRequest({ commandId: "x", announcementId: "req-1", installationId: "inst-1", senderId: "other", decision: "confirm", now: 300 }))
      .toThrow("only the requester");
    const found = store.findRequestByCode({ installationId: "inst-1", senderId: "u-1", code: "abc123" })!;
    const confirmed = store.respondToRequest({ commandId: "c", announcementId: found.announcementId, installationId: "inst-1", senderId: "u-1", decision: "confirm", now: 300 });
    expect(confirmed.status).toBe("queued");
    expect(confirmed.targets[0]!.status).toBe("pending");

    const direct = store.createAgentRequest({
      commandId: "req-2", announcementId: "req-2", agentId: f.agent.agentId, agentRevision: 1, agentDisplayName: "发布助手",
      prompt: "推到运维群", body: "b", title: "t", targets: [{ kind: "robot", targetId: "rt-2", bindingId: f.binding.bindingId, robotId: f.robot.robotId, displayName: "运维群" }],
      request: { ...request, intentAnchor: "robot_name" }, now: 400, direct: true,
    } as never);
    expect(direct.status).toBe("queued");

    const late = store.createAgentRequest({
      commandId: "req-3", announcementId: "req-3", agentId: f.agent.agentId, agentRevision: 1, agentDisplayName: "发布助手",
      prompt: "推到运维群", body: "b", title: "t", targets: [{ kind: "robot", targetId: "rt-3", bindingId: f.binding.bindingId, robotId: f.robot.robotId, displayName: "运维群" }],
      request: { ...request, confirmCode: "ZZZ999", expiresAt: 500 }, now: 450, direct: false,
    } as never);
    expect(late.status).toBe("draft");
    expect(store.expireRequests(600)).toBe(1);
    expect(store.get("req-3")!.status).toBe("expired");
    expect(() => store.respondToRequest({ commandId: "late", announcementId: "req-3", installationId: "inst-1", senderId: "u-1", decision: "confirm", now: 601 }))
      .toThrow("no longer pending");
    expect(store.countRequesterRequests({ installationId: "inst-1", senderId: "u-1", since: 0 })).toBe(2);
    expect(store.countBindingRequests({ bindingId: f.binding.bindingId, since: 0 })).toBe(2);

    const snapshot = store.list();
    store.rebuildProjection();
    expect(store.list()).toEqual(snapshot);
  });
});

describe("robot sliding-window throttle in the claim", () => {
  test("never exceeds the robot rate in any 60 s window, across Agents and processes, and never blocks conversations", () => {
    const first = open();
    const second = open(first.path);
    const f = robotFixture(first.registry, "运维群", 2);
    const otherAgent = first.registry.createAgent({ displayName: "另一个助手", modelId: "fixture:model" });
    const otherBinding = first.robots.bind({ agentId: otherAgent.agentId, robotId: f.robot.robotId });
    for (const id of ["r1", "r2", "r3"]) {
      robotDraft(first.store, id === "r3" ? { ...f, agent: otherAgent, binding: otherBinding } : f, id, 10);
      first.store.confirm({ commandId: `confirm-${id}`, announcementId: id, expectedRevision: 1, now: 10 });
    }
    first.store.createDraft({
      commandId: "conv", announcementId: "conv", agentId: f.agent.agentId, agentRevision: 1, agentDisplayName: "x",
      prompt: "p", body: "b", targets: [conversation("c")], now: 20,
    });
    first.store.confirm({ commandId: "confirm-conv", announcementId: "conv", expectedRevision: 1, now: 20 });

    const now = 1_000;
    const lease = 600_000;
    const a = first.store.claimDelivery({ workerId: "w1", leaseMs: lease, now });
    const b = second.store.claimDelivery({ workerId: "w2", leaseMs: lease, now });
    expect([a!.target.kind, b!.target.kind]).toEqual(["robot", "robot"]);
    // Third robot row is throttled; the conversation row is still claimable.
    const c = first.store.claimDelivery({ workerId: "w1", leaseMs: lease, now: now + 1 });
    expect(c!.target.kind).toBe("conversation");
    expect(second.store.claimDelivery({ workerId: "w2", leaseMs: lease, now: now + 2 })).toBeNull();
    expect(first.robots.sendsInWindow(f.robot.robotId, now + 2)).toBe(2);
    expect(first.store.robotNextSlot(f.robot.robotId, now + 2)).toBe(now + 60_000);
    expect(first.store.claimDelivery({ workerId: "w1", leaseMs: lease, now: now + 59_999 })).toBeNull();
    const d = second.store.claimDelivery({ workerId: "w2", leaseMs: lease, now: now + 60_000 });
    expect(d!.target).toMatchObject({ kind: "robot" });
    expect(d!.announcement.announcementId).toBe("r3");
  });

  test("suspended and banned robots hold their rows; a ban refunds the attempt", () => {
    const { registry, store, robots } = open();
    const f = robotFixture(registry);
    robotDraft(store, f, "r1", 10);
    store.confirm({ commandId: "c1", announcementId: "r1", expectedRevision: 1, now: 10 });
    robots.suspendRobot(f.robot.robotId, "sign mismatch", 11);
    expect(store.claimDelivery({ workerId: "w", leaseMs: 1_000, now: 20 })).toBeNull();
    const rotated = robots.updateRobot(f.robot.robotId, robots.getRobot(f.robot.robotId)!.revision, { secretGeneration: 2 });
    expect(rotated.health).toBe("unknown");
    const claimed = store.claimDelivery({ workerId: "w", leaseMs: 1_000, now: 30 })!;
    expect(claimed.target.attemptCount).toBe(1);
    robots.blockRobot(f.robot.robotId, 30 + 600_000, 30);
    store.settleDelivery({ announcementId: "r1", targetId: claimed.target.targetId, workerId: "w", outcome: "throttled",
      providerMessageId: "", error: "errcode 410100", availableAt: 30 + 600_000, now: 30 });
    expect(store.get("r1")!.targets[0]).toMatchObject({ status: "retry", attemptCount: 0, availableAt: 600_030 });
    expect(store.claimDelivery({ workerId: "w", leaseMs: 1_000, now: 500_000 })).toBeNull();
    expect(store.claimDelivery({ workerId: "w", leaseMs: 1_000, now: 600_031 })!.target.attemptCount).toBe(1);
    expect(store.listEvents("r1").map((event) => event.type)).toContain("robot_throttled");
  });

  test("a removed robot's rows stay claimable so they can be dead-lettered", () => {
    const { registry, store, robots } = open();
    const f = robotFixture(registry);
    robotDraft(store, f, "r1", 10);
    store.confirm({ commandId: "c1", announcementId: "r1", expectedRevision: 1, now: 10 });
    robots.deleteRobot(f.robot.robotId, robots.getRobot(f.robot.robotId)!.revision);
    expect(robots.listBindings({ agentId: f.agent.agentId })).toEqual([]);
    expect(store.claimDelivery({ workerId: "w", leaseMs: 1_000, now: 20 })!.target.kind).toBe("robot");
  });
});

describe("robot store", () => {
  test("webhooks are unique, bindings are not part of Agent definitions, and grants are durable", () => {
    const { registry, robots } = open();
    const f = robotFixture(registry);
    expect(() => robots.createRobot({ displayName: "dup", securityMode: "sign", secretRef: "notify-robot:x-dup-000", secretGeneration: 1,
      tokenFingerprint: f.robot.tokenFingerprint })).toThrow("already registered");
    const edited = registry.updateAgent(f.agent.agentId, f.agent.revision, { instructions: "changed" });
    expect(edited.revision).toBe(f.agent.revision + 1);
    expect(robots.activeRobotsForAgent(f.agent.agentId).map((item) => item.robot.robotId)).toEqual([f.robot.robotId]);
    expect(JSON.stringify(registry.getAgentRevision(f.agent.agentId, edited.revision))).not.toContain(f.robot.robotId);
    const disabled = robots.updateBinding(f.binding.bindingId, 1, { enabled: false });
    expect(robots.activeRobotsForAgent(f.agent.agentId)).toEqual([]);
    expect(() => robots.updateBinding(f.binding.bindingId, 1, { enabled: true })).toThrow("revision conflict");
    robots.updateBinding(f.binding.bindingId, disabled.revision, { enabled: true });
    const grant = robots.recordGrant({ clientRequestId: "voxloom:inbox-1", agentId: f.agent.agentId, agentRevision: 2,
      source: "conversation", sourceId: "inbox-1", installationId: "inst-1", senderId: "u-1", senderDisplayName: "张三",
      requestText: "推到运维群", ownerSurface: false });
    expect(robots.getGrant("voxloom:inbox-1")).toEqual(grant);
    expect(() => robots.recordGrant({ ...grant, senderId: "other" })).toThrow("conflicts");
  });
});
