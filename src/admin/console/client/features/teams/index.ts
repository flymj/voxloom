import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, select, status } from "../../ui/dom.ts";
import { ApiError } from "../../core/errors.ts";
import { newCommandId } from "../../core/command-id.ts";
import { loadAgents, type AgentRecord } from "../agents/model.ts";
import {
  apiErrorOf, autoRoleName, ConfirmationRequired, confirmationText, deleteTeam, dutySource, dutySummary, emptyMember, emptyTeamDraft, loadCheck, loadLimits, loadPreview, loadRuns,
  loadTeams, optionRange, publicCapabilitySummary, refKey, rulesSummary, runIsUnknown, runLabel, runTeam, saveTeam, sameItemRef, teamDraft, teamPurpose, validateTeamDraft,
  CAPABILITY_MISSING_TEXT, type CheckItem, type TeamCheck, type TeamDraft, type TeamLimits, type TeamMember, type TeamPreview, type TeamRecord, type TeamRef, type TeamRun,
} from "./model.ts";
import {
  area, checkMark, collapsible, link, listControls, matchesStatus, readinessBadge, renderTeamRows, section, type Readiness, type StatusFilter, type TeamRowInfo,
} from "./view.ts";

const authAgentsPath = "/api/auth/v1/agents";
interface ForeignAgent extends TeamRef { name: string; ownerName: string; capability: string }
type CheckSlot = { host: HTMLElement; pick: (item: CheckItem) => boolean };
const errorText = (error: unknown): string => { const known = apiErrorOf(error); return known ? (known.message || known.code) : "操作未完成，请检查网络后重试。"; };
/** Set by the list's 运行 button so the page it opens (a fresh mount) puts the cursor in the run box. */
let focusRunFor: string | null = null;

