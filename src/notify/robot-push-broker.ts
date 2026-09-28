import crypto from "node:crypto";

import type { Registry } from "../storage/registry.ts";
import type { AgentAnnouncement } from "../announcements/model.ts";
import {
  ROBOT_MAX_LINKS,
  RobotContentError,
  validateRobotLink,
  type RobotLink,
} from "./dingtalk-robot.ts";
import { robotPayloadFor, robotPublicContent, robotPublicPolicy } from "./robot-presentation.ts";
import { robotNameKey, type AgentRobotBinding, type NotifyRobot, type RobotPushGrant } from "./robot-store.ts";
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
  /**
   * The host submission that admitted the run's capability binding (the
   * Runtime keeps it across resends and Plan→Build successors). Grants are
   * recorded under it; absent, client_request_id is the origin.
   */
  origin_client_request_id?: string;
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

type RobotNames = Pick<NotifyRobot, "displayName" | "aliases">;

/** Where a robot name occurs in (lower-cased) text, as [start, end) spans. */
function occurrences(text: string, name: string): Array<readonly [number, number]> {
  const value = robotNameKey(name);
  if (Array.from(value).length < MIN_ANCHOR_NAME_CHARS) return [];
  const spans: Array<readonly [number, number]> = [];
  if (!/^[\x00-\x7f]+$/u.test(value)) {
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) spans.push([at, at + value.length]);
    return spans;
  }
  // ASCII names match as whole words so "ops" does not match "opsgenie".
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  for (const match of text.matchAll(new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, "gu"))) {
    spans.push([match.index, match.index + value.length]);
  }
  return spans;
}

/**
 * Whether the human's text unambiguously names this robot. An occurrence
 * covered by another robot's name either names that longer destination
 * ("财务" inside "财务二组") or is a shared legacy name/alias. Neither is
 * authority to send to this robot, even if the model supplies its exact ID.
 */
function namesRobot(text: string, robot: RobotNames, others: readonly RobotNames[]): boolean {
  const competing = others.filter((other) => other !== robot)
    .flatMap((other) => [other.displayName, ...other.aliases].flatMap((name) => occurrences(text, name)));
  return [robot.displayName, ...robot.aliases].some((name) => occurrences(text, name).some(([start, end]) =>
    !competing.some(([otherStart, otherEnd]) => otherStart <= start && end <= otherEnd)));
}

/**
 * Host-side intent anchor: the push is direct only when the human's own
 * triggering message names the robot (or an alias), or uses a push verb
 * together with a group destination word. Content the Agent read elsewhere
 * cannot create an anchor. `bound` is every robot the Agent may push to, so
 * a name that belongs to another robot never anchors this one.
 */
export function robotPushIntentAnchor(
  requestText: string,
  robot: RobotNames,
  bound: readonly RobotNames[] = [robot],
): "robot_name" | "push_verb" | "none" {
  const text = requestText.toLowerCase();
  if (namesRobot(text, robot, bound)) return "robot_name";
  if (ROBOT_PUSH_VERBS.some((verb) => text.includes(verb)) && ROBOT_PUSH_DESTINATIONS.some((word) => text.includes(word))) {
    return "push_verb";
  }
  return "none";
}

/**
 * Resolves the model's `robot` argument to exactly one bound robot. An exact
 * robot id always wins; otherwise a name or alias must identify a single
 * robot. Ambiguity is refused rather than resolved by binding order, so a
 * clashing alias can never redirect a push to another group.
 */
export function resolveBoundRobot<T extends { robot: Pick<NotifyRobot, "robotId" | "displayName" | "aliases"> }>(
  bound: readonly T[],
  requested: string,
): T {
  const key = robotNameKey(requested);
  const byId = bound.filter(({ robot }) => robot.robotId.toLowerCase() === key);
  if (byId.length === 1) return byId[0]!;
  const byName = bound.filter(({ robot }) => [robot.displayName, ...robot.aliases].some((name) => robotNameKey(name) === key));
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) {
    const choices = byName.map(({ robot }) => `${robot.displayName}（${robot.robotId}）`).join("、");
    throw new RobotPushRefusal("robot_ambiguous", `"${requested}" matches several bound robots: ${choices}. Use the robot_id from robot_push.list.`);
  }
  const names = bound.map(({ robot }) => robot.displayName).join("、") || "（无）";
  throw new RobotPushRefusal("robot_not_bound", `No bound robot named "${requested}". Available: ${names}.`);
}

