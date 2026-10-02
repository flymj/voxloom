import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inProcess } from "@aerie/agent-core";

import { AnnouncementScheduler } from "../src/announcements/scheduler.ts";
import { ChannelSendError, type MessageTarget } from "../src/channels/contracts.ts";
import { resolvePaths } from "../src/config/paths.ts";
import type { OutboundMessage } from "../src/domain.ts";
import { RobotPushBroker, RobotPushRefusal, resolveBoundRobot, robotPushInstruction, robotPushIntentAnchor } from "../src/notify/robot-push-broker.ts";
import { handleRobotPushCommand, parseRobotPushCommand } from "../src/notify/robot-push-commands.ts";
import { createRobotPushProvider } from "../src/notify/robot-push-provider.ts";
import { RobotDeliverySink, type RobotDeliveryOutcome } from "../src/notify/robot-sink.ts";
import { robotCredentialDocument } from "../src/notify/robot-credentials.ts";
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

function fixture(options: {
  confirmMode?: "intent" | "always"; requestText?: string; ownerSurface?: boolean; senderDisplayName?: string; knownSecrets?: string[];
} = {}) {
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
    sourceId: "inbox-1", installationId: installation.installationId, senderId: "sender-a", senderDisplayName: options.senderDisplayName ?? "小王",
    requestText: options.requestText ?? "把构建结果推送到运维群", ownerSurface: options.ownerSurface ?? false,
  });
  let now = 1_000_000;
  const knownSecrets = options.knownSecrets ?? [];
  const broker = new RobotPushBroker({ registry, now: () => now, knownSecrets: () => knownSecrets });
  const context = (call = "call-1") => ({ subject_id: agent.agentId, run_id: "run-1", client_request_id: "voxloom:c1", call_id: call });
  let robotSeq = 1;
  /** Registers and binds another robot to the same Agent. */
  const addRobot = (displayName: string, aliases: string[] = []) => {
    robotSeq += 1;
    const extra = robots.createRobot({
      displayName, aliases, securityMode: "sign", secretRef: `notify-robot:r${robotSeq}`, secretGeneration: 1,
      tokenFingerprint: robotTokenFingerprint(`token-${robotSeq}`),
    });
    robots.bind({ agentId: agent.agentId, robotId: extra.robotId });
    return extra;
  };
  /** Writes names straight to the table, as a registry predating the uniqueness check could hold. */
  const legacyAliases = (robotId: string, aliases: string[]) => {
    const db = new Database(paths.registryDb);
    try { db.query("UPDATE notify_robots SET aliases_json=? WHERE robot_id=?").run(JSON.stringify(aliases), robotId); } finally { db.close(); }
  };
  return {
    registry, workspaces, agent, installation, robot, binding, broker, context, addRobot, legacyAliases, knownSecrets,
    advance: (ms: number) => { now += ms; return now; },
    now: () => now,
  };
}

const message = { robot: "运维群", title: "构建完成", text: "**全部通过**", links: [{ title: "查看", url: "https://ci.example.com/1" }] };

