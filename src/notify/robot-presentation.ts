import type { AgentAnnouncement, AnnouncementRequest } from "../announcements/model.ts";
import { machinePathRoots } from "../config/paths.ts";
import { PublicPathPolicy } from "../presentation/public-path-policy.ts";
import type { Registry } from "../storage/registry.ts";
import {
  RobotContentError,
  renderRobotPayload,
  sanitizeRobotInline,
  validateRobotLink,
  type RobotLink,
  type RobotPayload,
} from "./dingtalk-robot.ts";

/**
 * Every field of a robot message that leaves VoxLoom — title, body, button
 * titles, button URLs and the attribution footer — after one public
 * presentation pass. The confirmation preview, the robot send and the
 * requester's memory all use this same projection, so none of them can
 * disagree about what goes out.
 */
export interface RobotPublicContent {
  title: string;
  body: string;
  links: RobotLink[];
  footer: string;
}

export interface RobotPublicPolicy {
  sanitize(value: string): string;
}

/** The same public-path policy conversation replies use for this Agent revision. */
export function robotPublicPolicy(
  registry: Registry,
  subject: { agentId: string; agentRevision: number },
  knownSecrets: readonly string[],
): RobotPublicPolicy {
  const agent = registry.getAgentRevision(subject.agentId, subject.agentRevision);
  return new PublicPathPolicy({
    systemRoots: machinePathRoots(registry),
    knownSecrets,
    discloseCodePaths: agent?.discloseCodePaths ?? false,
    allowedPathLiterals: [],
  });
}

/** Query values that are local filesystem locations, not web routes. */
const LOCAL_PATH_VALUE = /^(?:~[\\/]|\/(?:Users|home|root|private|var|etc|tmp|opt|srv|mnt|Volumes)\/|[A-Za-z]:[\\/])/u;

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Never treat undecodable input as already checked: an unrelated bad
    // escape must not hide an encoded credential elsewhere in the URL.
    throw new RobotContentError("link_invalid", "Link URL contains invalid percent encoding");
  }
}

/**
 * A button URL cannot be partially redacted: a URL with "[REDACTED]" in it is
 * a broken button. A URL that carries a known secret, a credential-looking
 * parameter or a local path is refused outright.
 */
export function assertPublicRobotUrl(href: string, policy: RobotPublicPolicy): void {
  const url = new URL(href);
  const fragment = decoded(url.hash.replace(/^#/u, ""));
  const candidates = [href, decoded(href)];
  // URLSearchParams also decodes form-style '+' as a space. Check each pair
  // in URL context: a standalone /api/v1 would be mistaken for a local path
  // by the shared policy. The original button URL is never rewritten.
  for (const [name, value] of url.searchParams) {
    candidates.push(`${url.origin}${url.pathname}?${name}=${value}`);
  }
  for (const candidate of candidates) {
    if (policy.sanitize(candidate) !== candidate) {
      throw new RobotContentError("link_sensitive", "Link URL contains a credential, token or local path; remove it from the link");
    }
  }
  const values = [...url.searchParams.values(), fragment];
  if (values.some((value) => LOCAL_PATH_VALUE.test(value.trim()))) {
    throw new RobotContentError("link_sensitive", "Link URL contains a credential, token or local path; remove it from the link");
  }
}

function inline(value: string, policy: RobotPublicPolicy): string {
  return sanitizeRobotInline(policy.sanitize(value));
}

/** What presentation needs from an announcement (or a request not yet stored). */
export type RobotPresentable = Pick<AgentAnnouncement, "title" | "body" | "links" | "origin" | "agentDisplayName"> & {
  request: Pick<AnnouncementRequest, "displayName" | "senderId"> | null;
};

/** The attribution line, built only from sanitized single-line names. */
export function robotPublicFooter(
  announcement: Pick<RobotPresentable, "origin" | "agentDisplayName" | "request">,
  policy: RobotPublicPolicy,
): string {
  const agent = inline(announcement.agentDisplayName, policy) || "Agent";
  if (announcement.origin !== "agent_request") return `—— ${agent} · 主动广播`;
  const request = announcement.request;
  const requester = inline(request?.displayName ?? "", policy) || inline(request?.senderId ?? "", policy) || "会话成员";
  return `—— ${agent} · 由 ${requester} 发起`;
}

/**
 * Projects an announcement to its public robot content. Throws
 * RobotContentError when a field cannot be made public without changing
 * what a reader would act on (a button URL carrying a secret or local path).
 */
export function robotPublicContent(
  announcement: RobotPresentable,
  policy: RobotPublicPolicy,
): RobotPublicContent {
  const links = announcement.links.map((link) => {
    const valid = validateRobotLink(link);
    assertPublicRobotUrl(valid.url, policy);
    const title = inline(valid.title, policy);
    if (title === "") throw new RobotContentError("link_invalid", "Each link needs a title of 1-40 characters");
    return { title, url: valid.url };
  });
  return {
    title: policy.sanitize(announcement.title).trim() || announcement.agentDisplayName,
    body: policy.sanitize(announcement.body),
    links,
    footer: robotPublicFooter(announcement, policy),
  };
}

/** The exact DingTalk payload for public content (the keyword is appended by the sink only). */
export function robotPayloadFor(content: RobotPublicContent, keyword?: string): RobotPayload {
  return renderRobotPayload({
    title: content.title,
    text: content.body,
    links: content.links,
    footer: content.footer,
    ...(keyword === undefined ? {} : { keyword }),
  });
}

/**
 * Markdown the requester sees before confirming: the rendered robot text
 * plus each button, exactly as the group will receive them.
 */
export function robotPreviewMarkdown(content: RobotPublicContent): string {
  const payload = robotPayloadFor(content);
  if (payload.msgtype === "markdown") return `**${payload.markdown.title}**\n\n${payload.markdown.text}`;
  const card = payload.actionCard;
  const buttons = card.btns ?? (card.singleTitle !== undefined && card.singleURL !== undefined
    ? [{ title: card.singleTitle, actionURL: card.singleURL }]
    : []);
  return [
    card.text,
    "",
    ...buttons.map((button) => `- 按钮「${button.title}」：[${button.actionURL}](${button.actionURL})`),
  ].join("\n");
}