export function robotPushInstruction(robots: ReadonlyArray<Pick<NotifyRobot, "displayName" | "aliases">>): string {
  const list = robots.map((robot) => `- ${robot.displayName}${robot.aliases.length === 0 ? "" : `（别名：${robot.aliases.join("、")}）`}`).join("\n");
  return [
    "群机器人推送（robot_push）：",
    "你可以把消息推送到以下已绑定的钉钉群机器人：",
    list,
    "只在用户明确要求推送到群时使用 robot_push.send；推送是单向的，你看不到那个群里的回复，不要承诺会看到回复。",
    "参数：robot（名称、别名或 robot_push.list 返回的 robot_id；名称有歧义时必须用 robot_id）、title（标题）、text（正文，支持标题/粗体/引用/列表/链接）、links（可选，最多 3 个 HTTPS 按钮链接，只放群成员能打开的链接）。",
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
  readonly #knownSecrets: () => readonly string[];

  constructor(options: { registry: Registry; now?: () => number; knownSecrets?: () => readonly string[] }) {
    this.#registry = options.registry;
    this.#now = options.now ?? Date.now;
    this.#knownSecrets = options.knownSecrets ?? (() => []);
  }

  #grant(context: RobotPushCallContext): RobotPushGrant {
    // A continuation inherits the original requester's grant (and with it the
    // same anchor, confirmation and quota rules); a pruned grant fails closed.
    const grant = this.#registry.notifyRobots().getGrant(context.origin_client_request_id || context.client_request_id);
    if (grant === null || grant.agentId !== context.subject_id) {
      throw new RobotPushRefusal("run_not_eligible", "This run is not allowed to push to robots.");
    }
    if (!this.#registry.isAdmissionAuthorityCurrent(context.origin_client_request_id || context.client_request_id) ||
        !this.#registry.isLegacyGrantCurrent(grant.installationId, grant.agentId, grant.createdAt, context.origin_client_request_id || context.client_request_id)) { throw new RobotPushRefusal("stale_binding", "The originating conversation binding is no longer current."); }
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

    const active = this.#active(grant.agentId);
    const { binding, robot } = resolveBoundRobot(active, args.robot);
    if (robot.health === "suspended") {
      throw new RobotPushRefusal("robot_suspended", `Robot "${robot.displayName}" is suspended until its owner rotates the webhook credential.`);
    }
    if ((args.links ?? []).length > ROBOT_MAX_LINKS) throw new RobotPushRefusal("link_invalid", `At most ${ROBOT_MAX_LINKS} links.`);
    // The request is attributed to the Agent revision the run was pinned to.
    const agent = this.#registry.getAgentRevision(grant.agentId, grant.agentRevision) ?? this.#registry.getAgent(grant.agentId)!;
    let links: RobotLink[];
    try {
      links = (args.links ?? []).map((link) => validateRobotLink(link));
      // Dry-run the exact public projection the scheduler will send (secret
      // and path checks on every field, sanitized attribution) plus headroom
      // for the robot keyword, so a request the requester confirms is not
      // refused at send time.
      const content = robotPublicContent({
        title: args.title,
        body: args.text,
        links,
        origin: "agent_request",
        agentDisplayName: agent.displayName,
        request: { displayName: grant.senderDisplayName, senderId: grant.senderId },
      }, robotPublicPolicy(this.#registry, { agentId: agent.agentId, agentRevision: agent.revision }, this.#knownSecrets()));
      robotPayloadFor({ ...content, body: `${content.body}${ROBOT_SIZE_HEADROOM}` });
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
    const anchor = grant.ownerSurface ? "owner" as const : robotPushIntentAnchor(grant.requestText, robot, active.map((item) => item.robot));
    // A push verb without a robot name says "push", not "push there": with
    // more than one bound robot the Agent's choice of group is confirmed.
    const direct = binding.confirmMode === "intent" &&
      (anchor === "owner" || anchor === "robot_name" || (anchor === "push_verb" && active.length === 1));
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
