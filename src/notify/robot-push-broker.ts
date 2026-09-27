import crypto from "node:crypto";

import type { Registry } from "../storage/registry.ts";
import type { AgentAnnouncement } from "../announcements/model.ts";
import {
  ROBOT_MAX_LINKS,
  RobotContentError,
  renderRobotPayload,
  validateRobotLink,
  type RobotLink,
} from "./dingtalk-robot.ts";
import type { AgentRobotBinding, NotifyRobot, RobotPushGrant } from "./robot-store.ts";
import { robotAttribution } from "./robot-sink.ts";

export const ROBOT_PUSH_CONFIRM_WINDOW_MS = 30 * 60_000;
/**
 * Fixed push-intent vocabulary; the host (never the model) checks the human's
 * own text. A verb alone ("push the branch", "总结这份通知") is not an anchor:
 * it must be paired with a group destination word, or the robot must be named.
 */
export const ROBOT_PUSH_VERBS: readonly string[] = Object.freeze(["推送", "发到", "发送到", "同步到", "转发到", "发群里", "发个群"]);
export const ROBOT_PUSH_DESTINATIONS: readonly string[] = Object.freeze(["群", "机器人"]);
const MIN_ANCHOR_NAME_CHARS = 2;
/** Reserved for the keyword line and path sanitization in the dry-run size check. */
const ROBOT_SIZE_HEADROOM = "x".repeat(512);
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export class RobotPushRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RobotPushRefusal";
    this.code = code;
  }
}

export interface RobotPushCallContext {
  subject_id: string;
  run_id: string;
  client_request_id: string;
  call_id: string;
}

export type RobotPushSendResult =
  | { status: "queued"; announcement_id: string; robot: string; message_type: "markdown" | "actionCard" }
  | {
    status: "needs_confirmation";
    announcement_id: string;
    robot: string;
    expires_at: string;
    instruction: string;
  }
  | { status: "expired" | "cancelled" | "delivered" | "failed"; announcement_id: string; robot: string };

function newConfirmCode(): string {
  const bytes = crypto.randomBytes(6);
  return Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
}