/** `routeId`: undefined is the list, "new" a blank team, anything else the team with that id. */
export function createTeamsPage(ctx: FeatureContext, routeId?: string): FeaturePage {
  const node = el("section", "page"), body = el("div"), message = status();
  node.dataset.design = "v2";
  // Teams live in the signed-in account's own registry; an operator session has no tenant, so nothing is requested.
  const ownerId = ctx.session.operator ? "" : ctx.session.user?.userId ?? "";
  let disposed = false, loaded = false, busy = false, epoch = 0, currentId = routeId;
  let agents: AgentRecord[] = [], teams: TeamRecord[] = [], foreign: ForeignAgent[] = [], limits: TeamLimits | null = null;
  // Checks are cached per team revision: a saved edit is a new key, so a stale answer can never describe the new revision.
  const checks = new Map<string, TeamCheck | "error" | "loading">();
  const checkOf = (team: TeamRecord): Readiness => checks.get(team.teamId + "@" + team.revision);
  let query = "", statusFilter: StatusFilter = "all";
  interface Editing { original: TeamRecord | null; draft: TeamDraft; baseline: string; selected: number }
  let editing: Editing | null = null;
  const live = () => !disposed && ctx.isCurrent();
  const dirty = () => !!editing && JSON.stringify(editing.draft) !== editing.baseline;
  const ownLocal = () => agents.filter(agent => agent.kind === "local");
  const nameOf = (ref: TeamRef): string => ref.ownerAccountId === ownerId ? agents.find(agent => agent.agentId === ref.agentId)?.displayName ?? ref.agentId
    : foreign.find(item => refKey(item) === refKey(ref))?.name ?? ref.agentId;
  const ownerLabel = (ref: TeamRef): string => ref.ownerAccountId === ownerId ? "" : foreign.find(item => refKey(item) === refKey(ref))?.ownerName ?? ref.ownerAccountId;
  const capabilityOf = (ref: TeamRef): string => ref.ownerAccountId === ownerId ? publicCapabilitySummary(agents.find(agent => agent.agentId === ref.agentId)?.serviceProfile)
    : foreign.find(item => refKey(item) === refKey(ref))?.capability ?? "";

  function dispose() { disposed = true; epoch++; node.replaceChildren(); }
  async function load() {
    if (!live() || !ownerId) return;
    const ticket = ++epoch; busy = true;
    try {
      const [nextAgents, nextTeams] = await Promise.all([loadAgents(ctx.request), loadTeams(ctx.request)]);
      if (!live() || ticket !== epoch) return;
      agents = nextAgents; teams = nextTeams; loaded = true; message.textContent = "";
      // Limits and granted foreign Agents are conveniences: the page still works without them.
      try { limits = await loadLimits(ctx.request); } catch { limits = null; }
      if (!live() || ticket !== epoch) return;
      try {
        const rows = await ctx.request(authAgentsPath);
        if (!live() || ticket !== epoch) return;
        foreign = (Array.isArray(rows) ? rows : []).flatMap((row: unknown) => {
          const item = row as Partial<Record<string, unknown>> | null;
          if (!item || typeof item.agentId !== "string" || typeof item.ownerAccountId !== "string" || item.ownerAccountId === ownerId || item.kind === "qca") return [];
          const profile = item.serviceProfile && typeof item.serviceProfile === "object" ? item.serviceProfile as Record<string, unknown> : null;
          return [{ ownerAccountId: item.ownerAccountId, agentId: item.agentId, name: typeof item.name === "string" ? item.name : item.agentId, ownerName: typeof item.ownerDisplayName === "string" ? item.ownerDisplayName : item.ownerAccountId, capability: publicCapabilitySummary(profile) }];
        });
      } catch { foreign = []; }
    } catch (error) { if (live() && ticket === epoch) message.textContent = "团队读取失败：" + errorText(error); throw error instanceof Error ? error : new Error("读取失败"); }
    finally { if (ticket === epoch) busy = false; }
    if (live() && ticket === epoch) render();
  }

  // ---------------------------------------------------------------- checks
  /** Loads the check of one saved revision once; late answers are dropped when the page was reloaded meanwhile. */
  function ensureCheck(team: TeamRecord) {
    const key = team.teamId + "@" + team.revision;
    if (checks.has(key)) return;
    checks.set(key, "loading");
    const ticket = epoch;
    void loadCheck(ctx.request, team.teamId).then(result => {
      if (!live() || ticket !== epoch) return;
      // A check for another revision than asked (a concurrent edit) is not trusted for this key.
      checks.set(key, result.revision === team.revision ? result : "error"); checksChanged();
    }, () => { if (live() && ticket === epoch) { checks.set(key, "error"); checksChanged(); } });
  }
  function checksChanged() { if (!editing && currentId === undefined) paintRows(); else if (editing) { paintHead(); paintChecks(); updateRun(); } }

  // ---------------------------------------------------------------- list
  let rowsHost = el("div", "team-rows"), controls: ReturnType<typeof listControls> | null = null;
  function render() {
    if (currentId === undefined) { editing = null; renderList(); return; }
    if (!editing) {
      if (currentId === "new") openEditor(null);
      else {
        const found = teams.find(team => team.teamId === currentId);
        if (!found) { renderMissing(); return; }
        openEditor(found);
      }
    } else renderEditor();
  }
  function renderMissing() {
    const panel = el("div", "first-use");
    panel.append(el("h3", "", "未找到这个团队"), note("它可能已被删除，或不属于当前帐号。"), button("返回列表", () => ctx.navigate("#teams"), "button primary"));
    body.replaceChildren(panel);
  }
  function renderList() {
    rowsHost = el("div", "team-rows");
    controls = listControls(query, statusFilter, () => { if (!controls) return; query = controls.search.value; statusFilter = controls.filter.value as StatusFilter; paintRows(); });
    const head = el("header", "page-head"), title = el("div", "title-line"), tools = el("div", "buttons");
    controls.count.id = "team-count";
    title.append(el("h1", "", "协作团队"), controls.count);
    tools.append(controls.search, controls.filter, button("重新读取", () => { if (!busy) void load().catch(() => {}); }), button("新建团队", () => ctx.navigate("#teams/new"), "button primary"));
    head.append(title, tools);
    body.replaceChildren(head, rowsHost);
    paintRows();
  }
  function rowInfo(team: TeamRecord): TeamRowInfo {
    const coordinator = agents.find(agent => agent.agentId === team.coordinator.agentId);
    return { team, coordinator: nameOf(team.coordinator), purpose: teamPurpose(team, coordinator?.serviceProfile), check: checkOf(team) };
  }
  function paintRows() {
    if (editing || currentId !== undefined) return;
    const needle = query.trim().toLowerCase();
    const matched = teams.filter(team => !needle || [team.name, team.description, nameOf(team.coordinator), rowInfo(team).purpose].some(text => text.toLowerCase().includes(needle)));
    // A readiness filter needs the answer; ask for the teams that could still match, never for the rest.
    for (const team of matched) if (statusFilter === "all" || (statusFilter !== "disabled" && team.enabled)) ensureCheck(team);
    const rows = matched.map(rowInfo).filter(info => matchesStatus(info.team, info.check, statusFilter));
    if (controls) controls.count.textContent = String(teams.length);
    renderTeamRows(rowsHost, rows, teams.length, {
      open: team => ctx.navigate("#teams/" + encodeURIComponent(team.teamId)),
      run: team => { focusRunFor = team.teamId; ctx.navigate("#teams/" + encodeURIComponent(team.teamId)); },
      create: () => ctx.navigate("#teams/new"),
    });
  }

  // ---------------------------------------------------------------- editor
  let saveMessage = status(), headHost: HTMLElement = el("div"), checkSlots: CheckSlot[] = [], reloadButton: HTMLButtonElement | null = null;
  let runInput = area("team-run-input", "", 3), runButton = button("运行任务", () => {}), runReason = note("", "hint team-run-reason"), runMessage = status();
  let runsHost = el("div"), runs: TeamRun[] | "error" | null = null, preview: TeamPreview | "error" | null = null, previewHost = el("div");
  let membersHost = el("div"), detailHost = el("div"), summaryNode = el("span"), saveButton = button("保存", () => {}, "button primary");
  let retryRun: { signature: string; key: string } | null = null;
  const rowLabels = new Map<number, { role: HTMLElement; duty: HTMLElement }>();

  function openEditor(team: TeamRecord | null) {
    const draft = team ? teamDraft(team) : emptyTeamDraft();
    editing = { original: team, draft, baseline: JSON.stringify(draft), selected: 0 };
    runs = null; preview = null; retryRun = null;
    renderEditor();
    if (team) { ensureCheck(team); void refreshRuns(team); }
  }
  /** Check findings of the saved revision, grouped by where the editor shows them. */
  function findings(pick: (item: CheckItem) => boolean): Array<{ item: CheckItem; blocking: boolean }> {
    const result = editing?.original ? checkOf(editing.original) : undefined;
    if (typeof result !== "object") return [];
    return [...result.blocking.filter(pick).map(item => ({ item, blocking: true })), ...result.warnings.filter(pick).map(item => ({ item, blocking: false }))];
  }
  /** A host whose marks are repainted when the check arrives, without rebuilding the inputs next to it. */
  function slot(pick: (item: CheckItem) => boolean): HTMLElement {
    const host = el("div", "team-check-slot"); checkSlots.push({ host, pick }); paintSlot({ host, pick }); return host;
  }
  function paintSlot(entry: CheckSlot) { entry.host.replaceChildren(...findings(entry.pick).map(({ item, blocking }) => checkMark(item.message, blocking))); }
  function paintChecks() { checkSlots = checkSlots.filter(entry => entry.host.isConnected); for (const entry of checkSlots) paintSlot(entry); }
  const isTeamItem = (item: CheckItem) => item.target.kind === "team";
  const isField = (name: string) => (item: CheckItem) => item.target.kind === "field" && item.target.field === name;
  const isMember = (ref: TeamRef) => (item: CheckItem) => item.target.kind === "member" && sameItemRef(item.target.ref, ref);

  function blockingReason(): string | null {
    const state = editing; if (!state) return null;
    if (!state.original) return "保存后可运行";
    if (dirty()) return "先保存再运行";
    const result = checkOf(state.original);
    if (result === undefined || result === "loading") return "正在检查团队，请稍候。";
    if (result === "error") return "团队检查未能完成，暂时不能运行。";
    if (!state.original.enabled) return "团队已停用，启用后才能运行。";
    if (result.blocking.length) return result.blocking[0]!.message;
    return null;
  }
  function updateRun() {
    if (!editing) return;
    const reason = blockingReason() ?? (runInput.value.trim() ? null : "请写下要交给团队的任务。");
    runButton.disabled = busy || reason !== null; runReason.textContent = reason ?? ""; runReason.hidden = reason === null;
  }
  function touched() {
    if (!editing) return;
    saveButton.disabled = busy; summaryNode.textContent = rulesSummary(editing.draft.policy, limits); updateRun();
  }

  function renderEditor() {
    if (!editing) return;
    const state = editing, draft = state.draft;
    checkSlots = []; rowLabels.clear();
    saveMessage = status(); headHost = el("header", "page-head"); membersHost = el("div"); detailHost = el("div"); previewHost = el("div"); runsHost = el("div");
    runInput = area("team-run-input", runInput.value, 3); runInput.maxLength = 4000; runInput.placeholder = "写下要交给这个团队完成的任务";
    runInput.addEventListener("input", () => { updateRun(); });
    runMessage = status();
    paintHead(true);

    // ---- 组成
    const compose = section("组成", "一个协调者加若干成员；协调者只调用团队成员。");
    const candidates = ownLocal().filter(agent => agent.enabled);
    const coordinator = select("team-coordinator", [["", "请选择协调者"], ...candidates.map(agent => [agent.agentId, agent.displayName] as const)], draft.coordinator?.agentId ?? "");
    const coordinatorHint = note("", "hint team-coordinator-hint");
    const paintCoordinatorHint = () => {
      coordinatorHint.textContent = draft.coordinator ? (capabilityOf(draft.coordinator) ? "能力：" + capabilityOf(draft.coordinator) : CAPABILITY_MISSING_TEXT + "，可到 Agent 编辑器补充“能力说明”。") : "只能选择本帐号已启用的本地 Agent。";
    };
    coordinator.addEventListener("change", () => {
      draft.coordinator = coordinator.value ? { ownerAccountId: ownerId, agentId: coordinator.value } : null;
      if (draft.coordinator) { const key = refKey(draft.coordinator); draft.members = draft.members.filter(member => refKey(member.ref) !== key); state.selected = Math.min(state.selected, Math.max(0, draft.members.length - 1)); }
      paintCoordinatorHint(); renderMembers(); touched();
    });
    paintCoordinatorHint();
    compose.append(field("协调者", coordinator), coordinatorHint, slot(isField("coordinator")));
    const layout = el("div", "team-compose");
    layout.append(membersHost, detailHost);
    compose.append(layout, slot(isField("members")));

    // ---- 协作流程
    const flow = section("协作流程", "写给协调者的分工顺序，留空则由协调者自行安排。");
    const addendum = area("team-addendum", draft.instructionsAddendum, 4); addendum.maxLength = 8000; addendum.placeholder = "先建问题单，再分析评论，再修复提交，最后回帖链接";
    addendum.addEventListener("input", () => { draft.instructionsAddendum = addendum.value; touched(); });
    flow.append(field("协作流程", addendum));

    // ---- 高级设置
    const folds = el("div", "agent-config-folds"), advanced = el("details"), summary = el("summary");
    summaryNode = el("span", "", rulesSummary(draft.policy, limits)); summary.append("高级设置 · ", summaryNode); advanced.append(summary);
    const panel = el("div", "team-advanced");
    const description = area("team-description", draft.description, 2); description.maxLength = 2000; description.addEventListener("input", () => { draft.description = description.value; touched(); });
    const children = select("team-max-children", [["", "默认"], ...optionRange(limits?.maxChildrenPerTask ?? 0, draft.policy.maxChildrenPerTask).map(n => [String(n), String(n)] as const)], draft.policy.maxChildrenPerTask === null ? "" : String(draft.policy.maxChildrenPerTask));
    children.addEventListener("change", () => { draft.policy.maxChildrenPerTask = children.value ? Number(children.value) : null; touched(); });
    const depth = select("team-max-depth", [["", "默认"], ...optionRange(limits?.maxDepth ?? 0, draft.policy.maxDepth).map(n => [String(n), String(n)] as const)], draft.policy.maxDepth === null ? "" : String(draft.policy.maxDepth));
    depth.addEventListener("change", () => { draft.policy.maxDepth = depth.value ? Number(depth.value) : null; touched(); });
    const limitHint = limits ? `管理员当前设置：子调用 ${limits.maxChildrenPerTask}、深度 ${limits.maxDepth}；团队只能收紧，不能放宽。` : "全局上限暂时读取失败，保存时由服务端校验。";
    panel.append(
      check("team-restrict", "限定调用：协调者只能调用团队成员", draft.policy.restrictCalls, value => { draft.policy.restrictCalls = value; touched(); }),
      check("team-member-to-member", "允许成员互相调用（默认关闭，避免绕过协调者）", draft.policy.allowMemberToMember, value => { draft.policy.allowMemberToMember = value; touched(); }),
      field("每任务子调用数", children, limitHint), slot(isField("policy.maxChildrenPerTask")),
      field("调用深度", depth), slot(isField("policy.maxDepth")),
      check("team-enabled", "启用团队", draft.enabled, value => { draft.enabled = value; paintHead(); touched(); }),
      field("团队说明", description, "显示在团队列表里；留空则显示协调者的能力说明。"),
    );
    const previewFold = el("details", "team-preview-fold"), previewSummary = el("summary", "", "注入预览");
    previewFold.append(previewSummary, previewHost);
    previewFold.addEventListener("toggle", () => { if (previewFold.open) void refreshPreview(); });
    paintPreview();
    panel.append(previewFold);
    advanced.append(panel); folds.append(advanced);

    // ---- 运行
    const run = section("运行", "按已保存的版本运行；保存配置本身不会运行任何 Agent。");
    runButton = button("运行任务", () => { void startRun(); }, "button primary");
    runReason = note("", "hint team-run-reason");
    run.append(field("任务", runInput), runButton, runReason, runMessage);

    // ---- 最近运行
    const recent = section("最近运行"); recent.append(runsHost);

    body.replaceChildren(headHost, saveMessage, slot(isTeamItem), compose, flow, folds, run, recent);
    renderMembers(); paintRuns(); touched();
    if (state.original && focusRunFor === state.original.teamId) { focusRunFor = null; runInput.focus(); }
  }

  /** Head: name, readiness, revision, save state and actions. Rebuilt on check/enable changes; the name input is kept. */
  let nameInput: HTMLInputElement | null = null;
  function paintHead(fresh = false) {
    const state = editing; if (!state) return;
    const draft = state.draft, saved = state.original;
    if (fresh || !nameInput) {
      nameInput = input("team-name", draft.name); nameInput.maxLength = 120; nameInput.placeholder = "团队名称"; nameInput.setAttribute("aria-label", "团队名称");
      nameInput.classList.add("team-name-input");
      nameInput.addEventListener("input", () => { draft.name = nameInput!.value; touched(); });
    }
    const title = el("div", "title-line"); title.append(nameInput);
    if (saved) title.append(readinessBadge({ enabled: saved.enabled }, checkOf(saved)), el("span", "total-pill", "v" + saved.revision));
    else title.append(el("span", "total-pill", "新建"));
    const bar = el("div", "buttons");
    reloadButton = button("重新读取最新版本", () => { void reloadCurrent(); }); reloadButton.hidden = !conflict;
    saveButton = button(saved ? "保存更改" : draft.enabled ? "保存并启用" : "保存", () => { void save(); }, "button primary");
    bar.append(reloadButton, button("返回列表", () => ctx.navigate("#teams")), saveButton);
    if (saved) {
      const more = el("details", "team-overflow"); more.append(el("summary", "", "更多"), button("删除团队", () => { void removeTeam(); }, "button danger"));
      bar.append(more);
    }
    headHost.replaceChildren(title, bar);
  }
  let conflict = false;

  // ---- members
  function renderMembers() {
    const state = editing; if (!state) return;
    const draft = state.draft; rowLabels.clear();
    if (state.selected >= draft.members.length) state.selected = Math.max(0, draft.members.length - 1);
    const list = el("div", "team-member-list");
    list.setAttribute("role", "list");
    draft.members.forEach((member, index) => {
      const rowButton = el("button", "team-member-row" + (index === state.selected ? " selected" : ""));
      rowButton.type = "button"; rowButton.setAttribute("aria-current", String(index === state.selected)); rowButton.setAttribute("aria-label", "选择成员 " + nameOf(member.ref));
      rowButton.addEventListener("click", () => { state.selected = index; renderMembers(); });
      const role = el("strong", "", member.role || nameOf(member.ref)), duty = el("span", "hint", dutySummary(member, capabilityOf(member.ref)));
      rowLabels.set(index, { role, duty });
      const marks = slot(isMember(member.ref));
      const wrap = el("div", "team-member-main"); wrap.append(role, el("span", "agent-sub", nameOf(member.ref) + (ownerLabel(member.ref) ? "（来自 " + ownerLabel(member.ref) + "）" : "")), duty, marks);
      rowButton.append(wrap); list.append(rowButton);
    });
    if (!draft.members.length) list.append(note("尚无成员。先在下方选择 Agent 添加。"));
    // Exclude the coordinator and anything already on the team; foreign Agents are those granted to this account.
    const taken = new Set(draft.members.map(member => refKey(member.ref)));
    if (draft.coordinator) taken.add(refKey(draft.coordinator));
    const options: Array<{ ref: TeamRef; label: string }> = [
      ...agents.filter(agent => agent.kind !== "qca" && !taken.has(refKey({ ownerAccountId: ownerId, agentId: agent.agentId }))).map(agent => ({ ref: { ownerAccountId: ownerId, agentId: agent.agentId }, label: agent.displayName + (agent.kind === "a2a" ? "（外部 A2A）" : "") })),
      ...foreign.filter(item => !taken.has(refKey(item))).map(item => ({ ref: { ownerAccountId: item.ownerAccountId, agentId: item.agentId }, label: item.name + "（来自 " + item.ownerName + "）" })),
    ];
    const add = select("team-add-agent", [["", "选择要添加的 Agent"], ...options.map((option, index) => [String(index), option.label] as const)], "");
    const maxMembers = limits?.maxMembers ?? 12;
    const addButton = button("添加成员", () => {
      const chosen = options[Number(add.value)];
      if (add.value === "" || !chosen) return;
      if (draft.members.length >= maxMembers) { saveMessage.textContent = `最多 ${maxMembers} 个成员。`; return; }
      const member = emptyMember(chosen.ref);
      member.role = autoRoleName(nameOf(chosen.ref), draft.members.map(item => item.role));
      draft.members.push(member); state.selected = draft.members.length - 1; renderMembers(); touched();
    });
    const tail = el("div", "buttons"); tail.append(add, addButton);
    membersHost.replaceChildren(list, tail);
    renderDetail(); paintChecks();
  }
  function renderDetail() {
    const state = editing; if (!state) return;
    const member = state.draft.members[state.selected];
    if (!member) { detailHost.replaceChildren(note("选择左侧的成员，在这里填写角色和职责。")); return; }
    const index = state.selected, draft = state.draft, label = nameOf(member.ref), panel = el("div", "team-member-detail");
    const refresh = () => {
      const row = rowLabels.get(index);
      if (row) { row.role.textContent = member.role || label; row.duty.textContent = dutySummary(member, capabilityOf(member.ref)); }
      sourceLine.textContent = dutySource(member) === "team" ? "来源：本队覆盖" : "来源：继承能力说明（" + (capabilityOf(member.ref) || CAPABILITY_MISSING_TEXT) + "）";
      touched();
    };
    const role = input("team-member-role", member.role); role.maxLength = 60; role.setAttribute("aria-label", "角色名 " + label);
    role.addEventListener("input", () => { member.role = role.value; refresh(); });
    const brief = area("team-member-brief", member.brief, 3); brief.maxLength = 1000; brief.placeholder = "留空则继承该 Agent 的能力说明";
    brief.setAttribute("aria-label", "在本团队负责什么 " + label);
    const sourceLine = note("", "hint team-duty-source");
    brief.addEventListener("input", () => { member.brief = brief.value; refresh(); });
    const more = el("details"), moreSummary = el("summary", "", "调用时机、期望产出与建议等待");
    const when = area("team-member-when", member.whenToCall, 2); when.maxLength = 1000; when.addEventListener("input", () => { member.whenToCall = when.value; touched(); });
    const outputs = area("team-member-outputs", member.expectedOutputs, 2); outputs.maxLength = 1000; outputs.addEventListener("input", () => { member.expectedOutputs = outputs.value; touched(); });
    const wait = input("team-member-wait", member.suggestedWaitSeconds === null ? "" : String(member.suggestedWaitSeconds), "number"); wait.min = "1"; wait.max = "600"; wait.step = "1";
    wait.addEventListener("input", () => { member.suggestedWaitSeconds = wait.value === "" ? null : Number(wait.value); touched(); });
    more.append(moreSummary, field("调用时机", when), field("期望产出", outputs), field("建议等待（秒）", wait));
    const head = el("div", "title-line"); head.append(el("h3", "", label));
    const ops = el("div", "buttons");
    const up = button("上移", () => swap(index, index - 1)), down = button("下移", () => swap(index, index + 1)), remove = button("移除", () => { draft.members.splice(index, 1); renderMembers(); touched(); }, "button danger");
    up.disabled = index === 0; down.disabled = index === draft.members.length - 1;
    ops.append(up, down, remove);
    const own = member.ref.ownerAccountId === ownerId && ownLocal().some(agent => agent.agentId === member.ref.agentId);
    if (own) ops.append(link("管理技能", "#agents/" + encodeURIComponent(member.ref.agentId), hash => ctx.navigate(hash)));
    panel.append(head, field("角色名", role), field("在本团队负责什么", brief), sourceLine, more, slot(isMember(member.ref)), ops);
    detailHost.replaceChildren(panel);
    sourceLine.textContent = dutySource(member) === "team" ? "来源：本队覆盖" : "来源：继承能力说明（" + (capabilityOf(member.ref) || CAPABILITY_MISSING_TEXT) + "）";
  }
  function swap(a: number, b: number) {
    const state = editing; if (!state) return;
    const members = state.draft.members, first = members[a], second = members[b];
    if (!first || !second) return;
    members[a] = second; members[b] = first; state.selected = b; renderMembers(); touched();
  }

  // ---- preview, runs
  async function refreshPreview() {
    const saved = editing?.original; if (!saved) return;
    if (preview && preview !== "error" && preview.revision === saved.revision) return;
    previewHost.replaceChildren(note("正在读取预览…"));
    const ticket = epoch;
    try { const result = await loadPreview(ctx.request, saved.teamId, saved.revision); if (!live() || ticket !== epoch) return; preview = result; }
    catch { if (!live() || ticket !== epoch) return; preview = "error"; }
    paintPreview();
  }
  function paintPreview() {
    const saved = editing?.original;
    previewHost.replaceChildren();
    if (!saved) { previewHost.append(note("保存团队后，展开这里可预览宿主实际注入给协调者与成员的说明。")); return; }
    if (preview === "error") { previewHost.append(note("预览读取失败，请收起后重新展开。")); preview = null; return; }
    if (preview === null) { previewHost.append(note("展开后读取第 " + saved.revision + " 版的注入预览。")); return; }
    previewHost.append(note("以下是已保存的第 " + preview.revision + " 版" + (dirty() ? "（当前草稿未保存，预览不含草稿修改）" : "") + "。"));
    previewHost.append(collapsible("协调者说明", preview.coordinator.text));
    for (const member of preview.members) previewHost.append(collapsible(`成员 ${member.role}（${nameOf(member.ref)}）`, member.text));
  }
  async function refreshRuns(team: TeamRecord) {
    const ticket = epoch;
    try { const result = await loadRuns(ctx.request, team.teamId); if (!live() || ticket !== epoch || editing?.original?.teamId !== team.teamId) return; runs = result; }
    catch { if (!live() || ticket !== epoch) return; runs = "error"; }
    paintRuns();
  }
  function paintRuns() {
    runsHost.replaceChildren();
    if (!editing?.original) { runsHost.append(note("保存并运行后，最近 10 次运行会列在这里。")); return; }
    if (runs === null) { runsHost.append(note("正在读取…")); return; }
    if (runs === "error") { runsHost.append(note("运行记录暂时无法读取。")); return; }
    if (!runs.length) { runsHost.append(note("这个团队还没有运行记录。")); return; }
    const list = el("ul", "team-runs");
    for (const run of runs) {
      const item = el("li", "team-run"), badge = el("span", runIsUnknown(run) ? "badge wait" : "badge", runLabel(run));
      if (runIsUnknown(run)) badge.title = "宿主暂时无法确认这次运行的状态，请打开任务核对。";
      item.append(link(new Date(run.createdAt).toLocaleString("zh-CN"), "#tasks/" + run.taskId + "/collab", hash => ctx.navigate(hash)), badge,
        el("span", "total-pill", run.teamRevision === null ? "版本未记录" : "v" + run.teamRevision));
      list.append(item);
    }
    runsHost.append(list);
  }

  // ---- actions
  async function startRun() {
    const state = editing, saved = state?.original;
    if (!state || !saved || busy || blockingReason() !== null) return;
    const text = runInput.value.trim();
    if (!text) return;
    busy = true; runMessage.textContent = "正在创建任务…"; updateRun();
    try {
      // The coordinator's revision moves whenever it is edited; a stale one would be refused as a conflict.
      const fresh = await loadAgents(ctx.request);
      const coordinator = fresh.find(agent => agent.agentId === saved.coordinator.agentId);
      if (!coordinator || !coordinator.enabled) throw new ApiError(0, "team_coordinator_invalid", "协调者不存在或已停用，无法运行。");
      // Keep the key after an uncertain answer: the same submit cannot create two tasks.
      const signature = JSON.stringify([saved.teamId, saved.revision, coordinator.revision, text]);
      if (retryRun?.signature !== signature) retryRun = { signature, key: newCommandId() };
      const id = await runTeam(ctx.request, saved, coordinator.revision, text, retryRun.key);
      if (!live()) return;
      busy = false; runMessage.textContent = ""; ctx.navigate("#tasks/" + id + "/collab");
    } catch (error) {
      busy = false;
      if (live()) {
        const known = apiErrorOf(error), denied = !!known && (known.status === 401 || known.status === 403 || known.code === "operator_required");
        runMessage.textContent = denied ? "当前帐号不能创建个人任务，请以参与者帐号登录后再运行。" : "任务未能创建：" + errorText(error);
        updateRun();
      }
    }
  }
  async function save() {
    const state = editing; if (!state || busy) return;
    const problem = validateTeamDraft(state.draft, agents, ownerId, limits);
    saveMessage.textContent = problem ?? ""; conflict = false; if (reloadButton) reloadButton.hidden = true;
    if (problem) return;
    busy = true; saveMessage.textContent = "正在保存…"; touched();
    try {
      let acknowledged: string[] = [];
      let saved: TeamRecord;
      for (;;) {
        try { saved = await saveTeam(ctx.request, state.original, state.draft, agents, ownerId, limits, acknowledged); break; }
        catch (error) {
          if (!(error instanceof ConfirmationRequired) || !error.items.length) throw error;
          // The server decides what needs confirming; the keys it names are exactly what a confirmed resend must carry.
          const answer = await ctx.dialogs.ask("确认放宽调用范围", error.items.map(confirmationText).join("\n"), [["cancel", "返回修改"], ["yes", "确认并保存"]] as const, "cancel");
          if (answer !== "yes" || !live() || editing !== state) { busy = false; if (live()) { saveMessage.textContent = "未保存：放宽调用范围的修改需要你确认。"; touched(); } return; }
          acknowledged = error.items.map(item => item.key);
        }
      }
      if (!live() || editing !== state) return;
      busy = false;
      const wasNew = !state.original;
      teams = [...teams.filter(team => team.teamId !== saved.teamId), saved];
      editing = { original: saved, draft: teamDraft(saved), baseline: JSON.stringify(teamDraft(saved)), selected: Math.min(state.selected, Math.max(0, saved.members.length - 1)) };
      currentId = saved.teamId; preview = null; runs = null;
      if (wasNew) ctx.replaceSubviewHash?.("#teams/" + encodeURIComponent(saved.teamId));
      nameInput = null; renderEditor(); saveMessage.textContent = "已保存。";
      ensureCheck(saved); void refreshRuns(saved);
    } catch (error) {
      busy = false;
      if (!live() || editing !== state) return;
      saveMessage.textContent = errorText(error);
      if (apiErrorOf(error)?.code === "revision_conflict") { conflict = true; if (reloadButton) reloadButton.hidden = false; }
      touched();
    }
  }
  /** Explicit user action after a conflict: take the server's version (the draft is replaced only now). */
  async function reloadCurrent() {
    const current = editing?.original; if (!current) return;
    try {
      await load();
      const fresh = teams.find(team => team.teamId === current.teamId);
      conflict = false; nameInput = null;
      if (!fresh) { editing = null; currentId = current.teamId; renderMissing(); return; }
      openEditor(fresh);
    } catch { /* load() already reported */ }
  }
  async function removeTeam() {
    const state = editing, team = state?.original;
    if (!state || !team || busy) return;
    const answer = await ctx.dialogs.ask("删除团队", `删除团队 ${team.name}？成员 Agent 本身不受影响，协调者将恢复为不受限制地调用。`, [["cancel", "取消"], ["yes", "确认删除"]] as const, "cancel");
    if (answer !== "yes" || !live() || editing !== state) return;
    busy = true;
    try {
      await deleteTeam(ctx.request, team);
      busy = false; state.baseline = JSON.stringify(state.draft);
      if (live()) ctx.navigate("#teams");
    } catch (error) {
      busy = false;
      if (live()) { saveMessage.textContent = "删除未完成：" + errorText(error); if (apiErrorOf(error)?.code === "revision_conflict") { conflict = true; paintHead(); } }
    }
  }
  async function leave(): Promise<boolean> {
    if (!editing || !dirty()) return true;
    const answer = await ctx.dialogs.ask("放弃未保存的修改？", "团队草稿尚未保存，离开后将丢失。", [["stay", "继续编辑"], ["leave", "放弃修改"]] as const, "stay");
    return answer === "leave" && live();
  }

  if (ownerId) node.append(message, body);
  else node.append(el("header", "page-head"), note("协作团队属于参与者帐号；请以参与者帐号登录后配置。"));
  return {
    node, isDirty: dirty, isBusy: () => busy,
    async refresh() { await load(); },
    async beforeLeave() { if (!live()) return true; if (busy) return false; return await leave(); },
    dispose,
  };
}
