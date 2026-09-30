import { safeDiagnostic } from "../../core/redact.ts";
import { button, el, note, tableScroll } from "../../ui/dom.ts";
import type { Conversation, Installation } from "./model.ts";
export function discovery(conversations: Conversation[], installations: Installation[], bind?: (conversation: Conversation) => void): HTMLElement {
  const panel = el("section", "panel"), title = el("div", "panel-title"); title.append(el("h2", "", "已发现会话")); panel.append(title);
  const table = el("table", "agents-table fluid"), head = el("tr");
  for (const label of ["会话", "渠道 / 连接", "类型", "绑定状态", "最近发现", "操作"]) head.append(el("th", "", label));
  const thead = el("thead"); thead.append(head); const body = el("tbody");
  for (const conversation of conversations.filter(c => c.provider !== "chat")) {
    const installation = installations.find(i => i.connectionId === conversation.connectionId && i.conversationId === conversation.conversationId);
    const row = el("tr");
    for (const value of [conversation.displayName + " · " + conversation.conversationId, conversation.provider + " · " + conversation.connectionId, conversation.conversationKind === "group" ? "群聊" : conversation.conversationKind === "direct" ? "单聊" : "会话", installation ? "已绑定 · " + installation.state : "待绑定", String(conversation.lastSeenAt ?? "未知")]) row.append(el("td", "", value));
    // The pending row is itself the way in: the head button is easy to miss and
    // its form opens far below a long table.
    const action = el("td", "");
    if (!installation && bind) action.append(button("绑定", () => bind(conversation)));
    row.append(action);
    body.append(row);
  }
  table.append(thead, body); panel.append(tableScroll(table)); if (!conversations.length) panel.append(note("尚未发现会话。")); return panel;
}
interface DreamState { lastDreamDay: string; cursorRecordedAt: number; cursorMessageId: string }
interface DreamRecord {
  dreamId: string; dreamDay: string; status: "completed" | "skipped_empty" | "failed";
  rangeStartAt: number; rangeEndAt: number; messageCount: number; chunkCount: number;
  summary: string; entryCount: number; runtimeRunIds: string[]; errorText: string; createdAt: number;
}
export interface DreamJournal { installationId: string; dreamState: DreamState | null; journal: DreamRecord[] }
export function dreamJournal(detail: DreamJournal): HTMLElement {
  const node = el("section", "panel"); node.append(el("h2", "", "自省日志"), note("实例 " + detail.installationId));
  const datum = (label: string, value: unknown) => { const row = el("div", "field"); row.append(el("strong", "field-label", label), el("span", "", String(value ?? "无"))); return row; };
  if (detail.dreamState) node.append(datum("最近梦境日", detail.dreamState.lastDreamDay), datum("游标记录时间", detail.dreamState.cursorRecordedAt), datum("游标消息", detail.dreamState.cursorMessageId));
  for (const item of detail.journal) {
    const record = el("article", "panel"); record.append(el("h3", "", item.dreamDay), datum("记录 ID", item.dreamId), datum("状态", item.status), datum("消息范围", `${item.rangeStartAt} → ${item.rangeEndAt}`), datum("消息数", item.messageCount), datum("分段数", item.chunkCount), datum("沉淀知识数", item.entryCount), datum("自省摘要", item.summary), datum("运行记录", item.runtimeRunIds.join("、")), datum("失败详情", item.errorText ? safeDiagnostic(item.errorText) : "无"), datum("记录时间", item.createdAt)); node.append(record);
  }
  if (!detail.journal.length) node.append(note("还没有自省记录。"));
  return node;
}
