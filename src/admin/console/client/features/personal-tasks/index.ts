import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { ApiError } from "../../core/errors.ts";
import { scrub, uuid } from "../personal-account/metadata.ts";
import { taskList, taskView } from "./model.ts";
import { taskDetail, taskRows } from "./view.ts";
export function createPersonalTasksPage(ctx: FeatureContext, taskId?: string): FeaturePage {
  const node = el("section", "page personal-tasks-page"), header = el("header", "page-head"), heading = el("div"), content = el("div", "personal-tasks-content"), message = status();
  node.dataset.design = "v2";
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, loading = false, epoch = 0, renderEpoch = 0;
  function dispose() { if (disposed) return; disposed = true; epoch++; renderEpoch++; loading = false; scrub(node); }
  function current() { if (disposed) return false; if (!ctx.isCurrent() || ctx.session.user?.userId !== owner || ctx.session.operator !== operator) { dispose(); return false; } return true; }
  const retry = button("重新读取我的任务", () => { if (current()) void refresh(); });
  heading.append(el("h1", "", taskId ? "任务详情" : "我的任务"), note("仅查看由当前账号发起的个人请求。")); header.append(heading, retry);
  if (taskId) header.append(button("返回我的任务", () => { if (current() && !loading) ctx.navigate("#tasks"); }));
  node.append(header, message, content);
  if (operator) { retry.remove(); message.textContent = "平台模式不能读取个人任务，请使用个人账号登录。"; }
  async function refresh() {
    if (!current() || operator || !owner || loading) return;
    const ticket = ++epoch; loading = true; retry.disabled = true; renderEpoch++; scrub(content); message.textContent = "正在读取个人任务…";
    try {
      uuid(owner); if (taskId !== undefined) uuid(taskId);
      const value = await ctx.request("/api/auth/v1/personal-tasks" + (taskId === undefined ? "?limit=20" : "/" + taskId));
      if (!current() || ticket !== epoch) return;
      const viewEpoch = ++renderEpoch;
      content.append(taskId === undefined ? taskRows(taskList(value, owner), id => { if (current() && !loading && viewEpoch === renderEpoch) ctx.navigate("#tasks/" + id); }) : taskDetail(taskView(value, owner, taskId), ctx.session.user?.displayName || ctx.session.user?.username || "当前账号"));
      message.textContent = "";
    } catch (error) {
      if (current() && ticket === epoch) {
        scrub(content);
        message.textContent = error instanceof ApiError && (error.status === 404 || error.status === 403) ? "未找到此任务或无法访问。" : error instanceof ApiError && error.status === 503 ? "个人任务服务暂不可用，请稍后明确重新读取。" : "个人任务读取失败，请重新读取。";
      }
    } finally { if (current() && ticket === epoch) { loading = false; retry.disabled = false; } }
  }
  return { node, refresh, dispose, isDirty: () => false, isBusy: () => current() && loading, beforeLeave: async () => !current() || !loading };
}
