import { createRunPolicyEditor } from "./run-policy.ts";
import type { FeatureContext } from "../types.ts";
import { createConversationKnowledge } from "../knowledge/index.ts";
import { featureOn } from "../../core/features.ts";
import { button, check, el, field, note, select } from "../../ui/dom.ts";
import { foldSection, statusBadge } from "../../ui/index.ts";
import { createBindingForm, type BindingData } from "./binding.ts";
import { explain } from "./messages.ts";
import { parseShareSource, parseSharedMcp, SHARING_STATUS_LABELS, type Conversation, type Installation } from "./model.ts";
import { createShareSourceSection, shareSourceApplies } from "./share-source.ts";
import { createSharedSkillsSection } from "./shared-skills.ts";
import { createGroupProfileSection } from "./group-profile.ts";
import { dreamJournal, type DreamJournal } from "./view.ts";

export type SessionAction = "pause" | "resume" | "unbind" | "reply-mode" | "web-access" | "task-mode" | "text-guards";
const TEXT_GUARD_LABELS = [["incompleteTurn", "未完成回合续跑"], ["language", "语言守卫"], ["fragmentary", "残缺回答重写"], ["emptyDeliveryWording", "空交付措辞检测"], ["conversationCollapse", "对话塌缩"]] as const;
export type FoldName = "binding" | "run-policy" | "knowledge" | "sharing" | "journal" | "profile";

export const STATE_TEXT: Record<Installation["state"], string> = { active: "已绑定", paused: "已暂停", unbound_retained: "已解绑保留" };
export const stateKind = (state: Installation["state"]) => state === "active" ? "ok" as const : state === "paused" ? "warn" as const : "neutral" as const;

export interface SessionRow { key: string; connectionId: string; conversationId: string; provider: string; name: string; item?: Installation | undefined; conversation?: Conversation | undefined }

export interface DetailOptions {
  /** How many Skill grants point at this installation (0 when unknown). */
  skillGrantCount?: () => number;
  ctx: FeatureContext; row: SessionRow; data: () => BindingData; platformWebAccess: () => boolean | null; alive: () => boolean; writable: () => boolean; operator: boolean; canManage: boolean;
  agentName: (agentId: string) => string; channelLabel: (row: SessionRow) => string;
  /** The conflict bar (or nothing) the page keeps at the top of the pane. */
  conflict: HTMLElement | null;
  openFolds: ReadonlyMap<FoldName, boolean>; onFold: (name: FoldName, open: boolean) => void;
  act: (kind: SessionAction, value?: string) => void;
  bind: () => void;
  onBindingConflict: () => void;
  /** The binding or a sharing setting was saved; the page reloads and repaints. */
  onChanged: (message: string) => void | Promise<void>;
  onPartial: (text: string) => void;
}

const MODE_TEXT = { mention_only: "仅提及时回复", adaptive: "自适应回复" } as const;
const TASK_TEXT = { conversation: "普通对话", private_task: "私有任务（发起人身份）", answer_only: "仅问答（所有人只读直答）" } as const;

/** 当前生效的网页访问: the explicit per-session value, or the platform default when it follows the platform. */
export function webAccessEffective(item: Pick<Installation, "webAccess">, platform: boolean | null): string {
  return item.webAccess === "inherit" ? (platform === null ? "跟随平台设置" : `${platform ? "开启" : "关闭"}（来自平台设置）`) : `${item.webAccess === "on" ? "开启" : "关闭"}（来自本会话）`;
}

