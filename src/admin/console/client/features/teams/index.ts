import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, select, status, tableScroll } from "../../ui/dom.ts";
import { ApiError } from "../../core/errors.ts";
import { newCommandId } from "../../core/command-id.ts";
import { loadAgents, type AgentRecord } from "../agents/model.ts";
import { parseCatalog } from "../extensions/model.ts";
import { createSkillPicker, type SkillPicker } from "../extensions/skill-picker.ts";
import type { SkillSelectionDraft } from "../extensions/picker-model.ts";
import {
  apiErrorOf, applySkillsToAgent, defaultTrialInput, deleteTeam, emptyMember, emptyTeamDraft, grantGaps, loadPreview, loadSkillNames, loadTeams, readTrials, refKey, rememberTrial, runtimeWarning,
  saveTeam, teamDraft, teamLimits, validateTeamDraft, type GrantGroup, type TeamDraft, type TeamPreview, type TeamRecord, type TeamRef,
} from "./model.ts";
import { area, collapsible, link, renderTeamList, section } from "./view.ts";

const tasksPath = "/api/auth/v1/personal-tasks", authAgentsPath = "/api/auth/v1/agents";
interface ForeignAgent extends TeamRef { name: string; ownerName: string }
const errorText = (error: unknown): string => { const known = apiErrorOf(error); return known ? (known.message || known.code) : "操作未完成，请检查网络后重试。"; };

