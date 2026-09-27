import { AnnouncementRequestError } from "../announcements/store.ts";
import type { Registry } from "../storage/registry.ts";

const COMMAND = /^\s*(确认推送|取消推送)\s*[:：]?\s*([A-Za-z0-9]{6})\s*[。.!！]?\s*$/u;

export interface RobotPushCommand {
  decision: "confirm" | "cancel";
  code: string;
}

/** Parses the fixed requester reply 「确认推送 CODE」/「取消推送 CODE」. */
export function parseRobotPushCommand(text: string): RobotPushCommand | null {
  const match = COMMAND.exec(text);
  if (match === null) return null;
  return { decision: match[1] === "确认推送" ? "confirm" : "cancel", code: match[2]!.toUpperCase() };
}

/**
 * Answers a pending robot push request before any Runtime run starts. Only the
 * member who triggered the request, in the same conversation, can answer it;
 * the model is never involved in confirmation.
 */
export function handleRobotPushCommand(input: {
  registry: Registry;
  installationId: string;
  senderId: string;
  text: string;
  inboxId: string;
  now: number;
}): string | null {
  const command = parseRobotPushCommand(input.text);
  if (command === null) return null;
  const store = input.registry.announcements();
  const request = store.findRequestByCode({ installationId: input.installationId, senderId: input.senderId, code: command.code });
  if (request === null) {
    return store.requestCodeExists(input.installationId, command.code)
      ? "只有发起这次推送的成员可以确认或取消。"
      : `没有找到确认码为 ${command.code} 的待确认推送。`;
  }
  const robot = request.targets[0]?.displayName ?? "群机器人";
  try {
    store.respondToRequest({
      commandId: `robot-push-reply:${input.inboxId}`,
      announcementId: request.announcementId,
      installationId: input.installationId,
      senderId: input.senderId,
      decision: command.decision,
      now: input.now,
    });
  } catch (error) {
    if (!(error instanceof AnnouncementRequestError)) throw error;
    if (error.code === "expired") return `确认码 ${command.code} 已过期，推送未发送。需要的话请重新让我推送。`;
    if (error.code === "not_requester") return "只有发起这次推送的成员可以确认或取消。";
    return `这次推送已经处理过（当前状态：${request.status}），不会重复发送。`;
  }
  return command.decision === "confirm"
    ? `已确认，正在推送到「${robot}」：${request.title}`
    : `已取消推送到「${robot}」的消息：${request.title}`;
}
