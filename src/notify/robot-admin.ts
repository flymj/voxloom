import type { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import type { DingTalkFetch } from "../channels/dingtalk/ipv4-transport.ts";
import { ROBOT_BAN_MS, renderRobotPayload, sendRobotMessage, type RobotSecurityMode } from "./dingtalk-robot.ts";
import {
  notifyRobotSecretRef,
  parseRobotAccessToken,
  parseRobotCredential,
  robotCredentialDocument,
} from "./robot-credentials.ts";
import {
  robotTokenFingerprint,
  type AgentRobotBinding,
  type NotifyRobot,
} from "./robot-store.ts";

/** Public robot view: no secret reference, no token fingerprint, no credential. */
export interface NotifyRobotView {
  robotId: string;
  displayName: string;
  aliases: string[];
  provider: "dingtalk_robot";
  securityMode: RobotSecurityMode;
  credentialGeneration: number;
  credentialStatus: "ok" | "missing" | "generation_mismatch" | "invalid";
  ratePerMinute: number;
  sendsLastMinute: number;
  blockedUntil: number;
  health: NotifyRobot["health"];
  lastError: string;
  enabled: boolean;
  bindingCount: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface RobotBindingImpact {
  agentId: string;
  /** Enabled, non-chat conversation installations whose members can request pushes. */
  conversationCount: number;
  /** Channels that auto-bind new conversations to this Agent (default Agent). */
  autoBindingChannels: string[];
  message: string;
}

/**
 * Owner-only robot and binding management. Credentials are accepted only as
 * values the caller already read from files; they are written straight to the
 * 0600 credential store and never returned.
 */
export class RobotAdmin {
  constructor(
    private readonly registry: Registry,
    private readonly credentials: CredentialStore,
    private readonly now: () => number = () => Date.now(),
  ) {}

  #store() {
    return this.registry.notifyRobots();
  }

  view(robot: NotifyRobot): NotifyRobotView {
    let credentialStatus: NotifyRobotView["credentialStatus"] = "ok";
    try {
      const stored = this.credentials.getDingTalkSecret(robot.secretRef);
      if (stored.generation !== robot.secretGeneration) credentialStatus = "generation_mismatch";
      else parseRobotCredential(stored.value);
    } catch (error) {
      credentialStatus = error instanceof Error && error.message.includes("unavailable") ? "missing" : "invalid";
    }
    return {
      robotId: robot.robotId,
      displayName: robot.displayName,
      aliases: robot.aliases,
      provider: robot.provider,
      securityMode: robot.securityMode,
      credentialGeneration: robot.secretGeneration,
      credentialStatus,
      ratePerMinute: robot.ratePerMinute,
      sendsLastMinute: this.#store().sendsInWindow(robot.robotId, this.now()),
      blockedUntil: robot.blockedUntil,
      health: robot.health,
      lastError: robot.lastError,
      enabled: robot.enabled,
      bindingCount: this.#store().listBindings({ robotId: robot.robotId }).length,
      revision: robot.revision,
      createdAt: robot.createdAt,
      updatedAt: robot.updatedAt,
    };
  }

  list(): NotifyRobotView[] {
    return this.#store().listRobots().map((robot) => this.view(robot));
  }

  get(robotId: string): NotifyRobotView {
    const robot = this.#store().getRobot(robotId);
    if (robot === null) throw new Error("Robot not found");
    return this.view(robot);
  }

  add(input: {
    displayName: string;
    aliases?: readonly string[];
    securityMode: RobotSecurityMode;
    accessToken: string;
    secret?: string;
    keyword?: string;
    ratePerMinute?: number;
  }): NotifyRobotView {
    const robotId = crypto.randomUUID();
    const secretRef = notifyRobotSecretRef(robotId);
    const document = robotCredentialDocument({
      mode: input.securityMode,
      accessToken: input.accessToken,
      ...(input.secret === undefined ? {} : { secret: input.secret }),
      ...(input.keyword === undefined ? {} : { keyword: input.keyword }),
    });
    const fingerprint = robotTokenFingerprint(parseRobotAccessToken(input.accessToken));
    if (this.#store().listRobots().some((robot) => robot.tokenFingerprint === fingerprint)) {
      throw new Error("this webhook is already registered as another robot");
    }
    const generation = this.credentials.putDingTalkSecret(secretRef, document);
    try {
      return this.view(this.#store().createRobot({
        robotId,
        displayName: input.displayName,
        aliases: input.aliases ?? [],
        securityMode: input.securityMode,
        secretRef,
        secretGeneration: generation,
        tokenFingerprint: fingerprint,
        ...(input.ratePerMinute === undefined ? {} : { ratePerMinute: input.ratePerMinute }),
        now: this.now(),
      }));
    } catch (error) {
      this.credentials.deleteDingTalkSecret(secretRef);
      throw error;
    }
  }

  rotate(robotId: string, expectedRevision: number, input: {
    securityMode?: RobotSecurityMode;
    accessToken: string;
    secret?: string;
    keyword?: string;
  }): NotifyRobotView {
    const robot = this.#store().getRobot(robotId);
    if (robot === null) throw new Error("Robot not found");
    if (robot.revision !== expectedRevision) throw new Error("robot revision conflict");
    const mode = input.securityMode ?? robot.securityMode;
    const fingerprint = robotTokenFingerprint(parseRobotAccessToken(input.accessToken));
    if (this.#store().listRobots().some((other) => other.robotId !== robotId && other.tokenFingerprint === fingerprint)) {
      throw new Error("this webhook is already registered as another robot");
    }
    const document = robotCredentialDocument({
      mode,
      accessToken: input.accessToken,
      ...(input.secret === undefined ? {} : { secret: input.secret }),
      ...(input.keyword === undefined ? {} : { keyword: input.keyword }),
    });
    const now = this.now();
    const updated = this.credentials.putDingTalkSecretAndCommit(robot.secretRef, document, (generation) =>
      this.#store().updateRobot(robotId, expectedRevision, {
        securityMode: mode,
        secretGeneration: generation,
        tokenFingerprint: fingerprint,
      }, now));
    // Presentation errors must not undo a successful registry commit.
    return this.view(updated);
  }

  update(robotId: string, expectedRevision: number, patch: {
    displayName?: string;
    aliases?: readonly string[];
    enabled?: boolean;
    ratePerMinute?: number;
  }): NotifyRobotView {
    return this.view(this.#store().updateRobot(robotId, expectedRevision, patch, this.now()));
  }

  remove(robotId: string, expectedRevision: number): { robotId: string; removed: true } {
    const removed = this.#store().deleteRobot(robotId, expectedRevision);
    this.credentials.deleteDingTalkSecret(removed.secretRef);
    return { robotId, removed: true };
  }

  /**
   * Sends one connectivity test message through the shared rate window and
   * applies the same health transitions as announcement delivery.
   */
  async test(robotId: string, options: {
    transport?: DingTalkFetch;
    expectedRevision?: number;
    expectedSecretGeneration?: number;
  } = {}): Promise<{
    robotId: string;
    outcome: string;
    message: string;
    robot: NotifyRobotView;
  }> {
    const { expectedRevision, expectedSecretGeneration } = options;
    if (expectedRevision !== undefined || expectedSecretGeneration !== undefined) {
      if (expectedRevision === undefined || expectedSecretGeneration === undefined ||
          !Number.isInteger(expectedRevision) || expectedRevision < 1 ||
          !Number.isInteger(expectedSecretGeneration) || expectedSecretGeneration < 1) {
        throw new Error("test requires expectedRevision and expectedSecretGeneration as positive integers");
      }
    }
    const store = this.#store();
    const current = store.getRobot(robotId);
    if (current === null) throw new Error("Robot not found");
    const robot = Object.freeze(current);
    if (expectedRevision !== undefined &&
        (robot.revision !== expectedRevision || robot.secretGeneration !== expectedSecretGeneration)) {
      throw new Error("robot revision conflict");
    }
    if (!robot.enabled) throw new Error("Robot is disabled");
    const stored = this.credentials.getDingTalkSecret(robot.secretRef);
    if (stored.generation !== robot.secretGeneration) throw new Error("robot credential generation changed; rotate the robot");
    // Capture once before reserving or awaiting transport; never send with a
    // later revision's credentials if a rotation occurs while this is in flight.
    const credential = Object.freeze(parseRobotCredential(stored.value));
    const now = this.now();
    const slot = store.reserveTestSend(robotId, now);
    if (!slot.reserved) {
      return {
        robotId,
        outcome: slot.reason,
        message: `robot is ${slot.reason === "blocked" ? "cooling down after a DingTalk rate ban" : "at its per-minute limit"}; retry after ${new Date(slot.retryAt).toISOString()}`,
        robot: this.view(store.getRobot(robotId)!),
      };
    }
    const payload = renderRobotPayload({
      title: "VoxLoom 连通性测试",
      text: `这是一条来自 VoxLoom 的连通性测试消息（机器人「${robot.displayName}」）。`,
      links: [],
      footer: "—— VoxLoom · 管理员测试",
      ...(robot.securityMode === "keyword" && credential.keyword !== undefined ? { keyword: credential.keyword } : {}),
    });
    const outcome = await sendRobotMessage({
      credential,
      payload,
      ...(options.transport === undefined ? {} : { transport: options.transport }),
      now: () => now,
    });
    // No result from this credential may change the health of a replacement
    // that was rotated while the test was in flight.
    if (outcome.kind === "delivered") store.markRobotDelivered(robotId, now, stored.generation);
    else if (outcome.kind === "throttled") store.blockRobot(robotId, now + ROBOT_BAN_MS, now, stored.generation);
    else if (outcome.kind === "robot_rejected") store.suspendRobot(robotId, outcome.message, now, stored.generation);
    return {
      robotId,
      outcome: outcome.kind,
      message: outcome.kind === "delivered" ? "delivered" : outcome.message,
      robot: this.view(store.getRobot(robotId)!),
    };
  }

  impact(agentId: string): RobotBindingImpact {
    const conversations = this.registry.listInstallations()
      .filter((item) => item.provider !== "chat" && item.enabled && item.agentId === agentId);
    const autoBindingChannels = this.registry.listConnections()
      .filter((channel) => channel.enabled && channel.defaultAgentId === agentId)
      .map((channel) => channel.displayName);
    const auto = autoBindingChannels.length === 0 ? "" : `，以及渠道「${autoBindingChannels.join("、")}」今后自动绑定的会话`;
    return {
      agentId,
      conversationCount: conversations.length,
      autoBindingChannels,
      message: `所有能使用此 Agent 的会话（当前 ${conversations.length} 个${auto}）中的成员，都可以请求它推送到这个机器人。`,
    };
  }

  bind(input: {
    agentId: string;
    robotId: string;
    confirmMode?: "intent" | "always";
    requesterHourlyQuota?: number;
    dailyCap?: number;
  }): { binding: AgentRobotBinding; impact: RobotBindingImpact } {
    const agent = this.registry.getAgent(input.agentId);
    if (agent === null) throw new Error("Agent not found");
    if (agent.kind !== "local") throw new Error("Only local Agents can push to robots");
    const binding = this.#store().bind({ ...input, now: this.now() });
    return { binding, impact: this.impact(input.agentId) };
  }

  updateBinding(bindingId: string, expectedRevision: number, patch: {
    enabled?: boolean;
    confirmMode?: "intent" | "always";
    requesterHourlyQuota?: number;
    dailyCap?: number;
  }): AgentRobotBinding {
    return this.#store().updateBinding(bindingId, expectedRevision, patch, this.now());
  }

  unbind(bindingId: string, expectedRevision: number): AgentRobotBinding {
    return this.#store().unbind(bindingId, expectedRevision);
  }

  bindings(filter: { agentId?: string; robotId?: string } = {}): AgentRobotBinding[] {
    return this.#store().listBindings(filter);
  }
}
