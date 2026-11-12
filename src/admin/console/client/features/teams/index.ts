import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, icon, input, note, select, status } from "../../ui/dom.ts";
import { loadAgents, type AgentRecord } from "../agents/model.ts";
import {
  apiErrorOf, autoRoleName, ConfirmationRequired, confirmationText, deleteTeam, dutySource, dutySummary, emptyMember, emptyTeamDraft, loadCheck, loadLimits, loadPreview,
  loadTeams, optionRange, publicCapabilitySummary, refKey, rulesSummary, saveTeam, sameItemRef, teamDraft, teamPurpose, validateTeamDraft,
  CAPABILITY_MISSING_TEXT, type CheckItem, type TeamCheck, type TeamDraft, type TeamLimits, type TeamMember, type TeamPreview, type TeamRecord, type TeamRef,
} from "./model.ts";
import {
  area, checkMark, collapsible, link, listControls, matchesStatus, readinessBadge, renderTeamRows, type Readiness, type StatusFilter, type TeamRowInfo,
} from "./view.ts";

const authAgentsPath = "/api/auth/v1/agents";
interface ForeignAgent extends TeamRef { name: string; ownerName: string; capability: string }
type CheckSlot = { host: HTMLElement; pick: (item: CheckItem) => boolean };
const errorText = (error: unknown): string => { const known = apiErrorOf(error); return known ? (known.message || known.code) : "操作未完成，请检查网络后重试。"; };
const templates = {
  research: { members: [["资料搜集", "收集资料，整理事实与出处。"], ["研究分析", "核对证据，形成分析与结论。"]], flow: "先收集资料，再核对分析，由协调者汇总结论。" },
  writing: { members: [["方案起草", "围绕目标起草方案，说明步骤与取舍。"], ["审阅完善", "审阅方案，补充遗漏并完善表达。"]], flow: "先形成方案初稿，再审阅完善，由协调者整合交付。" },
} as const;
const blankMember = () => emptyMember({ ownerAccountId: "", agentId: "" });
const blankRow = (member: TeamMember) => !member.ref.agentId && !member.ref.ownerAccountId && ![member.role, member.brief, member.whenToCall, member.expectedOutputs].some(text => text.trim()) && member.suggestedWaitSeconds === null;

