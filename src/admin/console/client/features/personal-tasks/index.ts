import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { ApiError } from "../../core/errors.ts";
import { scrub, uuid } from "../personal-account/metadata.ts";
import { taskList, taskView } from "./model.ts";
import { taskDetail, taskRows, type TaskActions } from "./view.ts";
export function createPersonalTasksPage(ctx: FeatureContext, taskId?: string): FeaturePage {
  const node = el("section", "page personal-tasks-page"), header = el("header", "page-head"), heading = el("div"), content = el("div", "personal-tasks-content"), message = status();
  node.dataset.design = "v2";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, loading = false, acting = false, epoch = 0, renderEpoch = 0;
  function dispose() { if (disposed) return; disposed = true; epoch++; renderEpoch++; loading = false; scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  const retry = button("重新读取我的任务", () => { if (current()) void refresh(); });
  heading.append(el("h1", "", taskId ? "任务详情" : "我的任务"), note("仅查看由当前账号发起的个人请求。")); header.append(heading, retry);
  if (taskId) header.append(button("返回我的任务", () => { if (current() && !loading) ctx.navigate("#tasks"); }));
  node.append(header, message, content);
  if (operator) { retry.remove(); message.textContent = "平台模式不能读取个人任务，请使用个人账号登录。"; }
  const base = "/api/auth/v1/personal-tasks/";
  function lock(value: boolean) { for (const control of content.querySelectorAll<HTMLButtonElement | HTMLTextAreaElement>("button, textarea")) control.disabled = value; }
  /** One command at a time. A 409 means the view was stale: reload it and say so. */
  async function command(path: string, body: unknown, validate?: () => string | null, confirmText?: string) {
    if (!current() || acting || loading || !taskId) return;
    const invalid = validate?.() ?? null; if (invalid) { message.textContent = invalid; return; }
    acting = true; lock(true); message.textContent = "正在提交…";
    const ticket = epoch;
    try {
      if (confirmText && await ctx.dialogs.ask("确认取消任务", confirmText, [["cancel", "返回"], ["yes", "确认取消"]] as const, "cancel") !== "yes") { if (current()) message.textContent = ""; return; }
      if (!current() || ticket !== epoch) return;
      await ctx.request(base + taskId + path, { method: "POST", body });
      acting = false; if (current()) await refresh("已提交，已刷新。");
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.status === 409) { acting = false; await refresh("状态已变化，已刷新。"); }
      else message.textContent = error instanceof ApiError && error.status === 404 ? "未找到此任务或无法访问。" : error instanceof ApiError && error.status === 400 ? "提交内容无效，请检查后重试。" : "操作未完成，请重新读取并核对状态。";
    } finally { acting = false; if (current()) lock(false); }
  }
  const actions: TaskActions = {
    decide: (approvalId, revision, decision) => { void command("/approvals/" + approvalId, { expectedRevision: revision, decision }); },
    resume: () => { void command("/resume", { expectedRevision: revision() }); },
    reply: text => { const answer = text.trim(); void command("/reply", { expectedRevision: revision(), message: answer }, () => !answer ? "请输入回复内容。" : Array.from(answer).length > 4000 ? "回复不能超过 4000 个字符。" : null); },
    cancel: () => { void command("/cancel", {}, undefined, "取消后任务不再继续，已进行的操作不会自动撤回。确认取消？"); },
  };
  let taskRevision = 0;
  function revision() { return taskRevision; }
  async function refresh(notice = "") {
    if (!current() || operator || !owner || loading) return;
    const ticket = ++epoch; loading = true; retry.disabled = true; renderEpoch++; scrub(content); message.textContent = "正在读取个人任务…";
    try {
      uuid(owner); if (taskId !== undefined) uuid(taskId);
      const value = await ctx.request("/api/auth/v1/personal-tasks" + (taskId === undefined ? "?limit=20" : "/" + taskId));
      if (!current() || ticket !== epoch) return;
      const viewEpoch = ++renderEpoch;
      const detail = taskId === undefined ? null : taskView(value, owner, taskId); if (detail) taskRevision = detail.revision;
      content.append(detail === null ? taskRows(taskList(value, owner), id => { if (current() && !loading && viewEpoch === renderEpoch) ctx.navigate("#tasks/" + id); }) : taskDetail(detail, ctx.session.user?.displayName || ctx.session.user?.username || "当前账号", actions));
      message.textContent = notice;
    } catch (error) {
      if (current() && ticket === epoch) {
        scrub(content);
        message.textContent = error instanceof ApiError && (error.status === 404 || error.status === 403) ? "未找到此任务或无法访问。" : error instanceof ApiError && error.status === 503 ? "个人任务服务暂不可用，请稍后明确重新读取。" : "个人任务读取失败，请重新读取。";
      }
    } finally { if (current() && ticket === epoch) { loading = false; retry.disabled = false; } }
  }
  return { node, refresh, dispose, isDirty: () => false, isBusy: () => current() && (loading || acting), beforeLeave: async () => !current() || !(loading || acting) };
}
