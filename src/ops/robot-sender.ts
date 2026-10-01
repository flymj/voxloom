import { sendRobotMessage, type RobotSendOutcome } from "../notify/dingtalk-robot.ts";
import type { DingTalkFetch } from "../channels/dingtalk/ipv4-transport.ts";
import { parseRobotCredential } from "../notify/robot-credentials.ts";
import type { CredentialStore } from "../secrets/credential-store.ts";
import type { Registry } from "../storage/registry.ts";
import type { OutboxItem, OutboxMessage, OutboxSender, SendOutcome } from "./robot-outbox.ts";
import type { RobotSubscription } from "./robot-subscription.ts";

export interface RobotSubscriptionSenderOptions {
  registry: Registry;
  credentials: Pick<CredentialStore, "getDingTalkSecret">;
  /** Test seam; production uses the module default transport. */
  transport?: DingTalkFetch;
  now?: () => number;
}

const MAX_TEXT_CHARS = 4000;

/** Bounded markdown rendering of the public projection. The outbox message is
 * already redacted and truncated by the projector; this only formats it. */
export function renderOutboxMessage(message: OutboxMessage): string {
  const lines = [message.body];
  if (message.phaseText) lines.push(``, `阶段：${message.phaseText}`);
  if (message.targetNames.length) lines.push(`目标：${message.targetNames.join("、")}`);
  lines.push(`已历时：${Math.round(message.elapsedMs / 1000)} 秒`);
  if (message.resultSummary) lines.push(``, `结论：${message.resultSummary}`);
  for (const limitation of message.limitations) lines.push(`- 限制：${limitation}`);
  const text = lines.join("\n").replace(/\s+$/u, "");
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n…[truncated]` : text;
}

function mapOutcome(outcome: RobotSendOutcome): SendOutcome {
  switch (outcome.kind) {
    case "delivered": return { kind: "delivered" };
    // Unknown, throttled and pre-send connection failures are all retried later.
    // None of them may be recorded as sent.
    case "outcome_unknown":
    case "throttled":
    case "transient": return { kind: "timeout" };
    case "message_rejected": return { kind: "failed", error: `robot_message_rejected:${outcome.errcode}` };
    case "robot_rejected": return { kind: "failed", error: `robot_rejected:${outcome.errcode}` };
  }
}

/** Owner-configured outbound publication. The subscription itself is the
 * authorization; the conversation push grant is deliberately NOT consulted, and
 * this sender never grants execution or approval authority. */
export class RobotSubscriptionSender implements OutboxSender {
  readonly #registry: Registry;
  readonly #credentials: Pick<CredentialStore, "getDingTalkSecret">;
  readonly #transport: DingTalkFetch | undefined;
  readonly #now: () => number;
  constructor(options: RobotSubscriptionSenderOptions) {
    this.#registry = options.registry;
    this.#credentials = options.credentials;
    this.#transport = options.transport;
    this.#now = options.now ?? (() => Date.now());
  }

  async send(item: OutboxItem, subscription: RobotSubscription): Promise<SendOutcome> {
    const robots = this.#registry.notifyRobots();
    const robot = robots.getRobot(subscription.robotId);
    if (robot === null || !robot.enabled) return { kind: "failed", error: "robot_unavailable" };
    let credential;
    try {
      const stored = this.#credentials.getDingTalkSecret(robot.secretRef);
      if (stored.generation !== robot.secretGeneration) return { kind: "failed", error: "robot_credential_stale" };
      credential = parseRobotCredential(stored.value);
    } catch {
      return { kind: "failed", error: "robot_credential_unavailable" };
    }
    const outcome = await sendRobotMessage({
      credential,
      ...(this.#transport === undefined ? {} : { transport: this.#transport }),
      now: this.#now,
      payload: { msgtype: "markdown", markdown: { title: item.message.title, text: renderOutboxMessage(item.message) } },
    });
    if (outcome.kind === "robot_rejected") {
      // Credential or security failure: stop further sends until rotation.
      robots.suspendRobot(robot.robotId, `subscription delivery rejected: ${outcome.errcode}`, this.#now(), robot.secretGeneration);
    }
    return mapOutcome(outcome);
  }
}
