import { el, note } from "../../ui/dom.ts";
import { announcementStatus, deliveryUnknown, safeDiagnostic, type Announcement, type AnnouncementCandidate, type AnnouncementTarget } from "./model.ts";

function text(host: HTMLElement, label: string, value: unknown) { const row = el("div", "field"); row.append(el("strong", "", label), el("pre", "mono", value == null ? "—" : String(value))); host.append(row); }
export function candidateLabel(target: AnnouncementCandidate): string { return `${target.kind === "robot" ? "群机器人" : "绑定会话"} · ${target.displayName} · ${target.robotId || target.installationId || target.targetId}`; }
export function targetDetails(target: AnnouncementTarget): HTMLElement {
  const host = el("section", "panel"); host.append(el("h3", "", candidateLabel(target)), note(deliveryUnknown(target) ? "结果未知，可能已送达。请先核对群消息，重试可能重复发送；不会自动重试。" : announcementStatus(target.status), "message"));
  const fields: Array<[string, unknown]> = [["投递记录 ID", target.targetId], ["目标类型", target.kind || "conversation"], ["Installation", target.installationId], ["Provider", target.provider], ["Connection", target.connectionId], ["Conversation", target.conversationId], ["会话类型", target.conversationKind], ["Sender", target.senderId], ["Robot", target.robotId], ["Binding", target.bindingId], ["顺序", target.ordinal], ["投递尝试", target.attemptCount], ["回执", safeDiagnostic(target.providerMessageId)], [target.kind === "robot" ? "错误摘要（最多 1000 字）" : "完整错误", safeDiagnostic(target.lastError, target.kind === "robot" ? 1000 : undefined)], ["送达时间", time(target.deliveredAt)], ["更新时间", time(target.updatedAt)], ["下次可用时间", time(target.availableAt)], ["租约持有者", safeDiagnostic(target.leaseOwner)], ["租约到期", time(target.leaseUntil)], ["记忆已保留", target.memoryRetained]];
  for (const [label, value] of fields) if (value !== undefined) text(host, label, value); return host;
}
export function time(value: number | null | undefined): string { return value == null ? "—" : new Date(value).toISOString(); }
export function announcementDetails(item: Announcement): HTMLElement {
  const host = el("div", "detail"); host.append(el("h2", "", item.title || "广播 " + item.announcementId), note(announcementStatus(item.status)));
  for (const [label, value] of [["广播 ID", item.announcementId], ["Agent", `${item.agentDisplayName || item.agentId} · ${item.agentId} · r${item.agentRevision}`], ["广播修订", item.revision], ["来源", item.origin], ["投递统计", `${item.deliveredCount ?? 0}/${item.targetCount ?? item.targets?.length ?? 0} 已送达；${item.failedCount ?? 0} 失败`], ["生成要求", item.prompt], ["完整正文", item.body], ["创建时间", time(item.createdAt)], ["确认时间", time(item.confirmedAt)], ["更新时间", time(item.updatedAt)]] as Array<[string, unknown]>) text(host, label, value);
  for (const link of item.links || []) text(host, link.title, link.url);
  if (item.origin === "agent_request") host.append(note("请由发起人在原会话确认推送；控制台不能代为编辑或确认。", "message"));
  if (item.request) for (const [key, value] of Object.entries(item.request)) text(host, "发起请求 · " + key, value);
  host.append(el("h3", "", "冻结的完整投递目标")); for (const target of item.targets || []) host.append(targetDetails(target)); return host;
}