/** `routeId`: undefined is the list, "new" a blank team, anything else the team with that id. */
export function createTeamsPage(ctx: FeatureContext, routeId?: string): FeaturePage {
  const node = el("section", "page teams-page"), body = el("div", "teams-body"), message = status();
  node.dataset.design = "v2";
  // Teams live in the signed-in account's own registry; an operator session has no tenant, so nothing is requested.
  const ownerId = ctx.session.operator ? "" : ctx.session.user?.userId ?? "";
  let disposed = false, loaded = false, busy = false, epoch = 0, currentId = routeId;
  let agents: AgentRecord[] = [], teams: TeamRecord[] = [], foreign: ForeignAgent[] = [], limits: TeamLimits | null = null;
  // Checks are cached per team revision: a saved edit is a new key, so a stale answer can never describe the new revision.
  const checks = new Map<string, TeamCheck | "error" | "loading">();
  const checkOf = (team: TeamRecord): Readiness => checks.get(team.teamId + "@" + team.revision);
  let query = "", statusFilter: StatusFilter = "all";
  interface Editing { original: TeamRecord | null; draft: TeamDraft; baseline: string; template: string }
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
  function checksChanged() { if (!editing && currentId === undefined) paintRows(); else if (editing) { paintHead(); paintChecks(); } }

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
    body.className = "teams-body";
    rowsHost = el("div", "team-rows");
    controls = listControls(query, statusFilter, () => { if (!controls) return; query = controls.search.value; statusFilter = controls.filter.value as StatusFilter; paintRows(); });
    const head = el("header", "page-head"), title = el("div", "title-line"), tools = el("div", "buttons");
    controls.count.id = "team-count";
    title.append(el("h1", "", "协作团队"), controls.count);
    tools.append(button("重新读取", () => { if (!busy) void load().catch(() => {}); }), button("新建团队", () => ctx.navigate("#teams/new"), "button primary"));
    head.append(title, tools);
    const panel = el("section", "panel team-list-panel"), toolbar = el("div", "table-toolbar"), search = el("label", "search");
    search.append(icon("search"), controls.search);
    toolbar.append(search, field("状态", controls.filter));
    panel.append(toolbar, rowsHost);
    body.replaceChildren(head, panel);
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
      create: () => ctx.navigate("#teams/new"),
    });
  }

  // ---------------------------------------------------------------- editor
  let saveMessage = status(), headHost: HTMLElement = el("div"), checkSlots: CheckSlot[] = [], reloadButton: HTMLButtonElement | null = null;
  let preview: TeamPreview | "error" | null = null, previewHost = el("div");
  let membersHost = el("div"), summaryNode = el("span"), saveButton = button("保存", () => {}, "button primary");
  let templateInput: HTMLSelectElement | null = null, flowInput: HTMLTextAreaElement | null = null;

  function openEditor(team: TeamRecord | null) {
    const draft = team ? teamDraft(team) : emptyTeamDraft();
    if (!team) draft.members = [blankMember(), blankMember()];
    editing = { original: team, draft, baseline: JSON.stringify(draft), template: "custom" };
    preview = null;
    renderEditor();
    if (team) ensureCheck(team);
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

  function touched() {
    if (!editing) return;
    saveButton.disabled = busy; summaryNode.textContent = rulesSummary(editing.draft.policy, limits);
  }
  function custom() {
    if (editing) editing.template = "custom";
    if (templateInput) templateInput.value = "custom";
    touched();
  }

  function renderEditor() {
    if (!editing) return;
    const state = editing, draft = state.draft;
    body.className = "teams-body teams-editor";
    checkSlots = [];
    saveMessage = status(); headHost = el("header", "page-head"); membersHost = el("div", "team-members"); previewHost = el("div");
    paintHead(true);

    // ---- 组成
    const compose = el("section", "panel team-config-panel"), composeBody = el("div", "team-panel-body"), basics = el("div", "team-basics");
    const candidates = ownLocal().filter(agent => agent.enabled);
    const coordinator = select("team-coordinator", [["", "请选择协调者"], ...candidates.map(agent => [agent.agentId, agent.displayName] as const)], draft.coordinator?.agentId ?? "");
    const coordinatorHint = note("", "hint team-coordinator-hint");
    const paintCoordinatorHint = () => {
      coordinatorHint.textContent = draft.coordinator ? (capabilityOf(draft.coordinator) ? "能力：" + capabilityOf(draft.coordinator) : CAPABILITY_MISSING_TEXT + "，可到 Agent 编辑器补充“能力说明”。") : "只能选择本帐号已启用的本地 Agent。";
    };
    coordinator.addEventListener("change", () => {
      draft.coordinator = coordinator.value ? { ownerAccountId: ownerId, agentId: coordinator.value } : null;
      if (draft.coordinator) for (const member of draft.members) if (refKey(member.ref) === refKey(draft.coordinator)) member.ref = { ownerAccountId: "", agentId: "" };
      paintCoordinatorHint(); renderMembers(); touched();
    });
    paintCoordinatorHint();
    const coordinatorField = field("协调者", coordinator);
    coordinatorHint.id = "team-coordinator-hint"; coordinator.setAttribute("aria-describedby", coordinatorHint.id);
    coordinatorField.append(coordinatorHint, slot(isField("coordinator")));
    templateInput = select("team-template", [["custom", "自定义"], ["research", "研究分析"], ["writing", "方案写作"]], state.template);
    templateInput.addEventListener("change", () => {
      const key = templateInput!.value;
      state.template = key;
      if (key === "research" || key === "writing") {
        const template = templates[key];
        template.members.forEach(([role, brief], index) => {
          const member = draft.members[index] ?? blankMember();
          member.role = role; member.brief = brief; draft.members[index] = member;
        });
        draft.instructionsAddendum = template.flow;
        if (flowInput) flowInput.value = template.flow;
        renderMembers();
      }
      touched();
    });
    basics.append(field("团队名称", nameInput!), coordinatorField, field("团队模板", templateInput));
    composeBody.append(basics, membersHost, slot(isField("members")));

    // ---- 协作流程
    const addendum = area("team-addendum", draft.instructionsAddendum, 2); flowInput = addendum;
    addendum.maxLength = 8000; addendum.placeholder = "可选：写下分工顺序，留空由协调者安排。";
    addendum.addEventListener("input", () => { draft.instructionsAddendum = addendum.value; custom(); });
    const flowField = field("协作流程", addendum); flowField.classList.add("team-flow-field");
    composeBody.append(flowField);

    // ---- 高级设置
    const advanced = el("details", "team-settings"), summary = el("summary");
    summaryNode = el("span", "", rulesSummary(draft.policy, limits)); summary.append(el("span", "", "高级设置 · "), summaryNode); advanced.append(summary);
    const panel = el("div", "team-advanced");
    const description = area("team-description", draft.description, 2); description.maxLength = 2000; description.addEventListener("input", () => { draft.description = description.value; touched(); });
    const children = select("team-max-children", [["", "默认"], ...optionRange(limits?.maxChildrenPerTask ?? 0, draft.policy.maxChildrenPerTask).map(n => [String(n), String(n)] as const)], draft.policy.maxChildrenPerTask === null ? "" : String(draft.policy.maxChildrenPerTask));
    children.addEventListener("change", () => { draft.policy.maxChildrenPerTask = children.value ? Number(children.value) : null; touched(); });
    const depth = select("team-max-depth", [["", "默认"], ...optionRange(limits?.maxDepth ?? 0, draft.policy.maxDepth).map(n => [String(n), String(n)] as const)], draft.policy.maxDepth === null ? "" : String(draft.policy.maxDepth));
    depth.addEventListener("change", () => { draft.policy.maxDepth = depth.value ? Number(depth.value) : null; touched(); });
    const limitHint = limits ? `管理员当前设置：子调用 ${limits.maxChildrenPerTask}、深度 ${limits.maxDepth}；团队只能收紧，不能放宽。` : "全局上限暂时读取失败，保存时由服务端校验。";
    const limitFields = el("div", "team-advanced-limits");
    const childrenField = field("每任务子调用数", children, limitHint), depthField = field("调用深度", depth);
    childrenField.append(slot(isField("policy.maxChildrenPerTask"))); depthField.append(slot(isField("policy.maxDepth")));
    limitFields.append(childrenField, depthField);
    panel.append(
      check("team-restrict", "限定调用：协调者只能调用团队成员", draft.policy.restrictCalls, value => { draft.policy.restrictCalls = value; touched(); }),
      note("关闭（新团队默认）：协调者优先调用团队成员，也可以调用它有权使用的其他 Agent。开启：协调者只能调用团队成员。"),
      check("team-member-to-member", "允许成员互相调用", draft.policy.allowMemberToMember, value => { draft.policy.allowMemberToMember = value; touched(); }),
      note("开启（新团队默认）：成员可以直接找其他成员协助，不必经过协调者。关闭：成员只把需求写进结果，由协调者安排。"),
      limitFields,
      check("team-enabled", "启用团队", draft.enabled, value => { draft.enabled = value; paintHead(); touched(); }),
      field("团队说明", description, "显示在团队列表里；留空则显示协调者的能力说明。"),
    );
    const previewFold = el("details", "team-preview-fold"), previewSummary = el("summary", "", "注入预览");
    previewFold.append(previewSummary, previewHost);
    previewFold.addEventListener("toggle", () => { if (previewFold.open) void refreshPreview(); });
    paintPreview();
    panel.append(previewFold);
    advanced.append(panel); composeBody.append(advanced); compose.append(composeBody);
    body.replaceChildren(headHost, saveMessage, slot(isTeamItem), compose);
    renderMembers(); touched();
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
    const title = el("div", "title-line"); title.append(el("h1", "", saved ? saved.name : "新建团队"));
    if (saved) title.append(readinessBadge({ enabled: saved.enabled }, checkOf(saved)), el("span", "total-pill", "v" + saved.revision));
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

  // ---- members: a row is the Agent and its team-specific duty; rare settings stay folded.
  function memberOptions(member: TeamMember): Array<{ ref: TeamRef; label: string }> {
    const state = editing!;
    const taken = new Set(state.draft.members.filter(item => item !== member && item.ref.agentId).map(item => refKey(item.ref)));
    if (state.draft.coordinator) taken.add(refKey(state.draft.coordinator));
    const options = [
      ...agents.filter(agent => agent.kind !== "qca").map(agent => ({ ref: { ownerAccountId: ownerId, agentId: agent.agentId }, label: agent.displayName + (agent.kind === "a2a" ? "（外部 A2A）" : "") })),
      ...foreign.map(item => ({ ref: { ownerAccountId: item.ownerAccountId, agentId: item.agentId }, label: item.name + "（来自 " + item.ownerName + "）" })),
    ].filter(item => !taken.has(refKey(item.ref)));
    if (member.ref.agentId && !options.some(item => sameItemRef(item.ref, member.ref))) options.unshift({ ref: member.ref, label: nameOf(member.ref) + "（不可用）" });
    return options;
  }
  function renderMembers() {
    const state = editing; if (!state) return;
    const draft = state.draft, table = el("div", "team-member-table"), heading = el("div", "team-members-heading");
    heading.append(el("h3", "", "团队成员"), el("span", "hint", "选择 Agent，填写职责；留空继承其能力说明。"));
    const columns = el("div", "team-member-columns"); columns.setAttribute("aria-hidden", "true");
    columns.append(el("span", "", "Agent"), el("span", "", "负责什么"), el("span", "", ""));
    table.append(columns);
    draft.members.forEach((member, index) => {
      const number = String(index + 1), row = el("div", "team-member-edit"), line = el("div", "team-member-line");
      const options = memberOptions(member);
      const agent = select("team-member-agent-" + index, [["", "选择 Agent"], ...options.map(item => [refKey(item.ref), item.label] as const)], member.ref.agentId ? refKey(member.ref) : "");
      agent.setAttribute("aria-label", "成员 " + number + " Agent");
      agent.addEventListener("change", () => {
        const chosen = options.find(item => refKey(item.ref) === agent.value);
        if (agent.value && !chosen) return;
        member.ref = chosen ? { ...chosen.ref } : { ownerAccountId: "", agentId: "" };
        if (chosen && !member.role.trim()) member.role = autoRoleName(nameOf(chosen.ref), draft.members.filter(item => item !== member).map(item => item.role));
        renderMembers(); touched();
      });
      const brief = input("team-member-brief-" + index, member.brief); brief.maxLength = 1000;
      brief.setAttribute("aria-label", "成员 " + number + " 负责什么");
      brief.placeholder = member.ref.agentId ? dutySummary({ brief: "" }, capabilityOf(member.ref)) : "填写职责，留空继承 Agent 能力";
      const role = input("team-member-role-" + index, member.role); role.maxLength = 60;
      const source = note("", "hint team-duty-source");
      const paintSource = () => { source.textContent = dutySource(member) === "team" ? "来源：本队覆盖" : "来源：继承能力说明（" + (member.ref.agentId ? capabilityOf(member.ref) || CAPABILITY_MISSING_TEXT : "尚未选择 Agent") + "）"; };
      brief.addEventListener("input", () => { member.brief = brief.value; paintSource(); custom(); });
      role.addEventListener("input", () => { member.role = role.value; custom(); });
      paintSource();
      const more = el("details", "team-member-extra"), summary = el("summary", "", "更多设置");
      summary.setAttribute("aria-hidden", "true"); summary.tabIndex = -1; more.append(summary);
      const extras = el("div", "team-member-extra-body");
      const when = area("team-member-when-" + index, member.whenToCall, 2); when.maxLength = 1000;
      const outputs = area("team-member-outputs-" + index, member.expectedOutputs, 2); outputs.maxLength = 1000;
      const wait = input("team-member-wait-" + index, member.suggestedWaitSeconds === null ? "" : String(member.suggestedWaitSeconds), "number"); wait.min = "1"; wait.max = "600"; wait.step = "1";
      when.addEventListener("input", () => { member.whenToCall = when.value; touched(); });
      outputs.addEventListener("input", () => { member.expectedOutputs = outputs.value; touched(); });
      wait.addEventListener("input", () => { member.suggestedWaitSeconds = wait.value === "" ? null : Number(wait.value); touched(); });
      const ordering = el("div", "buttons");
      const up = button("上移", () => swap(index, index - 1)), down = button("下移", () => swap(index, index + 1));
      up.disabled = index === 0; down.disabled = index === draft.members.length - 1; ordering.append(up, down);
      if (member.ref.ownerAccountId === ownerId && ownLocal().some(item => item.agentId === member.ref.agentId)) ordering.append(link("管理技能", "#agents/" + encodeURIComponent(member.ref.agentId), hash => ctx.navigate(hash)));
      extras.append(field("角色名", role), source, field("调用时机", when), field("期望产出", outputs), field("建议等待（秒）", wait), ordering);
      more.append(extras);
      const actions = el("div", "team-member-actions"), remove = button("删除", () => { draft.members.splice(index, 1); renderMembers(); custom(); }, "button");
      remove.setAttribute("aria-label", "删除成员 " + number);
      const toggle = button("更多", () => { more.open = !more.open; toggle.setAttribute("aria-expanded", String(more.open)); });
      toggle.setAttribute("aria-label", "成员 " + number + " 更多设置"); toggle.setAttribute("aria-expanded", "false");
      more.id = "team-member-extra-" + index; toggle.setAttribute("aria-controls", more.id);
      more.addEventListener("toggle", () => toggle.setAttribute("aria-expanded", String(more.open)));
      actions.append(toggle, remove);
      line.append(field("成员 " + number + " Agent", agent), field("成员 " + number + " 负责什么", brief), actions);
      row.append(line, more, slot(isMember(member.ref))); table.append(row);
    });
    const add = button("添加一行", () => { draft.members.push(blankMember()); renderMembers(); touched(); });
    add.disabled = draft.members.length >= (limits?.maxMembers ?? 12);
    membersHost.replaceChildren(heading, table, add);
    paintChecks();
  }
  function swap(a: number, b: number) {
    const state = editing; if (!state) return;
    const members = state.draft.members, first = members[a], second = members[b];
    if (!first || !second) return;
    members[a] = second; members[b] = first; renderMembers(); custom();
  }

  // ---- preview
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
  // ---- actions
  async function save() {
    const state = editing; if (!state || busy) return;
    const draft = { ...state.draft, members: state.draft.members.filter(member => !blankRow(member)) };
    const incomplete = state.draft.members.findIndex(member => !blankRow(member) && (!member.ref.agentId || !member.ref.ownerAccountId));
    const problem = incomplete >= 0 ? "请选择第 " + (incomplete + 1) + " 行的 Agent，或删除该行。" : validateTeamDraft(draft, agents, ownerId, limits);
    saveMessage.textContent = problem ?? ""; conflict = false; if (reloadButton) reloadButton.hidden = true;
    if (problem) return;
    busy = true; saveMessage.textContent = "正在保存…"; touched();
    try {
      let acknowledged: string[] = [];
      let saved: TeamRecord;
      for (;;) {
        try { saved = await saveTeam(ctx.request, state.original, draft, agents, ownerId, limits, acknowledged); break; }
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
      editing = { original: saved, draft: teamDraft(saved), baseline: JSON.stringify(teamDraft(saved)), template: "custom" };
      currentId = saved.teamId; preview = null;
      if (wasNew) ctx.replaceSubviewHash?.("#teams/" + encodeURIComponent(saved.teamId));
      nameInput = null; renderEditor(); saveMessage.textContent = "已保存。";
      ensureCheck(saved);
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
