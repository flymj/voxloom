import { safeDiagnostic } from "../../core/redact.ts";
import { el, note } from "../../ui/dom.ts";
import { taskState, type TaskDetail } from "./model.ts";

// Both spellings occur: run rows use snake_case, telemetry payloads camelCase.
const DIAGNOSTIC_KEY = /error|lasterror|diagnostic|reason_?code/i;
/**
 * Render one metadata tree. Transport diagnostics can embed webhook URLs,
 * tokens or signing secrets, so a diagnostic key redacts its whole subtree:
 * array elements and nested objects inherit the flag, because a secret that
 * moves one level down is still a secret. Agent output and user text carry no
 * diagnostic key and stay verbatim.
 */
export function metadata(label: string, value: unknown, diagnostic = DIAGNOSTIC_KEY.test(label)): HTMLElement {
  const section = el("section", "detail"); section.append(el("h3", "", label));
  if (value === null || value === undefined) { section.append(note("尚无记录")); return section; }
  if (typeof value !== "object") { section.append(el("pre", "mono", diagnostic ? safeDiagnostic(value) : String(value))); return section; }
  if (Array.isArray(value)) {
    if (!value.length) section.append(note("暂无记录"));
    value.forEach((item, i) => section.append(metadata(String(i + 1), item, diagnostic)));
  } else {
    const list = el("dl");
    for (const [key, item] of Object.entries(value)) {
      const flagged = diagnostic || DIAGNOSTIC_KEY.test(key);
      list.append(el("dt", "", key)); const data = el("dd");
      if (item !== null && typeof item === "object") data.append(metadata(key, item, flagged));
      else data.append(el("pre", "mono", item == null ? "—" : flagged ? safeDiagnostic(item) : String(item)));
      list.append(data);
    }
    section.append(list);
  }
  return section;
}
export function taskDetails(detail: TaskDetail): HTMLElement {
  const host = el("div", "detail"), { task, incidentTimeline: incident } = detail;
  host.append(el("h2", "", "任务 " + task.taskId), note(`执行：${taskState(task.status)} · 修订 ${task.revision} · 尝试 ${task.attemptCount}`));
  host.append(metadata("发起人与要求", { 发起人: task.actorDisplayName || task.actorId, actorId: task.actorId, installationId: task.installationId, 原始要求: task.request }));
    // task.errorText is a transport diagnostic (channel errors carry webhook
  // URLs and signing secrets); agent output in resultText stays verbatim.
  host.append(metadata("执行结果", task.resultText), metadata("失败详情", safeDiagnostic(task.errorText)));
  host.append(metadata("执行与投递（分别核对）", { 执行: taskState(incident.execution?.lifecycle), 质量: incident.execution?.quality, 接单回应: taskState(incident.delivery?.acceptance), 结果投递: taskState(incident.delivery?.terminal), 事件投影: incident.projection?.divergent === true ? "需要核对 / 需要重建" : incident.projection?.divergent === false ? "一致" : "未知", lag: incident.projection?.lag }));
  for (const entry of detail.attempts) {
    const part = el("section", "panel"); part.append(el("h3", "", "尝试 " + entry.attempt.attemptId));
    part.append(metadata("执行尝试", entry.attempt), metadata("仓库授权快照", entry.authority), metadata("结果与证据", entry.result), metadata("执行运行与 receipt", entry.runs), metadata("投递记录与回执", entry.deliveries), metadata("等待用户输入", entry.waitingPrompt)); host.append(part);
  }
  host.append(metadata("因果事件", incident.events), metadata("事件投影", incident.projection), metadata("执行遥测（仅服务端已记录）", incident.telemetry));
  host.append(metadata("通知与回执", detail.notification), metadata("消息效果与调度", detail.messageEffects), metadata("调度", detail.schedule), metadata("历史执行运行", detail.runs), metadata("任务事件", detail.events), metadata("逻辑任务", detail.logicalTask));
  const { request: _request, resultText: _result, errorText: _error, ...remaining } = task;
  host.append(metadata("任务快照与已知时间", remaining)); return host;
}
