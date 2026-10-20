import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { featureOn } from "../../core/features.ts";

const nextActions = {
  create_agent: ["创建 Agent", "#agents/new", "先定义 Agent 的模型、指令与能力。"],
  connect_channel: ["接入连接", "#connections", "配置一个入站连接，再发现并绑定会话。"],
  review_health: ["检查连接健康", "#connections", "核对当前健康状态与过期检查；保存配置不会发送测试消息。"],
  discover_conversation: ["查看会话发现", "#installations", "连接就绪后，在目标渠道向机器人发送消息以发现会话，再显式绑定。"],
  bind_installation: ["绑定会话", "#installations", "为已发现会话选择 Agent 和明确的仓库访问上限。"],
} as const;
interface Overview {
  agents: { total: number; enabled: number };
  channels: { total: number; enabled: number; ready: number; stale: number; stopped: number; connecting: number; degraded: number; needsAttention: number };
  installations: { total: number; active: number };
  tasks: { total: number; states: Record<string, number> };
  notificationFailures: number;
  nextAction: keyof typeof nextActions;
}
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid overview"); return value as Record<string, unknown>; }
function number(value: unknown): number { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid overview count"); return value; }
function parse(value: unknown): Overview {
  const r = object(value), a = object(r.agents), c = object(r.channels), i = object(r.installations), t = object(r.tasks);
  const nextAction = r.nextAction;
  if (typeof nextAction !== "string" || !Object.hasOwn(nextActions, nextAction)) throw new Error("Invalid next action");
  const states = Object.fromEntries(Object.entries(object(t.states)).map(([key, count]) => {
    if (!/^[a-z_]{1,64}$/u.test(key)) throw new Error("Invalid task state");
    return [key, number(count)];
  }));
  const result: Overview = {
    agents: { total: number(a.total), enabled: number(a.enabled) },
    channels: { total: number(c.total), enabled: number(c.enabled), ready: number(c.ready), stale: number(c.stale), stopped: number(c.stopped), connecting: number(c.connecting), degraded: number(c.degraded), needsAttention: number(c.needsAttention) },
    installations: { total: number(i.total), active: number(i.active) },
    tasks: { total: number(t.total), states }, notificationFailures: number(r.notificationFailures), nextAction: nextAction as keyof typeof nextActions,
  };
  if (result.agents.enabled > result.agents.total || result.installations.active > result.installations.total || result.channels.enabled > result.channels.total || result.channels.ready > result.channels.enabled || result.channels.needsAttention !== result.channels.enabled - result.channels.ready || Object.values(states).reduce((sum, count) => sum + count, 0) !== result.tasks.total) throw new Error("Inconsistent overview");
  return result;
}

export function createOverviewPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), message = status(), content = el("div");
  node.dataset.design = "v2";
  let disposed = false, epoch = 0, data: Overview | null = null;
  const current = () => !disposed && ctx.isCurrent();
  function navigate(label: string, target: string) {
    const captured = epoch;
    const control = button(label, () => { if (current() && captured === epoch && control.isConnected) ctx.navigate(target); });
    return control;
  }
  function render() {
    content.replaceChildren();
    if (!data) { content.append(note("尚未取得概览；状态未知，不以零代替。")); return; }
    const summary = el("section", "panel detail-body");
    summary.append(el("h2", "", "运行状态"), note(`已启用 Agent：${data.agents.enabled} / ${data.agents.total}`), note(`活跃会话：${data.installations.active} / ${data.installations.total}`), note(`连接：${data.channels.enabled} / ${data.channels.total} 已启用 · 就绪 ${data.channels.ready} · 过期 ${data.channels.stale} · 停止 ${data.channels.stopped} · 连接中 ${data.channels.connecting} · 降级 ${data.channels.degraded}`), note(`待关注连接：${data.channels.needsAttention}`), note(`编程任务：${data.tasks.total}`), note(`通知失败：${data.notificationFailures}`));
    if (featureOn("coding-pipeline")) for (const [state, count] of Object.entries(data.tasks.states)) summary.append(note(`${state}：${count}`));
    summary.append(navigate("查看会话", "#installations"), navigate("查看任务与投递", "#runs"));
    const next = el("section", "panel detail-body"), [label, target, description] = nextActions[data.nextAction];
    next.append(el("h2", "", "下一步"), note(description), navigate(label, target)); content.append(summary, next);
  }
  async function refresh() {
    if (!current()) return;
    const captured = ++epoch; message.textContent = "正在读取运行概览…";
    try {
      ctx.guard(); const value = await ctx.request("/overview");
      if (!current() || captured !== epoch) return;
      data = parse(value); message.textContent = ""; render();
    } catch { if (current() && captured === epoch) { message.textContent = "概览读取失败；保留上次已验证数据。请显式重新读取。"; render(); } }
  }
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "运行概览"));
  titleWrap.append(titleLine, note("连接健康、会话授权与任务投递状态。模型用量和阶段证据请查看遥测。"));
  const headActions = el("div", "buttons");
  headActions.append(button("重新读取概览", () => { if (current()) void refresh(); }));
  header.append(titleWrap, headActions);
  node.append(header, message, content);
  render();
  return { node, refresh, isDirty: () => false, isBusy: () => false, beforeLeave: async () => true, dispose() { disposed = true; epoch++; data = null; node.replaceChildren(); } };
}
