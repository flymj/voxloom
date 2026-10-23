import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";
import { platformScope } from "../health/scope.ts";

const REASONS: Record<string, string> = {
  registry_unreadable: "无法读取该帐号的数据", registry_unsafe: "该帐号的数据位置不安全，已跳过", registry_read_failed: "读取该帐号的数据时出错",
};
const STATE: Record<string, string> = { active: "运行中", paused: "已暂停" };
const REPLY: Record<string, string> = { mention_only: "仅提及", adaptive: "自适应" };
const TASK: Record<string, string> = { conversation: "群内会话", private_task: "私人任务", answer_only: "仅问答" };
const POLICY: Record<string, string> = { follow_latest: "跟随最新", pinned: "固定版本" };
type Pending = { accountId: string; accountDisplayName: string; channelKey: string; conversationId: string; displayName: string; firstSeenAt: number; lastSeenAt: number };
type Active = { accountId: string; accountDisplayName: string; channelKey: string; installationId: string; displayName: string; agent: { name: string; enabled: boolean }; state: string; replyMode: string; taskMode: string; revisionPolicy: string };
type Rooms = { pending: Pending[]; active: Active[]; unknown: Array<{ accountId: string; reason: string }>; truncated: boolean };
const when = (ms: number) => new Date(ms).toLocaleString();

function parse(value: unknown): Rooms {
  const record = value as Partial<Rooms> | null;
  if (!record || !Array.isArray(record.pending) || !Array.isArray(record.active) || !Array.isArray(record.unknown)) throw new Error("Invalid response");
  return { pending: record.pending, active: record.active, unknown: record.unknown, truncated: record.truncated === true };
}

/** 群接入, read-only: the operator's inbox of pending rooms, then the rooms already assigned. Assignment stays on the owning account until platform-run channels land. */
export function createRoomsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), body = el("div"), message = status();
  node.dataset.design = "v2";
  let disposed = false, loading = false, epoch = 0;
  const operator = ctx.session.operator;
  const alive = () => !disposed && ctx.isCurrent() && ctx.session.operator === operator;
  const titleWrap = el("div"); titleWrap.append(el("h1", "", "群接入"), note("群里提到机器人但还没有分配 Agent 的会话排在最前；下面是已经接入的群。"));
  header.append(titleWrap);
  if (!operator) { node.append(header, note("仅平台操作者可查看群接入。")); return { node, isDirty: () => false, isBusy: () => false, refresh: async () => {}, beforeLeave: async () => true, dispose() { disposed = true; node.replaceChildren(); } }; }
  const actions = el("div", "buttons"); actions.append(button("重新读取", () => { void refresh(); })); header.append(actions);
  node.append(header, message, body);
  const open = (accountId: string) => button("查看该帐号", () => { if (!alive()) return; platformScope.accountId = accountId; ctx.navigate("#health/runs"); }, "text-btn");
  function render(data: Rooms) {
    body.replaceChildren();
    body.append(note("目前在所属帐号内分配 Agent；平台统一接入上线前，这里只读。可以从每一行查看该帐号的运行与健康。"));
    if (data.pending.length) {
      const panel = el("section", "panel"), title = el("div", "panel-title");
      title.append(el("h2", "", "待分配"), el("span", "", data.pending.length + " 个群")); panel.append(title);
      const table = el("table", "agents-table fluid"), head = el("tr"); for (const label of ["帐号", "群", "渠道", "首次出现", "最近出现", ""]) head.append(el("th", "", label)); table.append(head);
      for (const room of data.pending) { const row = el("tr"), cell = el("td"); cell.append(open(room.accountId)); row.append(el("td", "", room.accountDisplayName), el("td", "", room.displayName), el("td", "", room.channelKey), el("td", "", when(room.firstSeenAt)), el("td", "", when(room.lastSeenAt)), cell); table.append(row); }
      panel.append(tableScroll(table)); body.append(panel);
    }
    if (data.active.length) {
      const panel = el("section", "panel"), title = el("div", "panel-title");
      title.append(el("h2", "", "已接入"), el("span", "", data.active.length + " 个群")); panel.append(title);
      const table = el("table", "agents-table fluid"), head = el("tr"); for (const label of ["帐号", "群", "Agent", "状态", "回复", "任务", "版本", ""]) head.append(el("th", "", label)); table.append(head);
      for (const room of data.active) {
        const row = el("tr"), cell = el("td"), agent = el("td", "", room.agent.name); if (!room.agent.enabled) agent.append(el("span", "tag", "已停用"));
        cell.append(open(room.accountId));
        row.append(el("td", "", room.accountDisplayName), el("td", "", room.displayName), agent, el("td", "", STATE[room.state] ?? room.state), el("td", "", REPLY[room.replyMode] ?? room.replyMode), el("td", "", TASK[room.taskMode] ?? room.taskMode), el("td", "", POLICY[room.revisionPolicy] ?? room.revisionPolicy), cell); table.append(row);
      }
      panel.append(tableScroll(table)); body.append(panel);
    }
    if (data.truncated) body.append(note("每个列表最多显示 500 项，其余请在对应帐号内查看。"));
    if (data.unknown.length) {
      const panel = el("section", "panel"), title = el("div", "panel-title");
      title.append(el("h2", "", "未知"), el("span", "", "这些帐号的群无法确认，不代表没有。")); panel.append(title);
      for (const item of data.unknown) panel.append(note(item.accountId + "：" + (REASONS[item.reason] ?? "无法读取")));
      body.append(panel);
    } else if (!data.pending.length && !data.active.length) body.append(note("当前没有待分配或已接入的群"));
  }
  async function refresh() {
    if (!alive() || loading) return;
    const ticket = ++epoch; loading = true; message.textContent = "";
    try {
      const value = await ctx.request("/platform/rooms");
      if (!alive() || ticket !== epoch) return;
      render(parse(value));
    } catch { if (alive() && ticket === epoch) { body.replaceChildren(); message.textContent = "群接入读取失败，请重新读取。"; } }
    finally { if (ticket === epoch) loading = false; }
  }
  return { node, isDirty: () => false, isBusy: () => loading, refresh, beforeLeave: async () => !(loading && alive()), dispose() { disposed = true; epoch++; node.replaceChildren(); } };
}
