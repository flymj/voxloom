import { button, el, note } from "../../ui/dom.ts";
import { safeDiagnostic } from "../../core/redact.ts";
import type { FeatureContext } from "../types.ts";
import { columnFor, columns, labels, type Task, type Detail, type Snapshot } from "./model.ts";

export function time(value: number | null): string { return value === null ? "尚无记录" : new Date(value).toLocaleString(); }
export function taskBoard(ctx: Pick<FeatureContext, "isCurrent">, tasks: Task[], selectTask: (task: Task) => void, stale: boolean) {
  const node = el("section", "ops-board-wrap");
  if (stale) node.append(note("数据已过期：保留上次事实，读取失败不代表执行失败。", "ops-warning"));
  const invalid = tasks.filter(task => columnFor(task.status) === null);
  if (invalid.length) node.append(note("数据契约警告：未知状态，已禁用操作。" + invalid.map(task => `${task.taskId}: ${task.status}`).join(" · "), "ops-warning"));
  const grid = el("div", "ops-board");
  for (const [key, label] of columns) {
    const column = el("section", `ops-column ops-${key}`), members = tasks.filter(task => columnFor(task.status) === key);
    const heading = el("div", "ops-column-heading"); heading.append(el("h3", "", label), el("span", "ops-count", String(members.length))); column.append(heading);
    if (!members.length) column.append(note("暂无任务", "ops-empty"));
    for (const task of members) {
      const card = el("article", "ops-card");
      card.append(button(task.prompt.length > 120 ? task.prompt.slice(0, 120) + "…" : task.prompt, () => { if (ctx.isCurrent()) selectTask(task); }, "ops-card-title"));
      card.append(note(labels[task.status] ?? task.status, "ops-state"), note(`Agent ${task.scope.agentId} · r${task.snapshot.agentRevision}`, "ops-meta"));
      card.append(note(`目标 ${task.explicitTargetIds.join("、") || "未选择"}`, "ops-meta"));
      card.append(note(task.executionAt === null ? "暂无执行反馈" : `最近执行事件 ${time(task.executionAt)}`, "ops-meta"));
      if (task.executionAt !== null && Date.now() - task.executionAt > 60000 && !task.terminalAt) card.append(note("近期无执行反馈；不代表失败或卡住", "ops-meta"));
      const end = task.terminalAt ?? Date.now(); card.append(note(`已历时 ${Math.max(0, Math.floor((end - task.createdAt) / 1000))} 秒 · ${task.taskId}`, "ops-meta"));
      column.append(card);
    }
    grid.append(column);
  }
  node.append(grid); return { node };
}