/** The detail pane of one session (spec 6.8): foldSections for 绑定, 群知识, 群共享 and 自省日志. */
export function buildSessionDetail(o: DetailOptions) {
  const { row, ctx } = o, item = row.item, row_ = row;
  const root = el("div", "vc-detail");
  let form: ReturnType<typeof createBindingForm> | null = null;
  let knowledge: ReturnType<typeof createConversationKnowledge> | null = null;
  let policyEditor: ReturnType<typeof createRunPolicyEditor> | null = null;
  let sharingSource: ReturnType<typeof createShareSourceSection> = null;
  let disposed = false;
  const alive = () => !disposed && o.alive();

  const head = el("div", "vc-detail-head"), titles = el("div", "vc-detail-titles");
  titles.append(el("h2", "", row.name), el("p", "vl-page-subtitle", o.channelLabel(row)));
  const badges = el("div", "vc-detail-badges");
  badges.append(item ? statusBadge(stateKind(item.state), STATE_TEXT[item.state]) : statusBadge("warn", "待绑定"));
  if (item && item.state !== "unbound_retained" && !row.conversation) badges.append(statusBadge("neutral", "未发现"));
  const actions = el("div", "vc-detail-actions");
  const mutate = (label: string, run: () => void, className = "button small", off = false) => { const b = button(label, run, className); b.disabled = off || !o.writable(); return b; };
  // Management follows tenant ownership; operator remains reserved for platform capabilities.
  if (o.canManage) {
    if (item && item.state === "active") actions.append(mutate("暂停", () => o.act("pause")));
    if (item && item.state === "paused") actions.append(mutate("恢复", () => o.act("resume")));
    if (item && item.state !== "unbound_retained") actions.append(mutate("解绑", () => o.act("unbind"), "button small danger"));
    if (!item) actions.append(mutate("绑定", o.bind, "button small primary"));
  }
  head.append(titles, badges, actions);
  root.append(head);
  // The slot lets a conflict surface without rebuilding the pane, so an unsaved draft survives it.
  const conflictSlot = el("div", "vc-conflict-slot");
  if (o.conflict) conflictSlot.append(o.conflict);
  root.append(conflictSlot);
  const setConflict = (bar: HTMLElement | null) => { conflictSlot.replaceChildren(...(bar ? [bar] : [])); };

  if (!item) {
    root.append(note(o.canManage ? "这个会话已被发现，但还没有绑定 Agent。绑定后，会话里的消息由所选 Agent 回复。" : "这个会话还没有绑定 Agent；由账号所有者绑定后，会话里的消息由所选 Agent 回复。"));
    return { el: root, setConflict, refresh: async () => {}, isDirty: () => false, isBusy: () => false, confirmLeave: async () => true, reveal(_name: FoldName) {}, dispose() { disposed = true; root.replaceChildren(); } };
  }
  if (item.state === "unbound_retained") root.append(note(o.canManage ? "该会话已解绑：历史与知识保留，但不再接收新消息。可在下方重新绑定 Agent。" : "该会话已解绑：历史与知识保留，但不再接收新消息。"));
  if (!o.canManage) return participantSummary();


  const folds = new Map<FoldName, ReturnType<typeof foldSection>>();
  const lazy = new Map<FoldName, () => void>(), mounted = new Set<FoldName>();
  function fold(name: FoldName, title: string, summary: () => string, open: boolean, mount?: () => void) {
    const f = foldSection({ title, summary, open: o.openFolds.get(name) ?? open });
    folds.set(name, f);
    if (mount) lazy.set(name, mount);
    f.el.querySelector(".vl-fold-head")?.addEventListener("click", () => { o.onFold(name, f.isOpen()); if (f.isOpen()) ensure(name); });
    root.append(f.el);
    return f;
  }
  function ensure(name: FoldName) { if (!mounted.has(name) && alive()) { mounted.add(name); lazy.get(name)?.(); } }

  /** What a read-only account sees: which Agent answers, the reply and web settings, and what is shared. Nothing here writes. */
  function participantSummary() {
    const box = el("div", "vc-behavior vc-summary"), row = (label: string, value: string) => { const r = el("div", "vc-behavior-row vc-summary-row"); r.append(el("strong", "field-label", label), el("span", "", value)); box.append(r); };
    const source = parseShareSource(item!.shareSource), mode = item!.groupShareMode ?? (parseSharedMcp(item!.sharedMcp).length ? "mcp" : "none");
    const tools = source?.mcp.reduce((sum, server) => sum + server.tools.length, 0) ?? 0;
    const status = item!.sharingStatus && item!.sharingStatus !== "none" ? "，" + (SHARING_STATUS_LABELS[item!.sharingStatus] ?? "") : "";
    row("绑定的 Agent", o.agentName(item!.agentId));
    row("回复方式", MODE_TEXT[item!.replyMode]);
    row("网页访问", webAccessEffective(item!, o.platformWebAccess()));
    row("共享来源", !shareSourceApplies(item!, row_.conversation) ? "不适用（单聊）" : source === null && mode === "none" ? "未共享" : source === null ? "选定 MCP 能力" : `${item!.shareSourceDisplayName ?? (source.accountId === null ? "仅主机范围" : source.accountId)} · ${source.plugins.length} 个插件 · ${tools} 个 MCP 工具${status}`);
    const skills = o.skillGrantCount?.() ?? 0;
    row("共享 Skill", skills > 0 ? `${skills} 项授权` : "无");
    root.append(box, note("当前账号只读，无法修改绑定与会话设置。你借给群的个人能力可在「共享给群」中查看和撤回。"), button("前往共享给群", () => { if (alive()) ctx.navigate("#shares"); }, "button small"));
    return { el: root, setConflict, refresh: async () => {}, isDirty: () => false, isBusy: () => false, confirmLeave: async () => true, reveal(_name: FoldName) {}, dispose() { disposed = true; root.replaceChildren(); } };
  }

  // --- 绑定 -----------------------------------------------------------------------------------------------------
  const agentSummary = () => `${o.agentName(item.agentId)} · ${item.agentRevisionPolicy === "pinned" ? "固定修订 " + item.pinnedAgentRevision : "跟随最新"}`;
  const binding = fold("binding", "绑定", agentSummary, true, () => {
    form = createBindingForm({ ctx, data: o.data, alive, writable: o.writable, item, onConflict: o.onBindingConflict, onPartial: o.onPartial, onSaved: () => o.onChanged("绑定已保存。") });
    formSlot.append(form.node);
  });
  const formSlot = el("div", "vc-form-slot");
  // replyMode and 网页访问 stay at the top; the Agent form (with its 高级 fold) follows.
  binding.body.append(behaviorBlock(), formSlot);
  function behaviorBlock(): HTMLElement {
    const box = el("div", "vc-behavior");
    if (item!.state === "unbound_retained") return box;
    const line = (label: string, control: HTMLSelectElement, save: string, run: () => void, hint = "") => {
      const r = el("div", "vc-behavior-row"); r.append(field(label, control, hint));
      const b = button(save, run, "button small"); b.disabled = !o.writable(); r.append(b); box.append(r);
    };
    const reply = select("installation-replyMode", Object.entries(MODE_TEXT), item!.replyMode);
    line("回复方式", reply, "保存回复方式", () => { if (reply.value !== item!.replyMode) o.act("reply-mode", reply.value); });
    const task = select("installation-taskMode", Object.entries(TASK_TEXT), item!.taskMode);
    line("任务模式", task, "保存任务模式", () => { if (task.value !== item!.taskMode) o.act("task-mode", task.value); }, "私有任务模式下，发给 Agent 的请求会成为发起人本人的私有任务，使用发起人自己绑定的工作账号。仅问答模式下，所有发送者都只得到基于已绑定知识库和只读工具的回答：不建任务、不建号、不写文件、不用插件；同一个 Agent 在其他会话里仍可正常执行任务。");
    if (o.canManage) box.append(textGuardsBlock());
    return box;
  }
  function textGuardsBlock(): HTMLElement {
    const box = el("div", "vc-behavior-row"), state: Record<string, boolean> = {};
    box.append(el("strong", "field-label", "文本守卫（按群开启）"));
    for (const [key, label] of TEXT_GUARD_LABELS) { state[key] = item!.textGuards?.[key] === true; box.append(check("installation-textGuard-" + key, label, state[key], v => { state[key] = v; })); }
    const save = button("保存文本守卫", () => o.act("text-guards", JSON.stringify(Object.fromEntries(TEXT_GUARD_LABELS.map(([key]) => [key, state[key] === true])))), "button small"); save.disabled = !o.writable();
    box.append(note("默认全部关闭。开启后由 Runtime 按措辞检测并干预该群的回复。"), save);
    return box;
  }

  // Installation behavior is independent of the reusable Agent definition.
  const policySlot = el("div");
  const policyFold = item.state === "unbound_retained" ? null : fold("run-policy", "接入配置", () => "附加指令 · 网页访问 · 技能范围", true, () => {
    policyEditor = createRunPolicyEditor({ ctx, item, alive, writable: o.writable, onConflict: o.onBindingConflict, onSaved: () => o.onChanged("接入配置已保存，下次任务起生效。") });
    policySlot.append(policyEditor.node);
  });
  if (policyFold) {
    const web = select("installation-webAccess", [["inherit", "跟随平台设置"], ["on", "开启"], ["off", "关闭"]], item.webAccess);
    const row = el("div", "vc-behavior-row");
    row.append(field("网页访问", web, `当前生效：${webAccessEffective(item, o.platformWebAccess())}。关闭只禁用公共网页搜索和抓取，不影响已授权业务工具，也不等于系统级断网。`));
    row.append(mutate("保存网页访问", () => { if (web.value !== item.webAccess) o.act("web-access", web.value); }));
    policyFold.body.append(row, policySlot);
  }

  // --- 群知识 ---------------------------------------------------------------------------------------------------
  // R13: group knowledge (candidates, digests, stewards) is the `group-memory` feature; without it the fold is not offered at all.
  const groupMemory = featureOn("group-memory");
  const knowledgeFold = groupMemory ? fold("knowledge", "群知识", () => "动态经验 · 静态知识", false, () => {
    knowledge = createConversationKnowledge(ctx, { installationId: item.installationId, conversationId: row.name, state: item.state });
    knowledgeFold!.body.append(knowledge.node);
    void knowledge.refresh();
  }) : null;

  // group-memory-basic only: just the read-only 群档案; the full 群知识 fold above replaces it with `group-memory`.
  if (!groupMemory && featureOn("group-memory-basic")) {
    const profileFold = fold("profile", "群档案", () => "常驻规则", false, () => {
      profileFold.body.append(createGroupProfileSection({ ctx, installationId: item.installationId, writable: o.writable, alive }));
    });
  }

  // --- 群共享 ---------------------------------------------------------------------------------------------------
  const sharedMode = item.groupShareMode ?? (parseSharedMcp(item.sharedMcp).length ? "mcp" : "none");
  if (shareSourceApplies(item, row.conversation)) {
    const sharing = fold("sharing", "群共享", () => ({ none: "未共享", mcp: "选定 MCP 能力", mcp_shared_only: "仅共享 MCP 能力", account: "账号能力" })[sharedMode] ?? "未共享", sharedMode !== "none", () => {
      const options = { item, conversation: row.conversation, request: (path: string, init?: { method: string; body?: unknown }) => ctx.request(path, init as never), writable: o.writable, isCurrent: alive };
      sharingSource = createShareSourceSection({ ...options, onSaved: async () => { await o.onChanged("共享来源已保存。"); } });
      if (sharingSource) sharing.body.append(sharingSource.node);
      const skills = createSharedSkillsSection({ ...options, operator: o.operator });
      if (skills) sharing.body.append(skills);
    });
  }

  // --- 自省日志 -------------------------------------------------------------------------------------------------
  const journalFold = !groupMemory ? null : fold("journal", "自省日志", () => "", false, () => {
    journalFold!.body.append(note("正在读取…"));
    void (async () => {
      try {
        const data = await ctx.request("/installations/" + encodeURIComponent(item.installationId) + "/dream-journal") as DreamJournal;
        if (alive()) journalFold!.body.replaceChildren(dreamJournal(data));
      } catch (error) { if (alive()) journalFold!.body.replaceChildren(note("自省日志读取失败：" + explain(error))); }
    })();
  });

  for (const [name, f] of folds) if (f.isOpen()) ensure(name);

  return {
    el: root, setConflict,
    refresh: async () => { await sharingSource?.refresh(); },
    isDirty: () => !!form?.form.isDirty() || !!knowledge?.isDirty() || !!policyEditor?.isDirty() || !!sharingSource?.isDirty(),
    isBusy: () => !!form?.form.isBusy() || !!knowledge?.isBusy() || !!policyEditor?.isBusy() || !!sharingSource?.isBusy(),
    async confirmLeave(): Promise<boolean> {
      if (form && !(await form.form.beforeLeave())) return false;
      if (knowledge && !(await knowledge.beforeLeave())) return false;
      if (policyEditor && !(await policyEditor.beforeLeave())) return false;
      if (sharingSource?.isBusy()) return false;
      if (sharingSource?.isDirty()) {
        const decision = await ctx.dialogs.ask("有未保存的更改", "请选择继续编辑或放弃更改后离开。", [["stay", "继续编辑"], ["discard", "放弃并离开"]] as const, "stay");
        return alive() && decision === "discard";
      }
      return true;
    },
    /** Expand a fold from outside (the 编辑 row action). */
    reveal(name: FoldName) { const f = folds.get(name); if (f) { f.toggle(true); o.onFold(name, true); ensure(name); } },
    dispose() { disposed = true; policyEditor?.dispose(); form?.dispose(); knowledge?.dispose(); form = null; knowledge = null; root.replaceChildren(); },
  };
}
