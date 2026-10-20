import { el } from "./dom.ts";

/** statusBadge(kind, text): the site-wide status chip (spec §3). ok=green
 *  (已连接/已启用), warn=orange (缺凭据/需重新确认), error=red (不可达/失败),
 *  neutral=grey (未检查/已停用). Colours come from the --vl-* tokens in ui.css. */
export type StatusKind = "ok" | "warn" | "error" | "neutral";
export function statusBadge(kind: StatusKind, text: string): HTMLSpanElement {
  const node = el("span", `vl-badge vl-badge-${kind}`, text);
  node.dataset.kind = kind;
  return node;
}

/** levelBadge(level, reason?): permission level chip (spec §5.1) showing
 *  读 (grey) / 写 (orange) / 高 (red). A high-risk badge carries the tooltip
 *  「高风险：破坏性」 or 「高风险：对外发送」 (plain 「高风险」 without a reason). */
export type PermissionLevel = "read" | "write" | "high";
export type HighRiskReason = "destructive" | "external_send";
const LEVEL_TEXT: Record<PermissionLevel, string> = { read: "读", write: "写", high: "高" };
export function levelBadge(level: PermissionLevel, reason?: HighRiskReason): HTMLSpanElement {
  const node = el("span", `vl-badge vl-level vl-level-${level}`, LEVEL_TEXT[level]);
  node.dataset.level = level;
  if (level === "high") {
    node.title = reason === "destructive" ? "高风险：破坏性" : reason === "external_send" ? "高风险：对外发送" : "高风险：破坏性/对外发送";
  } else node.title = level === "read" ? "只读：不改变任何状态" : "写：会修改数据";
  return node;
}