export function resourceSnapshot(snapshot: Snapshot): HTMLElement {
  const node = el("div", "ops-snapshot");
  node.append(note(`Agent 修订 r${snapshot.agentRevision} · 接单时冻结资源，后续调用仍须核对当前授权。`, "ops-meta"));
  node.append(note(`冻结 Skills：${snapshot.skills.map(skill => `${skill.name} @ ${skill.digest}`).join(" · ") || "无"}`, "ops-meta"));
  node.append(note(`知识库：${snapshot.knowledgeBases.map(kb => `${kb.kbId} · ${kb.revision ?? "未固定内容版本"}`).join(" · ") || "无"}`, "ops-meta"));
  node.append(note(`已分配目标版本：${snapshot.targets.map(target => `${target.targetId} v${target.configVersion}`).join(" · ") || "无"}`, "ops-meta"));
  return node;
}
export function taskDetail(_ctx: Pick<FeatureContext, "isCurrent">, detail: Detail, logSlot: HTMLElement | null = null) {
  const node = el("section", "ops-detail"), { task } = detail;
  node.append(el("h2", "", `任务 ${task.taskId}`), note(`${labels[task.status] ?? "数据契约警告：" + task.status} · r${task.revision}`, "ops-state"));
  node.append(el("h3", "", "原始 Prompt"), el("pre", "ops-text", task.prompt), resourceSnapshot(task.snapshot));
  node.append(note(`运行 ${task.runId ?? "尚未开始"} · 会话 ${task.sessionId ?? "尚无"} · 前序任务 ${task.retryOfTaskId ?? "无"}`, "ops-meta"));
  const facts = el("dl", "ops-facts");
  for (const [name, value] of [["执行", labels[task.status] ?? task.status], ["结果质量", task.result?.quality ?? (task.status === "completed" ? "结果同步中" : "尚无已发布结果")], ["通知投递", task.delivery.state], ["日志完整性", task.logCapture.state]]) facts.append(el("dt", "", name), el("dd", "", value));
  node.append(facts);
  if (task.result) {
    node.append(el("h3", "", "已发布结果"), el("pre", "ops-text", task.result.summary ?? "结果仅包含证据引用"));
    node.append(el("h3", "", "局限"), note(task.result.limitations.join("\n") || "服务未报告局限；不代表问题已解决。", "ops-text"));
    node.append(note(`已记录 ${task.result.references.length} 个证据引用；尚无可访问的作用域下载接口。`, "ops-meta"));
  }
  if (task.error) node.append(note(safeDiagnostic(`${task.error.code}: ${task.error.message}`), "ops-warning"));
  if (task.status === "unknown_outcome") node.append(note("远程影响尚未确认。不要直接重放；新的任务可能造成重复影响，原始未知终态将保留。", "ops-warning"));
  if (task.cancellationRequestedAt !== null) node.append(note(`取消请求记录 ${time(task.cancellationRequestedAt)}；请求不是终止或回滚证明。`, "ops-warning"));
  if (detail.pendingAction) node.append(el("h3", "", "服务端等待操作"), note(detail.pendingAction.prompt), note(`${detail.pendingAction.kind} · ${detail.pendingAction.actionId} r${detail.pendingAction.revision} · 所有人 ${detail.pendingAction.ownerOperatorId} · 到期 ${time(detail.pendingAction.expiresAt)}`, "ops-meta"));
  node.append(el("h3", "", "授权与审计"));
  for (const grant of detail.grants) node.append(note(`${grant.grantId} r${grant.revision} · ${grant.scope.sideEffectCeiling} · ${grant.scope.operationKinds.join(" / ")} · ${grant.scope.targetIds.map(target => `${target.targetId} v${target.configVersion}`).join("、")} · 签发人 ${grant.issuer.operatorId} · 到期 ${time(grant.expiresAt)} · ${grant.revokedAt === null ? "未撤销（仍需实时核验）" : "已撤销"}`, "ops-meta"));
  if (!detail.grants.length) node.append(note("尚未授予机器权限", "ops-meta"));
  for (const record of detail.grantAudit) node.append(note(`${record.action} · r${record.grantRevision} · ${record.operatorId} · ${time(record.createdAt)}`, "ops-meta"));
  node.append(el("h3", "", "可核对事件"));
  const timeline = el("ol", "ops-events");
  for (const event of detail.events.items) {
    const entry = el("li", "ops-event");
    entry.append(note(`${event.source}:${event.eventId} · 位置 ${event.cursor} · ${event.kind} · ${time(event.eventAt)}`, "ops-meta"));
    // Only typed public progress text; never parse model text as lifecycle or expose raw journal payloads.
    if ((event.data.kind === "progress" || event.data.kind === "note") && typeof event.data.text === "string") entry.append(note("公开 Agent 更新（不决定执行状态）", "ops-meta"), el("pre", "ops-text", event.data.text));
    timeline.append(entry);
  }
  node.append(timeline);
  if (!detail.events.items.length) node.append(note("暂无事件；不推断进展。", "ops-meta"));
  // The run-log panel is a caller-owned persistent node: it keeps the pages the
  // owner already read across detail re-renders, so it is re-parented, not rebuilt.
  if (logSlot === null) node.append(note("日志 API 尚未接入，暂不提供日志查看或下载。", "ops-meta"));
  else node.append(logSlot);
  node.append(note("手动效果审批、问题回复和未知结果核对接口尚不可用；不会伪造检查点。", "ops-meta"));
  return { node };
}