describe("robot_push broker", () => {
  test("refuses runs without a persisted grant or with another subject", () => {
    const f = fixture();
    expect(() => f.broker.list({ ...f.context(), client_request_id: "voxloom:other" })).toThrow(RobotPushRefusal);
    expect(() => f.broker.send({ ...f.context(), subject_id: "another-agent" }, message)).toThrow(/授权属于另一个 Agent/);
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
    const uniform = (probe: string) => `没有找到确认码为 ${probe} 的待确认推送；只有发起这次推送的成员可以确认或取消。`;
    expect(handleRobotPushCommand({ ...base, senderId: "sender-b", text: `确认推送 ${code}`, inboxId: "i-1" })!.text).toBe(uniform(code));
    expect(handleRobotPushCommand({ ...base, senderId: "sender-a", text: "确认推送 ZZZZZZ", inboxId: "i-2" })!.text).toBe(uniform("ZZZZZZ"));
    expect(handleRobotPushCommand({ ...base, senderId: "sender-a", text: `确认推送 ${code.toLowerCase()}`, inboxId: "i-3" })!.text)
      .toContain("已确认");
    expect(f.registry.announcements().get(result.announcement_id)!.status).toBe("queued");
    // Re-processing the same inbound message is idempotent.
    expect(handleRobotPushCommand({ ...base, senderId: "sender-a", text: `确认推送 ${code}`, inboxId: "i-3" })!.text).toContain("已确认");
    expect(handleRobotPushCommand({ ...base, senderId: "sender-a", text: `取消推送 ${code}`, inboxId: "i-4" })!.text).toContain("已经处理过");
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
    })!.text).toContain("已过期");
    expect(f.registry.announcements().expireRequests(f.now())).toBe(1);
    expect(f.registry.announcements().get(result.announcement_id)!.status).toBe("expired");
  });

  test("the owner workbench is always an intent anchor", () => {
    const f = fixture({ requestText: "总结一下", ownerSurface: true });
    expect(f.broker.send(f.context(), message)).toMatchObject({ status: "queued" });
  });

  test("refuses unknown, suspended, invalid-link and over-quota pushes", () => {
    const f = fixture();
    expect(() => f.broker.send(f.context("a"), { ...message, robot: "财务群" })).toThrow(/没有名为或 ID 为 "财务群"/);
    expect(() => f.broker.send(f.context("b"), { ...message, links: [{ title: "内网", url: "http://10.0.0.1/x" }] })).toThrow(RobotPushRefusal);
    f.registry.notifyRobots().updateBinding(f.binding.bindingId, f.binding.revision, { requesterHourlyQuota: 1 }, f.now());
    f.broker.send(f.context("c"), message);
    expect(() => f.broker.send(f.context("d"), message)).toThrow(/每人每小时 1 次/);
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

describe("Plan→Build successors keep the requester's grant", () => {
  test("a continuation resolves the grant recorded for its original host submission", async () => {
    const f = fixture();
    const provider = createRobotPushProvider(f.broker);
    const successor = {
      subject_id: f.agent.agentId, run_id: "run-build", client_request_id: "transition:t-1", call_id: "call-1",
      provider_id: provider.provider_id, subject_revision: f.agent.revision, session_id: "s", signal: new AbortController().signal,
    };
    const queued = await provider.invoke({ ...successor, origin_client_request_id: "voxloom:c1" }, "send", { robot: "运维群", title: "t", text: "b" });
    expect(queued).toMatchObject({ status: "queued" });
    const stored = f.registry.announcements().get(String(queued.announcement_id))!;
    expect(stored.request).toMatchObject({ senderId: "sender-a", sourceRunId: "run-build", intentAnchor: "robot_name" });
    // Without a recorded origin (or once the grant is pruned) the run is refused.
    for (const origin of ["transition:t-1", "voxloom:unknown"]) {
      try {
        await provider.invoke({ ...successor, call_id: origin, origin_client_request_id: origin }, "send", { robot: "运维群", title: "t", text: "b" });
        throw new Error("expected refusal");
      } catch (error) {
        expect((error as { code?: string }).code).toBe("run_not_eligible");
      }
    }
    // An origin never widens identity: another Agent's run is refused.
    expect(() => f.broker.send({ ...f.context("x"), subject_id: "agent-b", client_request_id: "transition:t-2", origin_client_request_id: "voxloom:c1" }, message))
      .toThrow(/授权属于另一个 Agent/);
  });
});

describe("robot target resolution never picks the wrong group", () => {
  function refusal(run: () => unknown): RobotPushRefusal {
    try { run(); } catch (error) { if (error instanceof RobotPushRefusal) return error; throw error; }
    throw new Error("expected a refusal");
  }

  test("names and aliases must identify exactly one robot when registered or renamed", () => {
    const f = fixture();
    const robots = f.registry.notifyRobots();
    const create = (displayName: string, aliases: string[], n: number) => robots.createRobot({
      displayName, aliases, securityMode: "sign", secretRef: `notify-robot:x${n}`, secretGeneration: 1,
      tokenFingerprint: robotTokenFingerprint(`other-token-${n}`),
    });
    expect(() => create("财务群", ["运维群"], 1)).toThrow(/already used by robot "运维群"/);
    expect(() => create("财务群", [" OPS "], 2)).toThrow(/already used/);
    expect(() => create("财务群", [f.robot.robotId.toUpperCase()], 3)).toThrow(/robot id/);
    expect(() => create("00000000-0000-4000-8000-000000000000", [], 4)).toThrow(/looks like a robot id/);
    const finance = create("财务群", ["finance"], 5);
    const current = robots.getRobot(f.robot.robotId)!;
    expect(() => robots.updateRobot(current.robotId, current.revision, { aliases: ["ops", "Finance"] })).toThrow(/already used/);
    expect(() => robots.updateRobot(finance.robotId, finance.revision, { displayName: "运维群" })).toThrow(/already used/);
    // A robot may keep its own names on rename, and non-name edits are never blocked.
    expect(robots.updateRobot(current.robotId, current.revision, { displayName: "运维群", aliases: ["ops", "运维"] }).aliases).toEqual(["ops", "运维"]);
    f.legacyAliases(finance.robotId, ["ops"]);
    const legacy = robots.getRobot(finance.robotId)!;
    expect(robots.updateRobot(legacy.robotId, legacy.revision, { enabled: false }).enabled).toBe(false);
  });

  test("an exact id wins and a clashing legacy name is refused instead of resolved by binding order", () => {
    const f = fixture();
    // Qoder repro: Operations (bound first) carries Finance's name and id as aliases.
    const finance = f.addRobot("Finance");
    f.legacyAliases(f.robot.robotId, ["ops", "finance", finance.robotId]);
    const byId = f.broker.send(f.context("by-id"), { ...message, robot: finance.robotId });
    expect(f.registry.announcements().get(byId.announcement_id)!.targets[0]).toMatchObject({ robotId: finance.robotId });
    const ambiguous = refusal(() => f.broker.send(f.context("by-name"), { ...message, robot: " FINANCE " }));
    expect(ambiguous.code).toBe("robot_ambiguous");
    expect(ambiguous.message).toContain(finance.robotId);
    expect(ambiguous.message).toContain(f.robot.robotId);
    expect(refusal(() => f.broker.send(f.context("none"), { ...message, robot: "hr" })).code).toBe("robot_not_bound");
    const active = f.registry.notifyRobots().activeRobotsForAgent(f.agent.agentId);
    expect(resolveBoundRobot(active, "运维群").robot.robotId).toBe(f.robot.robotId);
  });

  test("a legacy shared alias requires confirmation even when the model chooses an exact id", () => {
    const f = fixture({ requestText: "把结果发到 ops" });
    const finance = f.addRobot("财务群", ["finance"]);
    f.legacyAliases(finance.robotId, ["ops", "finance"]);
    for (const robot of [f.robot, finance]) {
      const pending = f.broker.send(f.context(robot.robotId), { ...message, robot: robot.robotId });
      expect(pending.status).toBe("needs_confirmation");
      const stored = f.registry.announcements().get(pending.announcement_id)!;
      expect(stored.targets[0]).toMatchObject({ robotId: robot.robotId, status: "draft" });
      expect(stored.request?.intentAnchor).not.toBe("robot_name");
    }
  });

  test("a unique name still anchors a robot that also has a legacy shared alias", () => {
    const f = fixture({ requestText: "把结果发到 finance，两个机器人都叫 ops" });
    const finance = f.addRobot("财务群", ["finance"]);
    f.legacyAliases(finance.robotId, ["ops", "finance"]);
    expect(f.broker.send(f.context("finance"), { ...message, robot: finance.robotId }).status).toBe("queued");
    expect(f.broker.send(f.context("ops"), { ...message, robot: f.robot.robotId }).status).toBe("needs_confirmation");
  });

  test("a legacy duplicate display name cannot anchor either robot", () => {
    const first = { displayName: "运维群", aliases: [] };
    const second = { displayName: "运维群", aliases: [] };
    for (const robot of [first, second]) {
      expect(robotPushIntentAnchor("运维群", robot, [first, second])).toBe("none");
    }
  });

  test("a name inside another robot's longer name does not anchor a direct push", () => {
    const f = fixture({ requestText: "把结果推送到财务二组" });
    f.addRobot("财务");
    const second = f.addRobot("财务二组");
    // The Agent picked the wrong one of two similar groups: the requester confirms.
    expect(f.broker.send(f.context("wrong"), { ...message, robot: "财务" }).status).toBe("needs_confirmation");
    const direct = f.broker.send(f.context("right"), { ...message, robot: "财务二组" });
    expect(direct.status).toBe("queued");
    expect(f.registry.announcements().get(direct.announcement_id)!.targets[0]).toMatchObject({ robotId: second.robotId });
    const bound = [{ displayName: "财务", aliases: [] }, { displayName: "财务二组", aliases: [] }];
    expect(robotPushIntentAnchor("发到财务群和财务二组", bound[0]!, bound)).toBe("robot_name");
    expect(robotPushIntentAnchor("发到 ops-team", { displayName: "ops", aliases: [] }, [{ displayName: "ops", aliases: [] }, { displayName: "ops-team", aliases: [] }])).toBe("none");
  });

  test("a push verb without a robot name is direct only when the Agent has one robot", () => {
    const single = fixture({ requestText: "把结论推送到群里" });
    expect(single.broker.send(single.context(), message)).toMatchObject({ status: "queued" });
    const multi = fixture({ requestText: "把结论推送到群里" });
    multi.addRobot("财务群");
    const result = multi.broker.send(multi.context(), message);
    expect(result.status).toBe("needs_confirmation");
    expect(multi.registry.announcements().get(result.announcement_id)!.request).toMatchObject({ intentAnchor: "push_verb" });
  });
});

describe("robot_push host capability provider", () => {
  test("maps broker refusals to stable HostCapabilityError codes", async () => {
    const f = fixture();
    const provider = createRobotPushProvider(f.broker);
    expect(provider).toMatchObject({ provider_id: "voxloom.robot-push", namespace: "robot_push" });
    const context = {
      ...f.context(), origin_client_request_id: "voxloom:c1", provider_id: provider.provider_id,
      subject_revision: f.agent.revision, session_id: "s", signal: new AbortController().signal,
    };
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

describe("robot_push refusals are explicit (code + gate + next step)", () => {
  function refusal(run: () => unknown): RobotPushRefusal {
    try { run(); } catch (error) { if (error instanceof RobotPushRefusal) return error; throw error; }
    throw new Error("expected a refusal");
  }
  /** Every refusal: stable English code, names it, explains the gate, and is not a bare one-liner. */
  function explicit(error: RobotPushRefusal, code: string, gate: RegExp, next?: RegExp) {
    expect(error.code).toBe(code);
    expect(error.message).toContain(`robot_push 已拒绝（${code}）`);
    expect(error.message).toMatch(gate);
    if (next !== undefined) expect(error.message).toMatch(next);
    expect(error.message).toContain("下一步：");
    expect(error.message.length).toBeGreaterThan(40);
    expect(error.message.length).toBeLessThan(1_000); // the Runtime's model-facing cap
    expect(error.message).not.toMatch(/not allowed to push|no longer current|not available for robot/u);
  }

  test("run_not_eligible: no grant (unrecorded or pruned) vs another subject's grant", () => {
    const f = fixture();
    explicit(refusal(() => f.broker.list({ ...f.context(), client_request_id: "voxloom:other" })), "run_not_eligible",
      /没有推送授权记录/u, /推送到群|点名机器人/u);
    f.registry.notifyRobots().pruneGrants(Number.MAX_SAFE_INTEGER);
    explicit(refusal(() => f.broker.send(f.context(), message)), "run_not_eligible", /14 天也会被清理/u);
    const g = fixture();
    explicit(refusal(() => g.broker.send({ ...g.context(), subject_id: "another-agent" }, message)), "run_not_eligible",
      /授权属于另一个 Agent/u, /不要重试/u);
  });

  test("stale_binding: the originating conversation was unbound or rebound", () => {
    const f = fixture();
    f.registry.unbindInstallation(f.installation.installationId, f.registry.getInstallation(f.installation.installationId)!.revision);
    explicit(refusal(() => f.broker.send(f.context(), message)), "stale_binding", /会话绑定已经变化/u, /当前绑定的会话里重新发起/u);
  });

  test("agent_unavailable: disabled Agent", () => {
    const f = fixture();
    f.registry.setAgentEnabled(f.agent.agentId, false, f.registry.getAgent(f.agent.agentId)!.revision);
    explicit(refusal(() => f.broker.list(f.context())), "agent_unavailable", /已被停用/u, /启用该 Agent/u);
  });

  test("robot_not_bound: unknown name lists what is available; a disabled binding or robot says so; none bound says bind", () => {
    const f = fixture();
    explicit(refusal(() => f.broker.send(f.context("a"), { ...message, robot: "财务群" })), "robot_not_bound",
      new RegExp(`当前可用：运维群（${f.robot.robotId}）`, "u"), /robot_id/u);
    const binding = f.registry.notifyRobots().listBindings({ agentId: f.agent.agentId })[0]!;
    f.registry.notifyRobots().updateBinding(binding.bindingId, binding.revision, { enabled: false }, f.now());
    explicit(refusal(() => f.broker.send(f.context("b"), message)), "robot_not_bound", /到「运维群」的绑定已被停用/u, /robot policy --enable/u);
    explicit(refusal(() => f.broker.send(f.context("c"), { ...message, robot: "财务群" })), "robot_not_bound",
      /没有可用的群机器人/u, /voxloom robot bind/u);
  });

  test("robot_ambiguous: names every candidate with its id", () => {
    const f = fixture();
    const finance = f.addRobot("财务群", ["finance"]);
    f.legacyAliases(f.robot.robotId, ["ops", "finance"]);
    const error = refusal(() => f.broker.send(f.context("amb"), { ...message, robot: "finance" }));
    explicit(error, "robot_ambiguous", /同时匹配多个/u, /robot_push\.list 返回的 robot_id/u);
    expect(error.message).toContain(finance.robotId);
    expect(error.message).toContain(f.robot.robotId);
  });

  test("robot_suspended: says the credential was rejected and names the rotate command", () => {
    const f = fixture();
    f.registry.notifyRobots().suspendRobot(f.robot.robotId, "errcode 300001", f.now());
    explicit(refusal(() => f.broker.send(f.context(), message)), "robot_suspended", /钉钉拒绝了它的 webhook 凭据/u,
      new RegExp(`voxloom robot rotate --robot ${f.robot.robotId}`, "u"));
    // The raw DingTalk error never reaches the model.
    expect(refusal(() => f.broker.send(f.context("again"), message)).message).not.toContain("300001");
    // list shows why it is unavailable.
    expect(f.broker.list(f.context()).robots).toEqual([expect.objectContaining({ available: false, unavailable_reason: expect.stringContaining("rotate") })]);
  });

  test("requester_quota_exceeded and daily_cap_reached: name the limit and who can change it", () => {
    const f = fixture();
    f.registry.notifyRobots().updateBinding(f.binding.bindingId, f.binding.revision, { requesterHourlyQuota: 1 }, f.now());
    f.broker.send(f.context("q1"), message);
    explicit(refusal(() => f.broker.send(f.context("q2"), message)), "requester_quota_exceeded", /请求人「小王」.*每人每小时 1 次/u, /--hourly/u);
    const g = fixture();
    g.registry.notifyRobots().updateBinding(g.binding.bindingId, g.binding.revision, { dailyCap: 1 }, g.now());
    g.broker.send(g.context("d1"), message);
    explicit(refusal(() => g.broker.send(g.context("d2"), message)), "daily_cap_reached", /「运维群」的次数已达上限（1 次）/u, /--daily/u);
  });

  test("content policy: link, sensitive link, title and size refusals say what to fix", () => {
    const f = fixture();
    explicit(refusal(() => f.broker.send(f.context("l1"), { ...message, links: [{ title: "内网", url: "http://10.0.0.1/x" }] })),
      "link_invalid", /没有通过公开群消息的检查/u, /公网 HTTPS/u);
    const four = Array.from({ length: 4 }, (_, i) => ({ title: `b${i}`, url: `https://ci.example.com/${i}` }));
    explicit(refusal(() => f.broker.send(f.context("l2"), { ...message, links: four })), "link_invalid", /给了 4 个按钮链接/u, /最多 3 个/u);
    explicit(refusal(() => f.broker.send(f.context("l3"), { ...message, links: [{ title: "看", url: "https://ci.example.com/x?access_token=abcdef123456" }] })),
      "link_sensitive", /没有通过公开群消息的检查/u, /令牌、密钥或本地路径/u);
    explicit(refusal(() => f.broker.send(f.context("t1"), { ...message, links: [], text: "长".repeat(20_000) })),
      "text_too_long", /没有通过公开群消息的检查/u, /精简正文/u);
    explicit(refusal(() => f.broker.send(f.context("t2"), { ...message, title: "#" })),
      "title_invalid", /没有通过公开群消息的检查/u, /1–120 个字/u);
    explicit(refusal(() => f.broker.send(f.context("t3"), { ...message, links: [], text: "   " })),
      "text_invalid", /没有通过公开群消息的检查/u, /写出要推送的正文/u);
  });

  test("the provider passes code and the explicit message through unchanged; the tool instruction explains refusals", async () => {
    const f = fixture();
    const provider = createRobotPushProvider(f.broker);
    const context = {
      ...f.context(), origin_client_request_id: "voxloom:c1", provider_id: provider.provider_id,
      subject_revision: f.agent.revision, session_id: "s", signal: new AbortController().signal,
    };
    for (const [origin, code] of [["voxloom:none", "run_not_eligible"]] as const) {
      try {
        await provider.invoke({ ...context, client_request_id: origin, origin_client_request_id: origin }, "list", {});
        throw new Error("expected refusal");
      } catch (error) {
        expect(error).toBeInstanceOf(inProcess.HostCapabilityError);
        expect((error as { code: string }).code).toBe(code);
        expect((error as Error).message).toContain(`robot_push 已拒绝（${code}）`);
        expect((error as Error).message).toContain("下一步：");
      }
    }
    const instruction = robotPushInstruction([{ displayName: "运维群", aliases: ["ops"] }]);
    expect(instruction).toContain("调用被拒绝时");
    expect(instruction).toContain("群记忆");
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

type Sent = Array<{ target: MessageTarget; message: OutboundMessage }>;
const textOf = (item: Sent[number]) => (item.message as { text: string }).text;

/** A real RobotDeliverySink over a capturing webhook transport. */
function realSink(f: ReturnType<typeof fixture>, respond: () => string = () => "{\"errcode\":0,\"errmsg\":\"ok\"}") {
  const posted: Array<Record<string, any>> = [];
  const sink = new RobotDeliverySink({
    registry: f.registry,
    credentials: { getDingTalkSecret: () => ({ value: robotCredentialDocument({ mode: "sign", accessToken: "token-abcdef12", secret: "SEC1234567890abc" }), generation: 1 }) },
    transport: async (_url, init) => {
      posted.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => respond() };
    },
  });
  return { sink, posted };
}

function schedulerFor(f: ReturnType<typeof fixture>, options: {
  robots?: { deliver: RobotDeliverySink["deliver"] };
  send?: (target: MessageTarget, message: OutboundMessage) => Promise<void>;
  clock?: () => number;
}, sent: Sent) {
  return new AnnouncementScheduler({
    registry: f.registry,
    workspaces: f.workspaces,
    channels: {
      async send(target, outbound) {
        await options.send?.(target, outbound);
        sent.push({ target, message: outbound });
        return { providerMessageId: "m", mode: "proactive" };
      },
    },
    workerId: "robot-worker",
    leaseMs: 30_000,
    maxAttempts: 3,
    random: () => 0,
    knownSecrets: () => f.knownSecrets,
    ...(options.robots === undefined ? {} : { robots: options.robots }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
}

describe("every outbound field passes one public presentation policy", () => {
  const SECRET = "sk-live-9f8e7d6c5b4a";

  test("a button URL carrying a secret or local path is refused at request time", () => {
    const f = fixture({ knownSecrets: [SECRET] });
    for (const url of [`https://ci.example.com/1?k=${SECRET}`, `https://ci.example.com/1?k=${encodeURIComponent(SECRET)}`,
      "https://ci.example.com/1?token=abc123", "https://ci.example.com/1?access_token=abc123",
      "https://ci.example.com/1?file=%2FUsers%2Fbob%2F.ssh%2Fid_rsa", "https://ci.example.com/1#C:%5CUsers%5Cbob"]) {
      try {
        f.broker.send(f.context(url), { ...message, links: [{ title: "查看", url }] });
        throw new Error(`accepted ${url}`);
      } catch (error) {
        expect(error).toBeInstanceOf(RobotPushRefusal);
        expect((error as RobotPushRefusal).code).toBe("link_sensitive");
      }
    }
    // Ordinary routes, including path-like query values that are web routes, still pass.
    expect(f.broker.send(f.context("ok"), { ...message, links: [{ title: "查看", url: "https://ci.example.com/run/1?next=/api/v1&tab=log#L20" }] }).status).toBe("queued");
  });

  test("invalid URL escapes cannot hide an encoded credential in another component", () => {
    const f = fixture({ knownSecrets: [SECRET] });
    const encoded = `%73${SECRET.slice(1)}`;
    const urls = [
      ...["%FF", "%", "%GG", "%2", "%C0%AF"].map((bad) => `https://ci.example.com/?bad=${bad}&k=${encoded}`),
      `https://ci.example.com/%FF?k=${encoded}`,
      `https://ci.example.com/?k=${encoded}#%FF`,
      "https://ci.example.com/?bad=%FF",
      ...["%FF", "%GG", "%"].map((bad) => `https://ci.example.com/${bad}/../ok`),
    ];
    for (const url of urls) {
      let refusal: unknown;
      try { f.broker.send(f.context(url), { ...message, links: [{ title: "查看", url }] }); }
      catch (error) { refusal = error; }
      expect(refusal).toBeInstanceOf(RobotPushRefusal);
      expect((refusal as RobotPushRefusal).code).toBe("link_invalid");
    }
    expect(f.registry.announcements().list()).toEqual([]);
  });

  test("decoded form parameters cannot expose a known credential through plus encoding", () => {
    const f = fixture({ knownSecrets: ["fixture shared secret"] });
    expect(() => f.broker.send(f.context(), {
      ...message,
      links: [{ title: "查看", url: "https://ci.example.com/?proof=fixture+shared+secret" }],
    })).toThrow(RobotPushRefusal);
    expect(f.registry.announcements().list()).toEqual([]);
  });

  test("ordinary escaped URL components preserve the original button URL", async () => {
    const f = fixture({ knownSecrets: [SECRET] });
    const url = "https://ci.example.com/%E6%8A%A5%E5%91%8A?progress=100%25&q=hello+world&next=%2Fapi%2Fv1#r%C3%A9sum%C3%A9";
    f.broker.send(f.context(), { ...message, links: [{ title: "查看", url }] });
    const { sink, posted } = realSink(f);
    await schedulerFor(f, { robots: sink }, []).tick(f.now());
    expect(posted).toHaveLength(1);
    expect(posted[0]!.actionCard.singleURL).toBe(url);
  });

  test("button titles, body, title and the nickname footer are cleaned before the webhook sees them", async () => {
    const f = fixture({ knownSecrets: [SECRET], senderDisplayName: "![t](https://tracker.example/nick.png)小王" });
    const queued = f.broker.send(f.context(), {
      ...message,
      title: `构建完成 ${SECRET}`,
      text: `**全部通过** 密钥 ${SECRET}\n![p](https://tracker.example/body.png 'q')\n[内网](http://10.0.0.1/x 'y')`,
      links: [{ title: `查看 ${SECRET}`, url: "https://ci.example.com/1" }, { title: "日志", url: "https://ci.example.com/2" }],
    });
    expect(queued.status).toBe("queued");
    const { sink, posted } = realSink(f);
    const sent: Sent = [];
    await schedulerFor(f, { robots: sink }, sent).tick(f.now());
    expect(posted).toHaveLength(1);
    const wire = JSON.stringify(posted[0]);
    expect(wire).not.toContain(SECRET);
    expect(wire).not.toContain("tracker.example");
    expect(wire).not.toContain("10.0.0.1");
    expect(posted[0]!.actionCard.btns[0].title).toContain("[REDACTED]");
    expect(posted[0]!.actionCard.text).toContain("由 小王 发起");
    expect(f.registry.announcements().get(queued.announcement_id)!.status).toBe("completed");
  });

  test("a stored button URL that became sensitive is dead-lettered, never sent, and the requester is told", async () => {
    const f = fixture();
    const queued = f.broker.send(f.context(), { ...message, links: [{ title: "查看", url: `https://ci.example.com/1?k=${SECRET}` }] });
    f.knownSecrets.push(SECRET);
    const { sink, posted } = realSink(f);
    const sent: Sent = [];
    await schedulerFor(f, { robots: sink }, sent).tick(f.now());
    expect(posted).toHaveLength(0);
    const target = f.registry.announcements().get(queued.announcement_id)!.targets[0]!;
    expect(target.status).toBe("dead_letter");
    expect(target.lastError).not.toContain(SECRET);
    expect(sent).toHaveLength(1);
    expect(textOf(sent[0]!)).toContain("失败");
    expect(textOf(sent[0]!)).not.toContain(SECRET);
  });

  test("the confirmation preview is the rendered robot message, buttons included", async () => {
    const f = fixture({ requestText: "总结一下", knownSecrets: [SECRET], senderDisplayName: "小王![x](https://tracker.example/n.png)" });
    const pending = f.broker.send(f.context(), { ...message, links: [{ title: `查看 ${SECRET}`, url: "https://ci.example.com/1" }] });
    expect(pending.status).toBe("needs_confirmation");
    const sent: Sent = [];
    await schedulerFor(f, {}, sent).tick(f.now());
    expect(sent).toHaveLength(1);
    const preview = textOf(sent[0]!);
    expect(preview).not.toContain(SECRET);
    expect(preview).not.toContain("tracker.example");
    expect(preview).toContain("按钮「查看 [REDACTED]」");
    expect(preview).toContain("—— 发布助手 · 由 小王 发起");
    expect(preview).toContain("https://ci.example.com/1");
  });
});

describe("delivery never duplicates and never strands a requester", () => {
  test("a JSON null webhook answer is outcome_unknown and is never resent", async () => {
    const f = fixture();
    const queued = f.broker.send(f.context(), message);
    const { sink, posted } = realSink(f, () => "null");
    const sent: Sent = [];
    const s = schedulerFor(f, { robots: sink }, sent);
    await s.tick(f.now());
    await s.tick(f.advance(60_000));
    expect(posted).toHaveLength(1);
    const target = f.registry.announcements().get(queued.announcement_id)!.targets[0]!;
    expect(target.status).toBe("dead_letter");
    expect(target.lastError).toContain("outcome_unknown");
    expect(textOf(sent[0]!)).toContain("未自动重发");
  });

  test("an unexpected throw from delivery is outcome_unknown, not transient", async () => {
    const f = fixture();
    const queued = f.broker.send(f.context(), message);
    let calls = 0;
    const sent: Sent = [];
    const s = schedulerFor(f, { robots: { async deliver() { calls += 1; throw new TypeError("Cannot read properties of null"); } } }, sent);
    await s.tick(f.now());
    await s.tick(f.advance(60_000));
    expect(calls).toBe(1);
    expect(f.registry.announcements().get(queued.announcement_id)!.targets[0]).toMatchObject({ status: "dead_letter" });
  });

  test("a confirmation prompt that failed to send is retried with backoff until shown", async () => {
    const f = fixture({ requestText: "总结一下" });
    const pending = f.broker.send(f.context(), message);
    let failures = 2;
    const sent: Sent = [];
    const s = schedulerFor(f, { send: async () => { if (failures-- > 0) throw new Error("fetch failed: ENETUNREACH"); } }, sent);
    await s.tick(f.now());
    expect(sent).toHaveLength(0);
    await s.tick(f.advance(1_000)); // still backing off: no attempt
    await s.tick(f.advance(4_000)); // second failure
    expect(sent).toHaveLength(0);
    await s.tick(f.advance(15_000));
    expect(sent).toHaveLength(1);
    const code = f.registry.announcements().get(pending.announcement_id)!.request!.confirmCode;
    expect(textOf(sent[0]!)).toContain(`确认推送 ${code}`);
    await s.tick(f.advance(300_000));
    expect(sent).toHaveLength(1);
  });

  test("a permanently undeliverable prompt is recorded once, not retried forever", async () => {
    const f = fixture({ requestText: "总结一下" });
    f.broker.send(f.context(), message);
    let attempts = 0;
    const sent: Sent = [];
    const s = schedulerFor(f, { send: async () => { attempts += 1; throw new ChannelSendError("permanent", "bot removed from group"); } }, sent);
    await s.tick(f.now());
    await s.tick(f.advance(600_000));
    expect(attempts).toBe(1);
  });

  test("a slow prompt does not make the robot claim start in the past", async () => {
    const f = fixture({ requestText: "总结一下" });
    f.broker.send(f.context("needs-confirmation"), message);
    f.registry.notifyRobots().recordGrant({
      clientRequestId: "voxloom:c2", agentId: f.agent.agentId, agentRevision: f.agent.revision, source: "conversation",
      sourceId: "inbox-2", installationId: f.installation.installationId, senderId: "sender-a", senderDisplayName: "小王",
      requestText: "推送到运维群", ownerSurface: false,
    });
    const queued = f.broker.send({ ...f.context("direct"), client_request_id: "voxloom:c2" }, message);
    expect(queued.status).toBe("queued");
    let clock = f.now();
    const claimedAt: number[] = [];
    const sent: Sent = [];
    const s = schedulerFor(f, {
      clock: () => clock,
      send: async () => { clock += 45_000; }, // the confirmation prompt takes 45 s
      robots: { async deliver(input) { claimedAt.push(input.now); return { kind: "delivered" }; } },
    }, sent);
    const started = clock;
    await s.tick();
    expect(claimedAt).toEqual([started + 45_000]);
    expect(f.registry.notifyRobots().sendsInWindow(f.robot.robotId, started + 45_000 + 59_000)).toBe(1);
  });

  test("a push whose lease was lost mid-send is reported to the requester once", async () => {
    const f = fixture();
    const queued = f.broker.send(f.context(), message);
    const store = f.registry.announcements();
    expect(store.claimDelivery({ workerId: "crashed", leaseMs: 1_000, now: f.now() })).not.toBeNull();
    const sent: Sent = [];
    const s = schedulerFor(f, { robots: { async deliver() { throw new Error("must not resend"); } } }, sent);
    await s.tick(f.advance(5_000));
    await s.tick(f.advance(5_000));
    expect(store.get(queued.announcement_id)!.targets[0]).toMatchObject({ status: "dead_letter" });
    expect(sent).toHaveLength(1);
    expect(textOf(sent[0]!)).toContain("推送到群机器人「运维群」失败");
    expect(textOf(sent[0]!)).toContain("可能已送达");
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
