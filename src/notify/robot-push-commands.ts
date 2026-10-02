import { AnnouncementRequestError } from "../announcements/store.ts";
import type { Registry } from "../storage/registry.ts";
import { parseRobotPushCommand } from "./robot-push-command-text.ts";

export { parseRobotPushCommand, type RobotPushCommand } from "./robot-push-command-text.ts";

/**
 * Answers a pending robot push request before any Runtime run starts. Only the
 * member who triggered the request, in the same conversation, can answer it;
 * the model is never involved in confirmation. `sourceId` names the inbox of
 * the turn that created the request, so a Chat answer can ride back as a host
 * notice on that push-intent run instead of a room message.
 */
export function handleRobotPushCommand(input: {
  registry: Registry;
  installationId: string;
  senderId: string;
  text: string;
  inboxId: string;
  now: number;
}): { text: string; sourceId: string | null } | null {
  const command = parseRobotPushCommand(input.text);
  if (command === null) return null;
  const store = input.registry.announcements();
  const request = store.findRequestByCode({ installationId: input.installationId, senderId: input.senderId, code: command.code });
  if (request === null) {
    return { sourceId: null, text: `没有找到确认码为 ${command.code} 的待确认推送；只有发起这次推送的成员可以确认或取消。` };
  }
  const robot = request.targets[0]?.displayName ?? "群机器人";
  const sourceId = request.request?.sourceId ?? null;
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
    if (error.code === "expired") return { sourceId, text: `确认码 ${command.code} 已过期，推送未发送。需要的话请重新让我推送。` };
    if (error.code === "not_requester") return { sourceId, text: "只有发起这次推送的成员可以确认或取消。" };
    return { sourceId, text: `这次推送已经处理过（当前状态：${request.status}），不会重复发送。` };
  }
  return {
    sourceId,
    text: command.decision === "confirm"
      ? `已确认，正在推送到「${robot}」：${request.title}`
      : `已取消推送到「${robot}」的消息：${request.title}`,
  };
}
