import type { DingTalkFetch } from "../channels/dingtalk/ipv4-transport.ts";
import type { AgentAnnouncement } from "../announcements/model.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import {
  RobotContentError,
  redactRobotText,
  sendRobotMessage,
  type RobotSendOutcome,
} from "./dingtalk-robot.ts";
import { parseRobotCredential } from "./robot-credentials.ts";
import { robotPayloadFor, robotPublicFooter, type RobotPublicContent } from "./robot-presentation.ts";

export type RobotDeliveryOutcome =
  /** `generation` is the credential generation the send used. */
  | (RobotSendOutcome & { generation?: number })
  /** The binding, Agent, robot or credential no longer allows this delivery. */
  | { kind: "unavailable"; message: string };

/** The attribution footer with names reduced to plain single-line text. */
export function robotAttribution(announcement: AgentAnnouncement): string {
  return robotPublicFooter(announcement, { sanitize: (value) => value });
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
    /**
     * Title, body, buttons and footer after the public presentation policy
     * (see robotPublicContent). The sink never reads the raw announcement
     * fields for anything that is sent.
     */
    content: RobotPublicContent;
    now: number;
  }): Promise<RobotDeliveryOutcome> {
    let credential;
    let generation: number;
    let payload;
    try {
      const robots = this.#registry.notifyRobots();
      const binding = robots.getBinding(input.bindingId);
      const robot = robots.getRobot(input.robotId);
      if (binding === null || robot === null) return { kind: "unavailable", message: "robot target was removed" };
      if (binding.robotId !== robot.robotId || binding.agentId !== input.announcement.agentId) {
        return { kind: "unavailable", message: "robot is no longer bound to this Agent" };
      }
      if (!binding.enabled) return { kind: "unavailable", message: "robot binding is disabled" };
      if (!robot.enabled) return { kind: "unavailable", message: "robot is disabled" };
      try {
        const stored = this.#credentials.getDingTalkSecret(robot.secretRef);
        if (stored.generation !== robot.secretGeneration) {
          return { kind: "unavailable", message: "robot credential generation changed; rotate or re-register the robot" };
        }
        credential = parseRobotCredential(stored.value);
      } catch {
        return { kind: "unavailable", message: "robot credential is unavailable" };
      }
      generation = robot.secretGeneration;
      try {
        payload = robotPayloadFor(
          input.content,
          robot.securityMode === "keyword" && credential.keyword !== undefined ? credential.keyword : undefined,
        );
      } catch (error) {
        if (error instanceof RobotContentError) return { kind: "message_rejected", errcode: 0, message: error.message };
        throw error;
      }
    } catch (error) {
      // Nothing has been dispatched yet, so retrying cannot duplicate.
      const detail = error instanceof Error ? error.message : String(error);
      return { kind: "transient", errcode: -1, message: `robot delivery failed before sending: ${detail}` };
    }
    try {
      const outcome = await sendRobotMessage({
        credential,
        payload,
        ...(this.#transport === undefined ? {} : { transport: this.#transport }),
        now: () => input.now,
      });
      return { ...outcome, generation };
    } catch (error) {
      // A throw after the request may have left is never retried: DingTalk
      // has no idempotency key, so the result is unknown, not transient.
      const detail = redactRobotText(error instanceof Error ? error.message : String(error), credential).slice(0, 500);
      return { kind: "outcome_unknown", message: `robot send failed unexpectedly: ${detail}`, generation };
    }
  }
}
