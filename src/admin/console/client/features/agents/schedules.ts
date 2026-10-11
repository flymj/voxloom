import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { scrub } from "../personal-account/metadata.ts";
import { scheduleList, scheduleRuns, scheduleSection, type ScheduleItem, type ScheduleRun } from "../personal-tasks/schedules.ts";

const base = "/api/auth/v1/personal-schedules";
const errorStatus = (error: unknown): unknown => error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;

/** Personal plans for one owned Agent; this panel never creates a task or a schedule. */
export function createAgentSchedulesPage(ctx: FeatureContext, agentId: string): FeaturePage & { setConversationAvailable(available: boolean): void } {
  const owner = ctx.session.user?.userId, operator = ctx.session.operator;
  const node = el("section", "panel agent-schedules"), head = el("div", "agent-schedules-head"), tools = el("div", "buttons");
  const hint = note(""), message = status(), content = el("div");
  let disposed = false, loading = false, acting = false, conversationAvailable = false, readEpoch = 0, historyEpoch = 0;
  let state: "loading" | "ready" | "failed" = "loading", items: ScheduleItem[] = [], open: { id: string | null; runs: ScheduleRun[] | null } = { id: null, runs: null };
  function current(): boolean {
    if (disposed) return false;
    if (!ctx.isCurrent() || ctx.session.operator !== operator || ctx.session.user?.userId !== owner) { dispose(); return false; }
    return true;
  }
  const interactive = () => current() && node.isConnected && !operator && !!owner;
  const liveRow = (item: ScheduleItem) => interactive() && !loading && state === "ready" && items.some(row => row === item);
  const available = (item: ScheduleItem) => liveRow(item) && !acting;
  const refreshButton = button("刷新定时任务", () => { if (interactive() && !acting && !loading) void refresh(); }, "button small");
  const converse = button("到首页对话", () => { if (interactive() && !acting && conversationAvailable) ctx.navigate("#home"); }, "button small");
  head.append(el("h2", "section-title", "定时任务"), tools); tools.append(refreshButton, converse);
  node.append(head, hint, message, content);
  node.setAttribute("aria-label", "此 Agent 的定时任务");

  function render() {
    if (!current()) return;
    refreshButton.disabled = acting || loading;
    converse.disabled = acting || !conversationAvailable;
    hint.textContent = conversationAvailable ? "选择此 Agent 后说“每天 9 点整理项目进展”；执行结果保存在「我的任务」。" : "此 Agent 当前不能通过首页设置定时任务；已有计划仍可查看和管理。";
    node.setAttribute("aria-busy", String(loading || acting));
    scrub(content); content.replaceChildren();
    if (state === "failed") content.append(note("定时任务暂时无法读取，请刷新重试。"));
    else if (state === "loading") content.append(note("正在读取定时任务…"));
    else if (!items.length) content.append(note("暂无定时任务。"));
    else {
      const list = scheduleSection(items, open, {
        pause: item => { void mutate(item, "pause"); }, resume: item => { void mutate(item, "resume"); },
        remove: item => { void mutate(item, "delete"); }, runs: item => { void history(item); },
      });
      list.className = "schedules-section agent-schedules-list";
      list.querySelector("h2")?.remove();
      for (const control of list.querySelectorAll<HTMLButtonElement>("button")) control.disabled = acting || loading;
      content.append(list);
    }
  }
  async function read() {
    if (!interactive()) return;
    const ticket = ++readEpoch; historyEpoch++; loading = true; open = { id: null, runs: null }; render();
    try {
      const value = scheduleList(await ctx.request(base));
      if (!current() || ticket !== readEpoch) return;
      items = value.filter(item => item.ownerAccountId === owner && item.agentId === agentId); state = "ready";
    } catch { if (current() && ticket === readEpoch) { items = []; state = "failed"; } }
    finally { if (current() && ticket === readEpoch) { loading = false; render(); } }
  }
  async function refresh() {
    if (!interactive() || acting) return;
    message.textContent = ""; await read();
  }
  async function mutate(item: ScheduleItem, action: "pause" | "resume" | "delete") {
    if (!available(item)) return;
    acting = true; message.textContent = ""; historyEpoch++; render();
    try {
      if (action === "delete") {
        const answer = await ctx.dialogs.ask("确认删除定时任务", "删除后不再自动运行：" + item.summary + "。已创建的任务不受影响。", [["cancel", "返回"], ["yes", "确认删除"]] as const, "cancel");
        if (!liveRow(item) || answer !== "yes") return;
      }
      if (!liveRow(item)) return;
      await ctx.request(base + "/" + item.id + "/" + action, { method: "POST", body: { expectedRevision: item.revision } });
      if (!current()) return;
      await read();
      if (current()) message.textContent = action === "delete" ? "定时任务已删除。" : action === "pause" ? "定时任务已暂停。" : "定时任务已恢复。";
    } catch (error) {
      if (!current()) return;
      const code = errorStatus(error);
      if (code === 409 || code === 404) {
        await read();
        if (current()) message.textContent = code === 409 ? "定时任务已变化，已刷新。" : "未找到此定时任务或无法访问。";
      } else message.textContent = "操作未完成，请刷新并核对状态。";
    } finally { acting = false; if (current()) render(); }
  }
  async function history(item: ScheduleItem) {
    if (!available(item)) return;
    const ticket = ++historyEpoch;
    if (open.id === item.id) { open = { id: null, runs: null }; render(); return; }
    open = { id: item.id, runs: null }; message.textContent = ""; render();
    try {
      const runs = scheduleRuns(await ctx.request(base + "/" + item.id + "/runs?limit=5"));
      if (!liveRow(item) || ticket !== historyEpoch) return;
      open = { id: item.id, runs };
    } catch {
      if (!current() || ticket !== historyEpoch) return;
      open = { id: null, runs: null }; message.textContent = "运行记录读取失败，请刷新重试。";
    }
    if (current() && ticket === historyEpoch) render();
  }
  function dispose() {
    if (disposed) return;
    disposed = true; readEpoch++; historyEpoch++; items = []; open = { id: null, runs: null };
    scrub(node); node.replaceChildren();
  }
  if (operator || !owner) { node.hidden = true; node.replaceChildren(); }
  else render();
  return { node, refresh, dispose, isDirty: () => false, isBusy: () => current() && acting, beforeLeave: async () => !current() || !acting,
    setConversationAvailable(available) { if (!current()) return; conversationAvailable = available; if (!operator && owner) render(); } };
}