export function createTeamsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), body = el("div"), message = status();
  node.dataset.design = "v2";
  // Teams live in the signed-in account's own registry; an operator session has no tenant, so nothing is requested.
  const ownerId = ctx.session.operator ? "" : ctx.session.user?.userId ?? "";
  let disposed = false, loaded = false, busy = false, epoch = 0;
  let agents: AgentRecord[] = [], teams: TeamRecord[] = [], foreign: ForeignAgent[] = [];
  let trials = readTrials(ownerId);
  let editing: { original: TeamRecord | null; draft: TeamDraft; baseline: string } | null = null;
  let picker: SkillPicker | null = null;
  const skillState = new Map<string, string[] | "error">();
  const live = () => !disposed && ctx.isCurrent();
  const dirty = () => !!editing && JSON.stringify(editing.draft) !== editing.baseline;
  const ownLocal = () => agents.filter(agent => agent.kind === "local");
  const nameOf = (ref: TeamRef): string => ref.ownerAccountId === ownerId ? agents.find(agent => agent.agentId === ref.agentId)?.displayName ?? ref.agentId
    : foreign.find(item => refKey(item) === refKey(ref))?.name ?? ref.agentId;
  const ownerLabel = (ref: TeamRef): string => ref.ownerAccountId === ownerId ? "" : foreign.find(item => refKey(item) === refKey(ref))?.ownerName ?? ref.ownerAccountId;

  function dispose() { disposed = true; epoch++; picker?.dispose(); picker = null; node.replaceChildren(); }
  async function load() {
    if (!live() || !ownerId) return;
    const ticket = ++epoch; busy = true;
    try {
      const [nextAgents, nextTeams] = await Promise.all([loadAgents(ctx.request), loadTeams(ctx.request)]);
      if (!live() || ticket !== epoch) return;
      agents = nextAgents; teams = nextTeams; trials = readTrials(ownerId); loaded = true; message.textContent = "";
      // Granted foreign Agents are a convenience: the picker still works without them.
      try {
        const rows = await ctx.request(authAgentsPath);
        if (!live() || ticket !== epoch) return;
        foreign = (Array.isArray(rows) ? rows : []).flatMap((row: unknown) => {
          const item = row as Partial<Record<string, unknown>> | null;
          if (!item || typeof item.agentId !== "string" || typeof item.ownerAccountId !== "string" || item.ownerAccountId === ownerId || item.kind === "qca") return [];
          return [{ ownerAccountId: item.ownerAccountId, agentId: item.agentId, name: typeof item.name === "string" ? item.name : item.agentId, ownerName: typeof item.ownerDisplayName === "string" ? item.ownerDisplayName : item.ownerAccountId }];
        });
      } catch { foreign = []; }
    } catch (error) { if (live() && ticket === epoch) message.textContent = "团队读取失败：" + errorText(error); throw error instanceof Error ? error : new Error("读取失败"); }
    finally { if (ticket === epoch) busy = false; }
    if (live() && ticket === epoch) render();
  }

  // ---------------------------------------------------------------- list
  function render() { if (!editing) renderList(); else renderEditor(); }
  function renderList() {
    renderTeamList(body, teams, trials, { edit: openEditor, trial: team => { void runTrial(team, defaultTrialInput); }, remove: team => { void removeTeam(team); }, coordinatorName: team => nameOf(team.coordinator), go: hash => ctx.navigate(hash) }, busy);
  }
  async function removeTeam(team: TeamRecord) {
    if (busy) return;
    const answer = await ctx.dialogs.ask("删除团队", `删除团队 ${team.name}？成员 Agent 本身不受影响，协调者将恢复为不受限制地调用。`, [["cancel", "取消"], ["yes", "确认删除"]] as const, "cancel");
    if (answer !== "yes" || !live()) return;
    busy = true;
    try { await deleteTeam(ctx.request, team); busy = false; await load(); } catch (error) { busy = false; if (live()) message.textContent = "删除未完成：" + errorText(error); }
  }
  async function runTrial(team: TeamRecord, input: string): Promise<string | null> {
    if (busy) return null;
    busy = true; message.textContent = "正在创建试运行任务…";
    try {
      // Revisions move whenever the coordinator is edited; a stale one is refused as a conflict.
      const fresh = await loadAgents(ctx.request);
      const coordinator = fresh.find(agent => agent.agentId === team.coordinator.agentId);
      if (!coordinator || !coordinator.enabled) throw new ApiError(0, "team_coordinator_invalid", "协调者不存在或已停用，无法试运行。");
      const value = await ctx.request(tasksPath, { method: "POST", body: { agent: { ownerAccountId: team.coordinator.ownerAccountId, agentId: coordinator.agentId, revision: coordinator.revision }, input, idempotencyKey: newCommandId() } });
      const id = (value as { request?: { requestId?: unknown } } | null)?.request?.requestId;
      if (typeof id !== "string" || !id) throw new ApiError(502, "invalid_response", "任务创建结果格式异常，请到“我的任务”核对。");
      if (!live()) return id;
      rememberTrial(ownerId, team.teamId, { taskId: id, at: Date.now() }); trials = readTrials(ownerId);
      message.textContent = ""; busy = false; ctx.navigate("#tasks/" + id); return id;
    } catch (error) {
      busy = false;
      if (live()) {
        const known = apiErrorOf(error), denied = !!known && (known.status === 401 || known.status === 403 || known.code === "operator_required");
        message.textContent = denied ? "当前帐号不能创建个人任务，请以参与者帐号登录后再试运行。" : "试运行未能创建：" + errorText(error);
      }
      return null;
    }
  }

  // ---------------------------------------------------------------- editor
  function openEditor(team: TeamRecord | null) {
    const draft = team ? teamDraft(team) : emptyTeamDraft();
    editing = { original: team, draft, baseline: JSON.stringify(draft) };
    preview = null; previewMessage = ""; gapLines = null; trialResult = "";
    renderEditor();
    if (team) { void refreshPreview(); void loadMemberSkills(); }
  }
  let preview: TeamPreview | null = null, previewMessage = "", gapLines: string[] | null = null, trialResult = "";
  let drawer: HTMLElement | null = null;
  function closeDrawer() { picker?.dispose(); picker = null; drawer?.remove(); drawer = null; }

  async function loadMemberSkills() {
    if (!editing) return;
    const ids = editing.draft.members.filter(member => member.ref.ownerAccountId === ownerId && ownLocal().some(agent => agent.agentId === member.ref.agentId)).map(member => member.ref.agentId);
    await Promise.all(ids.map(async id => {
      try { const names = await loadSkillNames(ctx.request, id); if (live()) skillState.set(id, names); } catch { if (live()) skillState.set(id, "error"); }
    }));
    if (live() && editing) renderMembers(true);
  }
  async function refreshPreview() {
    const saved = editing?.original; if (!saved) return;
    previewMessage = "正在读取预览…"; renderPreview();
    try { preview = await loadPreview(ctx.request, saved.teamId); previewMessage = ""; }
    catch (error) { preview = null; previewMessage = "预览读取失败：" + errorText(error); }
    if (live() && editing) renderPreview();
  }

  let membersHost = el("div"), previewHost = el("div"), warningNote = note("", "hint warning"), gapHost = el("div"), trialHost = el("div"), saveMessage = status();
  let reloadButton: HTMLButtonElement | null = null;

  function renderEditor() {
    if (!editing) return;
    closeDrawer();
    const state = editing, draft = state.draft;
    membersHost = el("div"); previewHost = el("div"); gapHost = el("div"); trialHost = el("div"); saveMessage = status(); warningNote = note("", "hint warning");
    const bar = el("div", "buttons");
    reloadButton = button("重新读取最新版本", () => { void reloadCurrent(); }); reloadButton.hidden = true;
    bar.append(saveMessage, reloadButton, button("返回列表", () => { void leaveEditor(); }), button("保存团队", () => { void save(); }, "button primary"));
    const head = el("div", "title-line"); head.append(el("h2", "", state.original ? "编辑团队 · " + state.original.name : "新建团队"), el("span", "total-pill", state.original ? "v" + state.original.revision : "新建"));
    const top = el("div", "page-head"); top.append(head, bar);

    const basic = section("基本信息");
    const name = input("team-name", draft.name); name.maxLength = 120; name.addEventListener("input", () => { draft.name = name.value; });
    const description = area("team-description", draft.description, 2); description.maxLength = 2000; description.addEventListener("input", () => { draft.description = description.value; });
    basic.append(field("团队名称", name), field("说明", description), check("team-enabled", "启用团队", draft.enabled, value => { draft.enabled = value; }));

    const coordinatorPanel = section("协调者", "只能选择本帐号已启用的本地 Agent。");
    const candidates = ownLocal().filter(agent => agent.enabled);
    const coordinator = select("team-coordinator", [["", "请选择协调者"], ...candidates.map(agent => [agent.agentId, agent.displayName + "（单任务上限 " + (agent.limits.maxTaskRuntimeSeconds ?? "默认") + " 秒）"] as const)], draft.coordinator?.agentId ?? "");
    coordinator.addEventListener("change", () => {
      draft.coordinator = coordinator.value ? { ownerAccountId: ownerId, agentId: coordinator.value } : null;
      if (draft.coordinator) { const key = refKey(draft.coordinator); draft.members = draft.members.filter(member => refKey(member.ref) !== key); }
      renderMembers(); updateWarning();
    });
    coordinatorPanel.append(field("协调者 Agent", coordinator), warningNote);

    const membersPanel = section("角色成员", "最多 12 个；每个角色一行。");
    membersPanel.append(membersHost);

    const policyPanel = section("策略");
    const children = select("team-max-children", [["", "默认"], ...[1, 2, 3].map(n => [String(n), String(n)] as const)], draft.policy.maxChildrenPerTask === null ? "" : String(draft.policy.maxChildrenPerTask));
    children.addEventListener("change", () => { draft.policy.maxChildrenPerTask = children.value ? Number(children.value) : null; });
    const depth = select("team-max-depth", [["", "默认"], ...[1, 2].map(n => [String(n), String(n)] as const)], draft.policy.maxDepth === null ? "" : String(draft.policy.maxDepth));
    depth.addEventListener("change", () => { draft.policy.maxDepth = depth.value ? Number(depth.value) : null; });
    policyPanel.append(check("team-restrict", "限定调用：协调者只能调用团队成员", draft.policy.restrictCalls, value => { draft.policy.restrictCalls = value; }),
      check("team-member-to-member", "允许成员互相调用（默认关闭，避免绕过协调者）", draft.policy.allowMemberToMember, value => { draft.policy.allowMemberToMember = value; }),
      field("每任务子调用数（1–3）", children, "只能收紧全局默认，不能放宽。"), field("调用深度（1–2）", depth));

    const addendumPanel = section("附加说明", "附加给协调者的工作流说明，最多 8000 个字符。");
    const addendum = area("team-addendum", draft.instructionsAddendum, 4); addendum.maxLength = 8000; addendum.addEventListener("input", () => { draft.instructionsAddendum = addendum.value; });
    addendumPanel.append(addendum);

    const grantPanel = section("授权检查", "只读：可用协调者的用户组是否也能用到每个成员。");
    grantPanel.append(button("检查授权", () => { void checkGrants(); }), gapHost);
    const previewPanel = section("注入预览", "宿主实际注入给协调者与成员的说明（基于已保存版本）。");
    previewPanel.append(button("刷新预览", () => { void refreshPreview(); }), previewHost);
    const trialPanel = section("试运行", "用协调者创建一个个人任务，跳转到任务详情的“协作”标签。");
    trialPanel.append(trialHost);

    body.replaceChildren(top, basic, coordinatorPanel, membersPanel, policyPanel, addendumPanel, grantPanel, previewPanel, trialPanel);
    renderMembers(); updateWarning(); renderGaps(); renderPreview(); renderTrial();
  }
  function updateWarning() {
    if (!editing) return;
    const draft = editing.draft;
    warningNote.textContent = runtimeWarning(agents.find(agent => agent.agentId === draft.coordinator?.agentId && draft.coordinator.ownerAccountId === ownerId), draft.members, agents, ownerId);
    warningNote.hidden = !warningNote.textContent;
  }
  async function leaveEditor(): Promise<boolean> {
    if (!editing) return true;
    if (dirty()) {
      const answer = await ctx.dialogs.ask("放弃未保存的修改？", "团队草稿尚未保存，离开后将丢失。", [["stay", "继续编辑"], ["leave", "放弃修改"]] as const, "stay");
      if (answer !== "leave" || !live()) return false;
    }
    closeDrawer(); editing = null; render(); return true;
  }
  async function reloadCurrent() {
    const current = editing?.original; if (!current) return;
    try { await load(); const fresh = teams.find(team => team.teamId === current.teamId); if (!fresh || !editing) { editing = null; render(); return; } editing = { original: fresh, draft: teamDraft(fresh), baseline: JSON.stringify(teamDraft(fresh)) }; renderEditor(); void refreshPreview(); }
    catch { /* load() already reported */ }
  }
  async function save() {
    if (!editing || busy) return;
    const state = editing, problem = validateTeamDraft(state.draft, agents, ownerId);
    saveMessage.textContent = problem ?? ""; if (reloadButton) reloadButton.hidden = true;
    if (problem) return;
    busy = true; saveMessage.textContent = "正在保存…";
    try {
      const saved = await saveTeam(ctx.request, state.original, state.draft, agents, ownerId);
      if (!live() || editing !== state) return;
      busy = false;
      editing = { original: saved, draft: teamDraft(saved), baseline: JSON.stringify(teamDraft(saved)) };
      teams = [...teams.filter(team => team.teamId !== saved.teamId), saved];
      renderEditor(); saveMessage.textContent = "已保存。"; void refreshPreview(); void loadMemberSkills();
    } catch (error) {
      busy = false;
      if (!live() || editing !== state) return;
      saveMessage.textContent = errorText(error);
      if (apiErrorOf(error)?.code === "revision_conflict" && reloadButton) reloadButton.hidden = false;
    }
  }

  // ---------------------------------------------------------------- members
  function skillSummary(ref: TeamRef): string {
    const agent = ref.ownerAccountId === ownerId ? agents.find(item => item.agentId === ref.agentId) : undefined;
    if (!agent || agent.kind !== "local") return "—";
    const names = skillState.get(agent.agentId);
    if (names === undefined) return "读取中…";
    if (names === "error") return "读取失败";
    return names.length ? names.length + " 项：" + names.slice(0, 3).join("、") + (names.length > 3 ? "…" : "") : "未选择";
  }
  /** `keepDrawer` refreshes the table (e.g. the skill column) without tearing down a drawer that is showing results. */
  function renderMembers(keepDrawer = false) {
    if (!editing) return;
    const draft = editing.draft, kept = keepDrawer ? drawer : null;
    if (kept) kept.remove(); else closeDrawer();
    const table = el("table", "agents-table fluid team-members"), head = el("tr");
    for (const label of ["Agent", "角色名", "职责", "何时调用", "期望产出", "建议等待(秒)", "技能", "操作"]) head.append(el("th", "", label));
    table.append(head);
    draft.members.forEach((member, index) => {
      const row = el("tr"), p = `team-member-${index}-`, label = nameOf(member.ref), agentCell = el("td");
      agentCell.append(el("strong", "", label), el("span", "agent-sub", ownerLabel(member.ref) ? "来自 " + ownerLabel(member.ref) : member.ref.agentId));
      const cell = (control: HTMLElement) => { const td = el("td"); td.append(control); return td; };
      const role = input(p + "role", member.role); role.maxLength = 60; role.setAttribute("aria-label", "角色名 " + label); role.addEventListener("input", () => { member.role = role.value; });
      const text = (key: "brief" | "whenToCall" | "expectedOutputs", id: string, name: string) => {
        const control = area(p + id, member[key], 3); control.maxLength = 1000; control.setAttribute("aria-label", name + " " + label); control.addEventListener("input", () => { member[key] = control.value; }); return cell(control);
      };
      const wait = input(p + "wait", member.suggestedWaitSeconds === null ? "" : String(member.suggestedWaitSeconds), "number"); wait.min = "1"; wait.max = "600"; wait.step = "1"; wait.setAttribute("aria-label", "建议等待 " + label);
      wait.addEventListener("input", () => { member.suggestedWaitSeconds = wait.value === "" ? null : Number(wait.value); });
      const own = member.ref.ownerAccountId === ownerId && ownLocal().some(agent => agent.agentId === member.ref.agentId);
      const ops = el("td"), up = button("上移 " + label, () => { if (index > 0) { swap(index, index - 1); } }), down = button("下移 " + label, () => { if (index < draft.members.length - 1) swap(index, index + 1); });
      up.disabled = index === 0; down.disabled = index === draft.members.length - 1;
      const pick = button("选技能 " + label, () => { openSkillDrawer(member.ref.agentId); }); pick.disabled = !own;
      ops.append(up, down, pick, button("移除 " + label, () => { draft.members.splice(index, 1); renderMembers(); updateWarning(); }));
      row.append(agentCell, cell(role), text("brief", "brief", "职责"), text("whenToCall", "when", "何时调用"), text("expectedOutputs", "outputs", "期望产出"), cell(wait), el("td", "", skillSummary(member.ref)), ops);
      table.append(row);
    });
    const tail = el("div", "buttons");
    // Exclude the coordinator and anything already on the team; foreign Agents are those granted to this account.
    const taken = new Set(draft.members.map(member => refKey(member.ref)));
    if (draft.coordinator) taken.add(refKey(draft.coordinator));
    const options: Array<{ ref: TeamRef; label: string }> = [
      ...agents.filter(agent => agent.kind !== "qca" && !taken.has(refKey({ ownerAccountId: ownerId, agentId: agent.agentId }))).map(agent => ({ ref: { ownerAccountId: ownerId, agentId: agent.agentId }, label: agent.displayName + (agent.kind === "a2a" ? "（外部 A2A）" : "") })),
      ...foreign.filter(item => !taken.has(refKey(item))).map(item => ({ ref: { ownerAccountId: item.ownerAccountId, agentId: item.agentId }, label: item.name + "（来自 " + item.ownerName + "）" })),
    ];
    const add = select("team-add-agent", [["", "选择要添加的 Agent"], ...options.map((option, index) => [String(index), option.label] as const)], "");
    const addButton = button("添加成员", () => {
      const chosen = options[Number(add.value)];
      if (add.value === "" || !chosen) return;
      if (draft.members.length >= teamLimits.maxMembers) { saveMessage.textContent = "最多 12 个角色成员。"; return; }
      draft.members.push(emptyMember(chosen.ref)); renderMembers(); updateWarning();
      if (chosen.ref.ownerAccountId === ownerId && !skillState.has(chosen.ref.agentId)) void loadMemberSkills();
    });
    tail.append(add, addButton, button("批量分配技能", () => { openBatchDrawer(); }));
    membersHost.replaceChildren(tableScroll(table), tail);
    if (!draft.members.length) membersHost.append(note("尚无成员。先在上方选择 Agent，再填写角色名和职责。"));
    if (kept) membersHost.append(kept);
  }
  function swap(a: number, b: number) {
    const members = editing!.draft.members, first = members[a]!, second = members[b]!; members[a] = second; members[b] = first; renderMembers();
  }

  // ---------------------------------------------------------------- skills drawers
  async function afterApply() {
    agents = await loadAgents(ctx.request);
    skillState.clear(); await loadMemberSkills();
  }
  const confirmReplace = async (names: string[]) => await ctx.dialogs.ask("覆盖同名 Skill 安装包", "将替换以下安装包并保存本次选择：" + names.join("、") + "。已有固定快照不会被删除；正在运行的对话不升级。", [["cancel", "取消"], ["yes", "确认覆盖并应用"]] as const, "cancel") === "yes";
  function mountDrawer(title: string): HTMLElement {
    closeDrawer();
    drawer = section(title); drawer.className = "panel team-drawer"; membersHost.append(drawer); return drawer;
  }
  function openSkillDrawer(agentId: string) {
    const agent = agents.find(item => item.agentId === agentId); if (!agent) return;
    const host = mountDrawer("选技能 · " + agent.displayName), out = status(), apply = button("应用到 " + agent.displayName, () => { void run(); }, "button primary");
    apply.disabled = true;
    const owner = createSkillPicker({ request: ctx.request, guard: ctx.guard, isCurrent: live }, { agentId, selected: agent.skills, onChange: (_draft, state) => { apply.disabled = !state.dirty || !state.valid; } });
    picker = owner;
    host.append(note("只对这个 Agent 生效；勾选不会安装，应用后才对未来运行生效。"), owner.node, apply, button("关闭", closeDrawer), out);
    async function run() {
      if (picker !== owner) return;
      apply.disabled = true; out.textContent = "正在应用…";
      try {
        await applySkillsToAgent(ctx.request, agent!, owner.draft, confirmReplace);
        if (!live()) return;
        await afterApply(); if (!live()) return;
        out.textContent = "已应用。"; closeDrawer(); renderMembers();
      } catch (error) { if (live()) { out.textContent = "应用未完成：" + errorText(error); apply.disabled = false; } }
    }
    ctx.request("/agents/" + encodeURIComponent(agentId) + "/skills").then(payload => { if (picker === owner) owner.updateInstalled(parseCatalog(payload).skills); }).catch(() => { /* Applying re-reads installed packages. */ });
    void owner.load().catch(() => { /* The picker shows its own read failure. */ });
  }
  function openBatchDrawer() {
    if (!editing) return;
    const targets = editing.draft.members.map(member => agents.find(agent => agent.kind === "local" && member.ref.ownerAccountId === ownerId && agent.agentId === member.ref.agentId)).filter((agent): agent is AgentRecord => !!agent);
    if (!targets.length) { saveMessage.textContent = "团队里还没有本帐号的本地 Agent 成员，无法批量分配技能。"; return; }
    const host = mountDrawer("批量分配技能"), results = el("ul", "hint"), chosen = new Set(targets.map(agent => agent.agentId));
    let draft: SkillSelectionDraft = { retained: [], sources: [] };
    const apply = button("分配给所选成员", () => { void run(); }, "button primary"); apply.disabled = true;
    const owner = createSkillPicker({ request: ctx.request, guard: ctx.guard, isCurrent: live }, { agentId: targets[0]!.agentId, selected: [], onChange: (next, state) => { draft = next; apply.disabled = !draft.sources.length || !state.valid; } });
    picker = owner;
    const who = el("div", "field-group");
    for (const agent of targets) who.append(check("team-batch-" + agent.agentId, agent.displayName, true, value => { if (value) chosen.add(agent.agentId); else chosen.delete(agent.agentId); }));
    host.append(note("以第一个本帐号成员作为目录浏览身份；所选技能会追加到各成员已有技能上（同名则替换）。"), owner.node, el("h3", "", "分配给"), who, apply, button("关闭", closeDrawer), results);
    async function run() {
      if (picker !== owner || !draft.sources.length) return;
      const sources = draft.sources.map(source => ({ ...source })), names = new Set(sources.map(source => source.name));
      apply.disabled = true; results.replaceChildren();
      // Sequential on purpose: one failure must not hide which members already changed, and installs share one skill store.
      for (const agent of targets.filter(item => chosen.has(item.agentId))) {
        const line = el("li");
        try {
          const retained = agent.skills.filter(skill => !names.has(skill.name)).map(skill => ({ ...skill, description: "", kind: "retained" as const }));
          await applySkillsToAgent(ctx.request, agent, { retained, sources }, confirmReplace);
          line.textContent = agent.displayName + "：成功";
        } catch (error) { const known = apiErrorOf(error); line.textContent = agent.displayName + "：" + (known ? (known.code || "错误") + " · " + known.message : "错误"); }
        if (!live()) return;
        results.append(line);
      }
      try { await afterApply(); } catch { results.append(el("li", "", "技能摘要刷新失败，请重新读取。")); }
      if (live()) apply.disabled = false;
    }
    void owner.load().catch(() => { /* The picker shows its own read failure. */ });
  }
  // ---------------------------------------------------------------- grant check, preview, trial
  async function checkGrants() {
    if (!editing) return;
    gapLines = ["正在检查…"]; renderGaps();
    const draft = editing.draft;
    try {
      const list = await ctx.request("/groups");
      if (!Array.isArray(list)) throw new Error("bad");
      const groups: GrantGroup[] = [];
      for (const item of list as Array<{ groupId?: unknown; name?: unknown }>) {
        if (typeof item.groupId !== "string") continue;
        const detail = await ctx.request("/groups/" + encodeURIComponent(item.groupId)) as { agents?: Array<Partial<TeamRef> & { missing?: true }> } | null;
        groups.push({ groupId: item.groupId, name: typeof item.name === "string" ? item.name : item.groupId, agents: (detail?.agents ?? []).filter(row => !row.missing && typeof row.agentId === "string" && typeof row.ownerAccountId === "string") as TeamRef[] });
      }
      const gaps = grantGaps(draft, groups, nameOf);
      gapLines = gaps.length ? gaps.map(gap => `组 ${gap.groupName} 可用协调者但不可用成员 ${gap.member}`) : ["没有发现缺口：所有可用协调者的用户组也能用到每个成员。你本人始终可以使用自己名下的成员。"];
    } catch (error) {
      const known = apiErrorOf(error);
      gapLines = [known && (known.status === 403 || known.code === "operator_required") ? "读取用户组需要平台操作者权限，当前帐号无法自行检查；请联系管理员在用户组页核对授权。" : "用户组读取失败，请稍后重试。"];
    }
    if (live() && editing) renderGaps();
  }
  function renderGaps() {
    gapHost.replaceChildren();
    if (!gapLines) { gapHost.append(note("尚未检查。检查不会修改任何授权。")); return; }
    const list = el("ul"); for (const line of gapLines) list.append(el("li", "", line));
    gapHost.append(list);
    if (gapLines.some(line => line.startsWith("组 "))) { const p = el("p", "hint"); p.append(link("到用户组页补充授权", "#groups", hash => ctx.navigate(hash))); gapHost.append(p); }
  }
  function renderPreview() {
    previewHost.replaceChildren();
    if (!editing?.original) { previewHost.append(note("保存团队后可预览宿主注入的说明。")); return; }
    if (previewMessage) previewHost.append(note(previewMessage));
    if (!preview) return;
    previewHost.append(collapsible("协调者说明", preview.coordinator));
    for (const member of editing.original.members) {
      const text = preview.members[member.ref.agentId];
      if (text !== undefined) previewHost.append(collapsible(`成员 ${member.role}（${nameOf(member.ref)}）`, text));
    }
  }
  function renderTrial() {
    trialHost.replaceChildren();
    const saved = editing?.original;
    if (!saved) { trialHost.append(note("保存团队后可试运行。")); return; }
    const text = area("team-trial-input", defaultTrialInput, 3); text.maxLength = 4000;
    const run = button("试运行", () => { void runTrial(saved, text.value.trim() || defaultTrialInput); }, "button primary");
    trialHost.append(field("演练任务", text), run);
    const last = trials[saved.teamId];
    if (last) { const p = el("p", "hint"); p.append(document.createTextNode("上次试运行："), link(new Date(last.at).toLocaleString("zh-CN"), "#tasks/" + last.taskId, hash => ctx.navigate(hash))); trialHost.append(p); }
  }

  // ---------------------------------------------------------------- shell
  const titleWrap = el("div"), titleLine = el("div", "title-line"); titleLine.append(el("h1", "", "协作团队"));
  titleWrap.append(titleLine, note("为一个协调 Agent 配置角色成员、调用策略与技能。保存配置不会运行任何 Agent。"));
  header.append(titleWrap);
  if (ownerId) {
    const actions = el("div", "buttons");
    actions.append(button("重新读取", () => { if (!editing) void load().catch(() => {}); }), button("新建团队", () => { if (loaded && !editing) openEditor(null); }, "button primary"));
    header.append(actions); node.append(header, message, body);
  } else node.append(header, note("协作团队属于参与者帐号；请以参与者帐号登录后配置。"));
  return {
    node, isDirty: dirty, isBusy: () => busy,
    async refresh() { await load(); },
    async beforeLeave() { if (!live()) return true; if (busy) return false; if (!editing) return true; return await leaveEditor(); },
    dispose,
  };
}
