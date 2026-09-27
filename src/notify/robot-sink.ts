import type { DingTalkFetch } from "../channels/dingtalk/ipv4-transport.ts";
import type { AgentAnnouncement } from "../announcements/model.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import {
  RobotContentError,
  renderRobotPayload,
  sendRobotMessage,
  validateRobotLink,
  type RobotSendOutcome,
} from "./dingtalk-robot.ts";
import { parseRobotCredential } from "./robot-credentials.ts";

export type RobotDeliveryOutcome =
  /** `generation` is the credential generation the send used. */
  | (RobotSendOutcome & { generation?: number })
  /** The binding, Agent, robot or credential no longer allows this delivery. */
  | { kind: "unavailable"; message: string };

export function robotAttribution(announcement: AgentAnnouncement): string {
  const requester = announcement.request?.displayName.trim() || announcement.request?.senderId || "";
  return announcement.origin === "agent_request"
    ? `—— ${announcement.agentDisplayName} · 由 ${requester || "会话成员"} 发起`
    : `—— ${announcement.agentDisplayName} · 主动广播`;
}

/**
 * Delivers one robot target. Every authority is re-checked at send time:
 * the binding must still exist, be enabled and belong to the announcing
 * Agent; the robot must be enabled; the credential generation must match.
 */
export class RobotDeliverySink {
  readonly #registry: Registry;
  readonly #credentials: Pick<CredentialStore, "getDingTalkSecret">;
  readonly #transport: DingTalkFetch | undefined;

  constructor(options: {
    registry: Registry;
    credentials: Pick<CredentialStore, "getDingTalkSecret">;
    transport?: DingTalkFetch;
  }) {
    this.#registry = options.registry;
    this.#credentials = options.credentials;
    this.#transport = options.transport;
  }

  async deliver(input: {
    announcement: AgentAnnouncement;
    bindingId: string;
    robotId: string;
    /** Body already passed through the public presentation policy. */
    publicBody: string;
    /** Title already passed through the public presentation policy. */
    publicTitle?: string;
    now: number;
  }): Promise<RobotDeliveryOutcome> {
    const robots = this.#registry.notifyRobots();
    const binding = robots.getBinding(input.bindingId);
    const robot = robots.getRobot(input.robotId);
    if (binding === null || robot === null) return { kind: "unavailable", message: "robot target was removed" };
    if (binding.robotId !== robot.robotId || binding.agentId !== input.announcement.agentId) {
      return { kind: "unavailable", message: "robot is no longer bound to this Agent" };
    }
    if (!binding.enabled) return { kind: "unavailable", message: "robot binding is disabled" };
    if (!robot.enabled) return { kind: "unavailable", message: "robot is disabled" };
    let credential;
    try {
      const stored = this.#credentials.getDingTalkSecret(robot.secretRef);
      if (stored.generation !== robot.secretGeneration) {
        return { kind: "unavailable", message: "robot credential generation changed; rotate or re-register the robot" };
      }
      credential = parseRobotCredential(stored.value);
    } catch {
      return { kind: "unavailable", message: "robot credential is unavailable" };
    }
    let payload;
    try {
      payload = renderRobotPayload({
        title: (input.publicTitle ?? input.announcement.title).trim() || input.announcement.agentDisplayName,
        text: input.publicBody,
        links: input.announcement.links.map((link) => validateRobotLink(link)),
        footer: robotAttribution(input.announcement),
        ...(robot.securityMode === "keyword" && credential.keyword !== undefined ? { keyword: credential.keyword } : {}),
      });
    } catch (error) {
      if (error instanceof RobotContentError) return { kind: "message_rejected", errcode: 0, message: error.message };
      throw error;
    }
    const outcome = await sendRobotMessage({
      credential,
      payload,
      ...(this.#transport === undefined ? {} : { transport: this.#transport }),
      now: () => input.now,
    });
    return { ...outcome, generation: robot.secretGeneration };
  }
}
