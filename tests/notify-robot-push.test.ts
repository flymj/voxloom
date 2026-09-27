import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inProcess } from "@aerie/agent-core";

import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import type { MessageTarget } from "../src/channels/contracts.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { OutboundMessage } from "../src/domain.ts";
import { RobotPushBroker, RobotPushRefusal, robotPushIntentAnchor } from "../src/notify/robot-push-broker.ts";
import { handleRobotPushCommand, parseRobotPushCommand } from "../src/notify/robot-push-commands.ts";
import { createRobotPushProvider } from "../src/notify/robot-push-provider.ts";
import type { RobotDeliveryOutcome } from "../src/notify/robot-sink.ts";
import { robotTokenFingerprint } from "../src/notify/robot-store.ts";
import { ROBOT_BAN_MS } from "../src/notify/dingtalk-robot.ts";
import { Registry } from "../src/storage/registry.ts";
import { WorkspaceManager } from "../src/workspaces/workspace-manager.ts";

const roots: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) { try { cleanup(); } catch { /* closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(options: { confirmMode?: "intent" | "always"; requestText?: string; ownerSurface?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voxloom-robot-push-"));
  roots.push(root);
  const paths = resolvePaths(root);
  const registry = Registry.open(paths.registryDb);
  const workspaces = new WorkspaceManager(paths.workspacesDir);
  cleanups.push(() => workspaces.close(), () => registry.close());
  const agent = registry.createAgent({ displayName: "发布助手", instructions: "发布。", modelId: "fixture:model" });
  registry.createConnection({
    connectionId: "connection-1", displayName: "DingTalk", clientId: "push-client", robotCode: "robot",
    secretRef: "dingtalk/push", secretGeneration: 1,
  });
  registry.discover({ provider: "dingtalk", connectionId: "connection-1", conversationId: "group-1", conversationKind: "group", displayName: "研发群", seenAt: 1 });
  const installation = registry.bindGroup("connection-1", "group-1", agent.agentId, null);
  registry.acceptEvent({
    provider: "dingtalk", connectionId: "connection-1", transportEventId: "event-1", conversationId: "group-1",
    conversationKind: "group", conversationTitle: "研发群", senderId: "sender-a", senderDisplayName: "小王",
    mentioned: true, messageType: "text", text: "hello", occurredAt: 1, receivedAt: 1,
  });
  const robots = registry.notifyRobots();
  const robot = robots.createRobot({
    displayName: "运维群", aliases: ["ops"], securityMode: "sign", secretRef: "notify-robot:r1", secretGeneration: 1,
    tokenFingerprint: robotTokenFingerprint("token-1"),
  });
  const binding = robots.bind({ agentId: agent.agentId, robotId: robot.robotId, confirmMode: options.confirmMode ?? "intent" });
  robots.recordGrant({
    clientRequestId: "voxloom:c1", agentId: agent.agentId, agentRevision: agent.revision, source: "conversation",
    sourceId: "inbox-1", installationId: installation.installationId, senderId: "sender-a", senderDisplayName: "小王",
    requestText: options.requestText ?? "把构建结果推送到运维群", ownerSurface: options.ownerSurface ?? false,
  });
  let now = 1_000_000;
  const broker = new RobotPushBroker({ registry, now: () => now });
  const context = (call = "call-1") => ({ subject_id: agent.agentId, run_id: "run-1", client_request_id: "voxloom:c1", call_id: call });
  return {
    registry, workspaces, agent, installation, robot, binding, broker, context,
    advance: (ms: number) => { now += ms; return now; },
    now: () => now,
  };
}

const message = { robot: "运维群", title: "构建完成", text: "**全部通过**", links: [{ title: "查看", url: "https://ci.example.com/1" }] };

describe("robot_push broker", () => {
  test("refuses runs without a persisted grant or with another subject", () => {
    const f = fixture();
    expect(() => f.broker.list({ ...f.context(), client_request_id: "voxloom:other" })).toThrow(RobotPushRefusal);
    expect(() => f.broker.send({ ...f.context(), subject_id: "another-agent" }, message)).toThrow(/not allowed/);
  });

  test("lists bound robots with quota and never exposes credentials", () => {
    const f = fixture();
    const listed = f.broker.list(f.context());
    expect(listed).toEqual({ robots: [expect.objectContaining({ name: "运维群", aliases: ["ops"], available: true, requesterRemainingThisHour: 10, robotRemainingToday: 100 })] });
    expect(JSON.stringify(listed)).not.toContain("notify-robot:");
  });

  test("an explicit human push request queues directly and replays by run+call", () => {
    const f = fixture();
    const first = f.broker.send(f.context(), message);
    expect(first).toMatchObject({ status: "queued", robot: "运维群", message_type: "actionCard" });
    const stored = f.registry.announcements().get(first.announcement_id)!;
    expect(stored).toMatchObject({ origin: "agent_request", status: "queued", title: "构建完成" });
    expect(stored.request).toMatchObject({ senderId: "sender-a", intentAnchor: "robot_name", confirmCode: "" });
    expect(f.broker.send(f.context(), message).announcement_id).toBe(first.announcement_id);
    expect(f.broker.send(f.context("call-2"), { ...message, robot: "ops", links: [] })).toMatchObject({ status: "queued", message_type: "markdown" });
  });

  test("without an intent anchor the requester must confirm with a code", () => {
    const f = fixture({ requestText: "总结一下今天的构建" });
    const result = f.broker.send(f.context(), message);
    expect(result.status).toBe("needs_confirmation");
    // The code is shown to the requester by the host, never handed to the model.
    expect(JSON.stringify(result)).not.toMatch(/confirm_code/u);
    const pending = f.registry.announcements().get(result.announcement_id)!;
    expect(pending.status).toBe("draft");
    const code = pending.request!.confirmCode;
    expect(code).toMatch(/^[A-Z2-9]{6}$/u);
    expect(JSON.stringify(result)).not.toContain(code);

    const base = { registry: f.registry, installationId: f.installation.installationId, now: f.now() };
    expect(handleRobotPushCommand({ ...base, senderId: "sender-b", text: `确认推送 ${code}`, inboxId: "i-1" }))
      .toBe("只有发起这次推送的成员可以确认或取消。");
    expect(handleRobotPushCommand({ ...base, senderId: "sender-a", text: "确认推送 ZZZZZZ", inboxId: "i-2" })).toContain("没有找到");
    expect(handleRobotPushCommand({ ...base, senderId: "sender-a", text: `确认推送 ${code.toLowerCase()}`, inboxId: "i-3" }))
      .toContain("已确认");
    expect(f.registry.announcements().get(result.announcement_id)!.status).toBe("queued");
    // Re-processing the same inbound message is idempotent.
    expect(handleRobotPushCommand({ ...base, senderId: "sender-a", text: `确认推送 ${code}`, inboxId: "i-3" })).toContain("已确认");
    expect(handleRobotPushCommand({ ...base, senderId: "sender-a", text: `取消推送 ${code}`, inboxId: "i-4" })).toContain("已经处理过");
  });

  test("confirm_mode always ignores the anchor; expired codes do not send", () => {
    const f = fixture({ confirmMode: "always" });
    const result = f.broker.send(f.context(), message);
    if (result.status !== "needs_confirmation") throw new Error("expected confirmation");
    const code = f.registry.announcements().get(result.announcement_id)!.request!.confirmCode;
    f.advance(31 * 60_000);
    expect(handleRobotPushCommand({
      registry: f.registry, installationId: f.installation.installationId, senderId: "sender-a",
      text: `确认推送 ${code}`, inboxId: "late", now: f.now(),
    })).toContain("已过期");
    expect(f.registry.announcements().expireRequests(f.now())).toBe(1);
    expect(f.registry.announcements().get(result.announcement_id)!.status).toBe("expired");
  });

  test("the owner workbench is always an intent anchor", () => {
    const f = fixture({ requestText: "总结一下", ownerSurface: true });
    expect(f.broker.send(f.context(), message)).toMatchObject({ status: "queued" });
  });

  test("refuses unknown, suspended, invalid-link and over-quota pushes", () => {
    const f = fixture();
    expect(() => f.broker.send(f.context("a"), { ...message, robot: "财务群" })).toThrow(/No bound robot/);
    expect(() => f.broker.send(f.context("b"), { ...message, links: [{ title: "内网", url: "http://10.0.0.1/x" }] })).toThrow(RobotPushRefusal);
    f.registry.notifyRobots().updateBinding(f.binding.bindingId, f.binding.revision, { requesterHourlyQuota: 1 }, f.now());
    f.broker.send(f.context("c"), message);
    expect(() => f.broker.send(f.context("d"), message)).toThrow(/hourly/);
    f.registry.notifyRobots().suspendRobot(f.robot.robotId, "errcode 300001", f.now());
    try {
      f.broker.send(f.context("e"), message);
      throw new Error("expected refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(RobotPushRefusal);
      expect((error as RobotPushRefusal).code).toBe("robot_suspended");
    }
  });

  test("intent anchors come only from the human's own words", () => {
    const robot = { displayName: "运维群", aliases: ["ops"] };
    expect(robotPushIntentAnchor("发到 OPS", robot)).toBe("robot_name");
    expect(robotPushIntentAnchor("把结论推送到群里", robot)).toBe("push_verb");
    expect(robotPushIntentAnchor("总结一下", robot)).toBe("none");
    // Verbs alone, look-alike words and substrings of other names do not anchor.
    for (const text of ["请通知大家", "帮我总结下这份通知", "把报告发给我", "修复登录 bug，改完 push 到 feature 分支",
      "pushState 的用法", "看看 opsgenie 的告警", "推送到远程仓库"]) {
      expect(robotPushIntentAnchor(text, robot)).toBe("none");
    }
    // One-character names or aliases never anchor.
    expect(robotPushIntentAnchor("群里说一下", { displayName: "群", aliases: ["q"] })).toBe("none");
    expect(parseRobotPushCommand("确认推送：ab3def")).toEqual({ decision: "confirm", code: "AB3DEF" });
    expect(parseRobotPushCommand("请确认推送 AB3DEF 吧")).toBeNull();
  });
});

describe("robot_push host capability provider", () => {
  test("maps broker refusals to stable HostCapabilityError codes", async () => {
    const f = fixture();
    const provider = createRobotPushProvider(f.broker);
    expect(provider).toMatchObject({ provider_id: "voxloom.robot-push", namespace: "robot_push" });
    const context = { ...f.context(), provider_id: provider.provider_id, subject_revision: f.agent.revision, session_id: "s", signal: new AbortController().signal };
    await expect(provider.invoke(context, "send", { robot: "运维群", title: "t", text: "b" })).resolves.toMatchObject({ status: "queued" });
    try {
      await provider.invoke({ ...context, call_id: "x" }, "send", { robot: "nope", title: "t", text: "b" });
      throw new Error("expected refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(inProcess.HostCapabilityError);
      expect((error as { code: string }).code).toBe("robot_not_bound");
    }
  });
});

describe("robot delivery scheduler", () => {
  function scheduled(outcomes: RobotDeliveryOutcome[]) {
    const f = fixture();
    const queued = f.broker.send(f.context(), message);
    const sent: Array<{ target: MessageTarget; message: OutboundMessage }> = [];
    const scheduler = new AnnouncementScheduler({
      registry: f.registry,
      workspaces: f.workspaces,
      channels: { async send(target, outbound) { sent.push({ target, message: outbound }); return { providerMessageId: "notice", mode: "proactive" }; } },
      workerId: "robot-worker",
      leaseMs: 60_000,
      maxAttempts: 3,
      random: () => 0,
      robots: { async deliver() { return outcomes.shift() ?? { kind: "delivered" }; } },
    });
    return { ...f, scheduler, sent, announcementId: queued.announcement_id };
  }

  test("delivered pushes are remembered in the requesting conversation", async () => {
    const f = scheduled([{ kind: "delivered" }]);
    expect(await f.scheduler.tick(f.now())).toBe(true);
    const announcement = f.registry.announcements().get(f.announcementId)!;
    expect(announcement).toMatchObject({ status: "completed", deliveredCount: 1 });
    expect(f.registry.notifyRobots().getRobot(f.robot.robotId)!.health).toBe("ready");
    const retained = f.workspaces.open(f.installation).listConversationMessages().map((item) => item.text).join("\n");
    expect(retained).toContain("[已推送到群机器人「运维群」] 构建完成");
  });

  test("a DingTalk ban blocks the robot and refunds the attempt", async () => {
    const f = scheduled([{ kind: "throttled", errcode: 410100, message: "send too fast" }]);
    await f.scheduler.tick(f.now());
    expect(f.registry.notifyRobots().getRobot(f.robot.robotId)!.blockedUntil).toBe(f.now() + ROBOT_BAN_MS);
    const target = f.registry.announcements().get(f.announcementId)!.targets[0]!;
    expect(target).toMatchObject({ status: "retry", attemptCount: 0 });
    expect(target.availableAt).toBe(f.now() + ROBOT_BAN_MS);
    // Nothing is claimable for this robot until the ban lifts.
    expect(f.registry.announcements().claimDelivery({ workerId: "w", leaseMs: 1000, now: f.now() + 1000 })).toBeNull();
  });

  test("a rejected webhook suspends the robot and tells the requester", async () => {
    const f = scheduled([{ kind: "robot_rejected", errcode: 300001, message: "token is not exist" }]);
    await f.scheduler.tick(f.now());
    expect(f.registry.notifyRobots().getRobot(f.robot.robotId)!.health).toBe("suspended");
    expect(f.registry.announcements().get(f.announcementId)!.targets[0]).toMatchObject({ status: "dead_letter" });
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.target.conversationId).toBe("group-1");
    expect((f.sent[0]!.message as { text: string }).text).toContain("推送到群机器人「运维群」失败");
  });

  test("an unknown outcome is never retried automatically", async () => {
    const f = scheduled([{ kind: "outcome_unknown", message: "timeout" }]);
    await f.scheduler.tick(f.now());
    const target = f.registry.announcements().get(f.announcementId)!.targets[0]!;
    expect(target).toMatchObject({ status: "dead_letter" });
    expect(target.lastError).toContain("未自动重发");
    expect((f.sent[0]!.message as { text: string }).text).toContain("未自动重发");
  });
});

describe("host-side confirmation and delivery safety", () => {
  function scheduler(f: ReturnType<typeof fixture>, deliver: () => Promise<RobotDeliveryOutcome>, sent: Array<{ target: MessageTarget; message: OutboundMessage }>) {
    return new AnnouncementScheduler({
      registry: f.registry,
      workspaces: f.workspaces,
      channels: { async send(target, outbound) { sent.push({ target, message: outbound }); return { providerMessageId: "m", mode: "proactive" }; } },
      workerId: "robot-worker",
      leaseMs: 60_000,
      maxAttempts: 3,
      random: () => 0,
      robots: { deliver },
    });
  }

  test("the host shows the requester the exact content and code, once", async () => {
    const f = fixture({ requestText: "总结一下今天的构建" });
    const result = f.broker.send(f.context(), { ...message, text: "**全部通过** C:\\Users\\bob\\secret.txt" });
    const code = f.registry.announcements().get(result.announcement_id)!.request!.confirmCode;
    const sent: Array<{ target: MessageTarget; message: OutboundMessage }> = [];
    const s = scheduler(f, async () => ({ kind: "delivered" }), sent);
    await s.tick(f.now());
    await s.tick(f.now());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.target.conversationId).toBe("group-1");
    const text = (sent[0]!.message as { text: string }).text;
    expect(text).toContain("构建完成");
    expect(text).toContain("**全部通过**");
    expect(text).toContain(`确认推送 ${code}`);
    expect(text).toContain("https://ci.example.com/1");
    // Nothing is sent to the robot before confirmation.
    expect(f.registry.announcements().get(result.announcement_id)!.targets[0]).toMatchObject({ status: "draft" });
  });

  test("an expired robot lease is dead-lettered as outcome_unknown, never resent", async () => {
    const f = fixture();
    const queued = f.broker.send(f.context(), message);
    const store = f.registry.announcements();
    expect(store.claimDelivery({ workerId: "crashed", leaseMs: 1_000, now: f.now() })).not.toBeNull();
    expect(store.claimDelivery({ workerId: "other", leaseMs: 1_000, now: f.now() + 5_000 })).toBeNull();
    const target = store.get(queued.announcement_id)!.targets[0]!;
    expect(target.status).toBe("dead_letter");
    expect(target.lastError).toContain("outcome_unknown");
  });

  test("a disabled robot's rows wait instead of failing", async () => {
    const f = fixture();
    const queued = f.broker.send(f.context(), message);
    const robot = f.registry.notifyRobots().getRobot(f.robot.robotId)!;
    f.registry.notifyRobots().updateRobot(robot.robotId, robot.revision, { enabled: false }, f.now());
    expect(f.registry.announcements().claimDelivery({ workerId: "w", leaseMs: 1_000, now: f.now() })).toBeNull();
    expect(f.registry.announcements().get(queued.announcement_id)!.targets[0]).toMatchObject({ status: "pending" });
  });

  test("a stale rejection does not suspend a rotated robot", () => {
    const f = fixture();
    const robots = f.registry.notifyRobots();
    const robot = robots.getRobot(f.robot.robotId)!;
    robots.updateRobot(robot.robotId, robot.revision, { secretGeneration: robot.secretGeneration + 1 }, f.now());
    robots.suspendRobot(robot.robotId, "old token rejected", f.now(), robot.secretGeneration);
    expect(robots.getRobot(robot.robotId)!.health).not.toBe("suspended");
  });

  test("replaying a finished request reports its real status", () => {
    const f = fixture({ requestText: "总结一下" });
    const first = f.broker.send(f.context(), message);
    const code = f.registry.announcements().get(first.announcement_id)!.request!.confirmCode;
    handleRobotPushCommand({ registry: f.registry, installationId: f.installation.installationId, senderId: "sender-a", text: `取消推送 ${code}`, inboxId: "c", now: f.now() });
    expect(f.broker.send(f.context(), message)).toMatchObject({ status: "cancelled", announcement_id: first.announcement_id });
  });
});

describe("which turns are human-triggered", () => {
  test("bots, unknown senders, team delegations and chat never qualify", async () => {
    const { humanTriggeredEvent, ownerSurfaceEvent } = await import("../src/runtime/host-grant.ts");
    expect(humanTriggeredEvent({ provider: "dingtalk", senderId: "u1" })).toBe(true);
    expect(humanTriggeredEvent({ provider: "pzone", senderId: "u1", senderKind: "human" })).toBe(true);
    expect(humanTriggeredEvent({ provider: "pzone", senderId: "b1", senderKind: "bot" })).toBe(false);
    expect(humanTriggeredEvent({ provider: "pzone", senderId: "x", senderKind: "unknown" })).toBe(false);
    expect(humanTriggeredEvent({ provider: "chat", senderId: "u1", senderKind: "human" })).toBe(false);
    expect(humanTriggeredEvent({ provider: "workbench", senderId: "local-operator" })).toBe(true);
    expect(humanTriggeredEvent({ provider: "workbench", senderId: "agent-a" })).toBe(false);
    expect(ownerSurfaceEvent({ provider: "workbench", senderId: "local-operator" })).toBe(true);
    expect(ownerSurfaceEvent({ provider: "workbench", senderId: "agent-a" })).toBe(false);
    expect(ownerSurfaceEvent({ provider: "dingtalk", senderId: "local-operator" })).toBe(false);
  });
});