function mentions(haystack: string, name: string): boolean {
  const value = name.trim().toLowerCase();
  if (Array.from(value).length < MIN_ANCHOR_NAME_CHARS) return false;
  const text = haystack.toLowerCase();
  if (!/^[\x00-\x7f]+$/u.test(value)) return text.includes(value);
  // ASCII names match as whole words so "ops" does not match "opsgenie".
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(^|[^a-z0-9_])${escaped}($|[^a-z0-9_])`, "u").test(text);
}

/**
 * Host-side intent anchor: the push is direct only when the human's own
 * triggering message names the robot (or an alias), or uses a push verb
 * together with a group destination word. Content the Agent read elsewhere
 * cannot create an anchor.
 */
export function robotPushIntentAnchor(requestText: string, robot: Pick<NotifyRobot, "displayName" | "aliases">): "robot_name" | "push_verb" | "none" {
  if ([robot.displayName, ...robot.aliases].some((name) => mentions(requestText, name))) return "robot_name";
  const text = requestText.toLowerCase();
  if (ROBOT_PUSH_VERBS.some((verb) => text.includes(verb)) && ROBOT_PUSH_DESTINATIONS.some((word) => text.includes(word))) {
    return "push_verb";
  }
  return "none";
}

export function robotPushInstruction(robots: ReadonlyArray<Pick<NotifyRobot, "displayName" | "aliases">>): string {
  const list = robots.map((robot) => `- ${robot.displayName}${robot.aliases.length === 0 ? "" : `（别名：${robot.aliases.join("、")}）`}`).join("\n");
  return [
    "群机器人推送（robot_push）：",
    "你可以把消息推送到以下已绑定的钉钉群机器人：",
    list,
    "只在用户明确要求推送到群时使用 robot_push.send；推送是单向的，你看不到那个群里的回复，不要承诺会看到回复。",
    "参数：robot（名称、别名或 ID）、title（标题）、text（正文，支持标题/粗体/引用/列表/链接）、links（可选，最多 3 个 HTTPS 按钮链接，只放群成员能打开的链接）。",
    "如果结果是 needs_confirmation，系统会把将要发送的完整内容和确认码直接发给发起人；请告诉用户查看那条系统消息并按提示回复，未确认不会发送。",
    "如果结果是 queued，告诉用户推送目标和发出的内容。不要在 text 中放入密钥、内部路径或用户的私密信息。",
  ].join("\n");
}

/**
 * Resolves a robot_push host capability call into a durable announcement
 * request. Identity comes only from the Runtime-issued client_request_id and
 * the grant VoxLoom persisted before submitting that run.
 */
export class RobotPushBroker {
  readonly #registry: Registry;
  readonly #now: () => number;

  constructor(options: { registry: Registry; now?: () => number }) {
    this.#registry = options.registry;
    this.#now = options.now ?? Date.now;
  }

  #grant(context: RobotPushCallContext): RobotPushGrant {
    const grant = this.#registry.notifyRobots().getGrant(context.client_request_id);
    if (grant === null || grant.agentId !== context.subject_id) {
      throw new RobotPushRefusal("run_not_eligible", "This run is not allowed to push to robots.");
    }
    const agent = this.#registry.getAgent(grant.agentId);
    if (agent === null || !agent.enabled || agent.kind !== "local") {
      throw new RobotPushRefusal("agent_unavailable", "The Agent is not available for robot pushes.");
    }
    return grant;
  }

  #active(agentId: string) {
    return this.#registry.notifyRobots().activeRobotsForAgent(agentId);
  }

  #quota(grant: RobotPushGrant, binding: AgentRobotBinding, now: number) {
    const store = this.#registry.announcements();
    const hourly = store.countRequesterRequests({ installationId: grant.installationId, senderId: grant.senderId, since: now - 60 * 60_000 });
    const daily = store.countBindingRequests({ bindingId: binding.bindingId, since: now - 24 * 60 * 60_000 });
    return {
      requesterRemainingThisHour: Math.max(0, binding.requesterHourlyQuota - hourly),
      robotRemainingToday: Math.max(0, binding.dailyCap - daily),
    };
  }

  list(context: RobotPushCallContext): Record<string, unknown> {
    const grant = this.#grant(context);
    const now = this.#now();
    return {
      robots: this.#active(grant.agentId).map(({ binding, robot }) => ({
        robot_id: robot.robotId,
        name: robot.displayName,
        aliases: robot.aliases,
        available: robot.health !== "suspended",
        confirmation: binding.confirmMode === "always" ? "always" : "when_not_explicitly_requested",
        ...this.#quota(grant, binding, now),
      })),
    };
  }

  send(context: RobotPushCallContext, args: { robot: string; title: string; text: string; links?: ReadonlyArray<{ title: string; url: string }> }): RobotPushSendResult {
    const grant = this.#grant(context);
    const now = this.#now();
    const store = this.#registry.announcements();
    const commandId = `robot-push:${context.run_id}:${context.call_id}`;
    const replay = store.forCommand(commandId, "draft_created");
    if (replay !== null) return this.#result(replay);

    const wanted = args.robot.trim().toLowerCase();
    const active = this.#active(grant.agentId);
    const match = active.find(({ robot }) =>
      robot.robotId.toLowerCase() === wanted || robot.displayName.toLowerCase() === wanted ||
      robot.aliases.some((alias) => alias.toLowerCase() === wanted));
    if (match === undefined) {
      const names = active.map(({ robot }) => robot.displayName).join("、") || "（无）";
      throw new RobotPushRefusal("robot_not_bound", `No bound robot named "${args.robot}". Available: ${names}.`);
    }
    const { binding, robot } = match;
    if (robot.health === "suspended") {
      throw new RobotPushRefusal("robot_suspended", `Robot "${robot.displayName}" is suspended until its owner rotates the webhook credential.`);
    }
    if ((args.links ?? []).length > ROBOT_MAX_LINKS) throw new RobotPushRefusal("link_invalid", `At most ${ROBOT_MAX_LINKS} links.`);
    let links: RobotLink[];
    try {
      links = (args.links ?? []).map((link) => validateRobotLink(link));
      // Dry-run render with the real attribution plus headroom for the robot
      // keyword and path sanitization, so a request the requester confirms is
      // not refused at send time for size.
      const agentName = this.#registry.getAgent(grant.agentId)?.displayName ?? "";
      renderRobotPayload({
        title: args.title,
        text: `${args.text}${ROBOT_SIZE_HEADROOM}`,
        links,
        footer: `—— ${agentName} · 由 ${grant.senderDisplayName.trim() || grant.senderId} 发起`,
      });
    } catch (error) {
      if (error instanceof RobotContentError) throw new RobotPushRefusal(error.code, error.message);
      throw error;
    }
    const quota = this.#quota(grant, binding, now);
    if (quota.requesterRemainingThisHour <= 0) {
      throw new RobotPushRefusal("requester_quota_exceeded", "This requester has reached the hourly robot push limit.");
    }
    if (quota.robotRemainingToday <= 0) {
      throw new RobotPushRefusal("daily_cap_reached", `Robot "${robot.displayName}" has reached today's push limit for this Agent.`);
    }
    const anchor = grant.ownerSurface ? "owner" as const : robotPushIntentAnchor(grant.requestText, robot);
    const direct = binding.confirmMode === "intent" && anchor !== "none";
    // The request is attributed to the Agent revision the run was pinned to.
    const agent = this.#registry.getAgentRevision(grant.agentId, grant.agentRevision) ?? this.#registry.getAgent(grant.agentId)!;
    const confirmCode = direct ? "" : newConfirmCode();
    const created = store.createAgentRequest({
      commandId,
      announcementId: crypto.randomUUID(),
      agentId: agent.agentId,
      agentRevision: agent.revision,
      agentDisplayName: agent.displayName,
      prompt: (grant.requestText.trim() || args.title).slice(0, 2_000),
      body: args.text,
      title: args.title,
      links,
      targets: [{ kind: "robot", targetId: crypto.randomUUID(), bindingId: binding.bindingId, robotId: robot.robotId, displayName: robot.displayName }],
      request: {
        installationId: grant.installationId,
        senderId: grant.senderId,
        displayName: grant.senderDisplayName,
        sourceKind: grant.source,
        sourceId: grant.sourceId,
        sourceRunId: context.run_id,
        intentAnchor: anchor,
        confirmCode,
        expiresAt: direct ? null : now + ROBOT_PUSH_CONFIRM_WINDOW_MS,
      },
      now,
      direct,
    });
    return this.#result(created);
  }

  #result(announcement: AgentAnnouncement): RobotPushSendResult {
    const target = announcement.targets[0]!;
    const base = { announcement_id: announcement.announcementId, robot: target.displayName };
    if (announcement.status === "draft" && announcement.request !== null && announcement.request.confirmCode !== "") {
      return {
        status: "needs_confirmation",
        ...base,
        expires_at: new Date(announcement.request.expiresAt ?? 0).toISOString(),
        instruction: "系统会把将要发送的完整内容和确认码直接发给发起人；请告诉用户查看那条系统消息并按提示回复「确认推送 确认码」，未确认不会发送。",
      };
    }
    if (announcement.status === "expired" || announcement.status === "cancelled") return { status: announcement.status, ...base };
    if (announcement.status === "completed") return { status: "delivered", ...base };
    if (announcement.status === "failed" || announcement.status === "partial") return { status: "failed", ...base };
    return { status: "queued", ...base, message_type: announcement.links.length === 0 ? "markdown" : "actionCard" };
  }

  /** Exposed for previews and tests: the exact footer the robot sink appends. */
  static attribution(announcement: AgentAnnouncement): string {
    return robotAttribution(announcement);
  }
}
