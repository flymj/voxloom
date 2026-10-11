import type { FeatureContext, FeaturePage } from "../types.ts";
import { button as domButton, el, input, note, sectionHeading, status, tableScroll } from "../../ui/dom.ts";
import { isConflict, parseAgents, parseCatalog, parseRef, parseRemoved, sameRefs, type Catalog, type SkillAgent, type SkillRef } from "./model.ts";
import { clearSkillNodes as clear, type SkillPicker } from "./skill-picker.ts";
import { createSkillTablePicker } from "./skill-table-picker.ts";
import { createSkillRoots } from "./skill-roots.ts";
import { parseApply, refKey, selectionValue, type SkillPickerState, type SkillSelectionDraft, type AgentSkillApplyInput } from "./picker-model.ts";

type Snapshot = { agent: SkillAgent; catalog: Catalog };
export function createExtensionsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page skills-page"), header = el("header", "page-head"), message = status(), summary = el("section", "skill-agent-summary"), selectorHost = el("nav", "skill-agent-list"), pickerHost = el("div"), content = el("details", "skill-picker-installed"), conflictHost = el("div", "skill-picker-conflict"), actions = el("div", "skill-picker-actions"), desk = el("div", "skill-config-desk"), editor = el("section", "skill-config-editor"), saveStatus = status();
  node.dataset.design = "v2";
  const title = el("div"); title.append(el("h1", "", "Agent Skills"), note("统一发现 Skills，为每个 Agent 独立选择。勾选自动保存，下次运行立即使用。")); header.append(title);
  selectorHost.setAttribute("aria-label", "选择 Agent"); saveStatus.className = "skill-save-status";
  editor.append(message, conflictHost, pickerHost, actions, content); desk.append(selectorHost, editor);
  let disposed = false, epoch = 0, listEpoch = 0, dataEpoch = 0, selecting = 0, rendered = 0, busy = false;
  let agents: SkillAgent[] = [], selected = "", agent: SkillAgent | null = null, catalog: Catalog | null = null, picker: SkillPicker | null = null;
  // Revision ownership is separate from catalog refreshes (including removal).
  let expectedRevision: number | null = null;
  const blocked = new Map<string, Snapshot | null>();
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  let autoSave: ReturnType<typeof setTimeout> | undefined, pendingAutoSave = false, lastSelection = "", agentQuery = "";
  function cancelAutoSave(keepPending = false) { if (autoSave !== undefined) clearTimeout(autoSave); autoSave = undefined; if (!keepPending) pendingAutoSave = false; }
  const roots = createSkillRoots(ctx, { canWrite: () => !busy && !picker?.isBusy() && !picker?.isDirty(), onSaved: async () => { await picker?.refresh(); }, onStateChange: updateControls });
  node.append(header, summary, roots.node, desk);
  const valid = (token: number, id = selected) => current() && token === epoch && id === selected;
  const path = (id = selected) => "/agents/" + encodeURIComponent(id);
  function button(text: string, fn: () => void, className?: string) { const c = domButton(text, () => { if (current() && c.isConnected && !c.disabled) { try { ctx.guard(); } catch { return; } fn(); } }, className); return c; }
  const apply = button("应用 Skill 选择", () => { void applySelection(); }, "button primary");
  actions.append(saveStatus, apply, note("勾选自动保存；正在运行的任务继续使用原配置。")); actions.hidden = true;
  function updateControls() {
    roots.updateControls();
    apply.disabled = busy || !picker || picker.isBusy() || !picker.isDirty() || !picker.isValid() || blocked.has(selected) || expectedRevision === null || !catalog;
    for (const control of Array.from(selectorHost.querySelectorAll<HTMLButtonElement>("button"))) control.disabled = busy || roots.isBusy();
    for (const control of Array.from(summary.querySelectorAll<HTMLButtonElement>("button"))) control.disabled = busy || roots.isBusy();
    for (const control of Array.from(content.querySelectorAll<HTMLButtonElement>("button"))) control.disabled = busy || !!picker?.isDirty() || !!picker?.isBusy() || blocked.has(selected) || control.dataset.selected === "true";
  }
  function setBusy(value: boolean) { busy = value; picker?.setBusy(value); updateControls(); }
  function clearPicker() { cancelAutoSave(); lastSelection = ""; saveStatus.textContent = ""; picker?.dispose(); picker = null; clear(pickerHost); actions.hidden = true; expectedRevision = null; }
  function pickerChanged(draft: SkillSelectionDraft, state: SkillPickerState) {
    updateControls(); const signature = JSON.stringify(selectionValue(draft).skills), changed = signature !== lastSelection;
    lastSelection = signature;
    if (!state.dirty) { cancelAutoSave(); if (!busy) saveStatus.textContent = "已保存 · 下次运行生效"; return; }
    // Source reads temporarily invalidate pins. Preserve a pending edit until
    // verification completes, without turning later reads into a failed-save retry.
    if (state.busy || busy) { cancelAutoSave(true); return; }
    if (!state.valid) { cancelAutoSave(); saveStatus.textContent = "尚未保存，请处理选择冲突。"; return; }
    if (blocked.has(selected)) { cancelAutoSave(); return; }
    if (changed) pendingAutoSave = true;
    if (!pendingAutoSave) return;
    cancelAutoSave(true);
    saveStatus.textContent = "等待保存…";
    const token = epoch, id = selected;
    autoSave = setTimeout(() => { autoSave = undefined; if (valid(token, id)) void applySelection(); }, 250);
  }
  function renderSummary() {
    clear(summary); summary.append(sectionHeading("Agent Skills 总览"));
    const table = el("table", "agents-table fluid skill-summary-table"), head = el("thead"), headings = el("tr"), body = el("tbody");
    for (const label of ["Agent", "数量", "已启用 Skills"]) headings.append(el("th", "", label)); head.append(headings); table.append(head, body);
    for (const item of agents) {
      const row = el("tr"), name = el("td"), skills = el("td", "skill-summary-skills");
      const choose = button(item.displayName, () => { void selectAgent(item.agentId); }, "skill-summary-agent"); choose.setAttribute("aria-label", "查看 " + item.displayName + " 的 Skills"); name.append(choose);
      if (item.kind !== "local") skills.append(note("远端管理", "skill-picker-meta"));
      else if (!item.skills.length) skills.append(note("未选择", "skill-picker-meta"));
      else for (const skill of item.skills) skills.append(el("span", "skill-summary-chip", skill.name));
      row.append(name, el("td", "mono", item.kind === "local" ? String(item.skills.length) : "—"), skills); body.append(row);
    }
    summary.append(tableScroll(table)); if (!agents.length) summary.append(note("暂无 Agent。")); updateControls();
  }
  function renderSelector() {
    clear(selectorHost); const stamp = listEpoch;
    const search = input("skill-agent-search", agentQuery, "search"); search.placeholder = "搜索 Agent"; search.setAttribute("aria-label", "搜索 Agent");
    const list = el("div", "skill-agent-choices");
    function rows() {
      clear(list);
      for (const item of agents.filter(a => (a.displayName + " " + a.agentId).toLowerCase().includes(agentQuery.toLowerCase()))) {
        const choose = button("", () => { if (stamp === listEpoch) void selectAgent(item.agentId); }, "skill-agent-choice"); choose.dataset.agentId = item.agentId; choose.setAttribute("aria-current", item.agentId === selected ? "page" : "false");
        choose.append(el("strong", "", item.displayName), el("span", "", item.kind === "local" ? item.skills.length + " Skills" : item.kind.toUpperCase() + " · 远端管理")); list.append(choose);
      }
      if (!list.childNodes.length) list.append(note("没有匹配的 Agent。")); updateControls();
    }
    search.addEventListener("input", () => { if (current() && search.isConnected && stamp === listEpoch) { agentQuery = search.value; rows(); } });
    selectorHost.append(sectionHeading("选择 Agent"), search, list); rows();
  }
  async function leaveDraft(protectRoots = true): Promise<boolean> {
    if (!current()) return true; if (busy || roots.isBusy()) return false; if (!picker?.isDirty()) return protectRoots ? roots.beforeLeave() : true;
    cancelAutoSave(); saveStatus.textContent = "尚未保存";
    const owner = picker, token = epoch, signature = JSON.stringify(owner.draft);
    const choice = await ctx.dialogs.ask("Skill 选择尚未应用", "离开不会安装或保存选择。可继续编辑，或放弃本次草稿。", [["stay", "继续编辑"], ["discard", "放弃并离开"]] as const, "stay");
    if (!valid(token) || picker !== owner || busy || signature !== JSON.stringify(owner.draft) || choice !== "discard") return false;
    owner.reset(catalog?.selected ?? [], catalog?.skills ?? []); return protectRoots ? roots.beforeLeave() : true;
  }
  async function selectAgent(id: string) {
    if (!current() || busy || roots.isBusy() || id === selected) return;
    cancelAutoSave();
    const change = ++selecting;
    if (!await leaveDraft(false)) return;
    if (!current() || change !== selecting || busy) return;
    selected = agents.some(a => a.agentId === id) ? id : "";
    renderSelector();
    for (const id of blocked.keys()) blocked.set(id, null);
    await loadSelection();
  }
  const readCurrent = (token: number, id: string, read: number) => valid(token, id) && read === dataEpoch;
  async function fresh(id: string, token: number, read: number): Promise<Snapshot> {
    ctx.guard(); if (!readCurrent(token, id, read)) throw new Error("Stale Agent");
    const items = parseAgents(await ctx.request("/agents")); if (!readCurrent(token, id, read)) throw new Error("Stale Agent");
    const next = items.find(a => a.agentId === id); if (!next || next.kind !== "local") throw new Error("Unsupported Agent");
    ctx.guard(); const result = parseCatalog(await ctx.request(path(id) + "/skills")); if (!readCurrent(token, id, read)) throw new Error("Stale catalog");
    if (!sameRefs(next.skills, result.selected)) throw new Error("Inconsistent selection");
    agents = items; renderSummary(); renderSelector(); return { agent: next, catalog: result };
  }
  async function loadSelection() {
    const id = selected, token = ++epoch, read = ++dataEpoch; clearPicker(); clear(content); clear(conflictHost); agent = null; catalog = null; rendered++; updateControls();
    if (!id) { message.textContent = "请选择一个本地 Agent。"; return; }
    if (agents.find(a => a.agentId === id)?.kind !== "local") { message.textContent = "远端 Agent 不支持本地 Skill 安装、移除或选择。"; return; }
    message.textContent = "正在读取当前 Agent 的 Skills…";
    try {
      const value = await fresh(id, token, read); if (!readCurrent(token, id, read)) return;
      agent = value.agent; catalog = value.catalog; expectedRevision = agent.revision;
      picker = createSkillTablePicker({ request: ctx.request, guard() { ctx.guard(); if (!valid(token, id)) throw new Error("Stale picker"); }, isCurrent: () => valid(token, id) }, { agentId: id, selected: catalog.selected, installed: catalog.skills, onChange: pickerChanged });
      pickerHost.append(picker.node); actions.hidden = false; message.textContent = ""; renderCatalog(); showConflict(); updateControls(); await picker.load();
    } catch { if (readCurrent(token, id, read)) message.textContent = "Agent Skills 读取失败，目录和选择状态未知。"; }
  }
  function digest(value: string) { const c = el("code", "skill-picker-digest", value.slice(0, 12)); c.setAttribute("title", value); c.setAttribute("aria-label", value); c.tabIndex = 0; return c; }
  function renderCatalog() {
    clear(content); const stamp = ++rendered, token = epoch; if (!agent || !catalog) return;
    content.append(el("summary", "", agent.displayName + " · 修订 " + agent.revision + " · 已安装包管理"), note("已安装包；已选包须先取消选择并保存，才能移除。", "skill-picker-meta"));
    if (!catalog.skills.length) content.append(note("当前没有已安装 Skill。", "skill-picker-meta"));
    for (const skill of catalog.skills) {
      const chosen = catalog.selected.some(s => s.name === skill.name), row = el("div", "skill-picker-selection"), copy = el("div", "skill-picker-copy"), title = el("div", "skill-picker-row-title"); title.append(el("strong", "", skill.name), digest(skill.digest)); copy.append(title, note(skill.description, "skill-picker-description"));
      const exact = catalog.selected.some(s => refKey(s) === refKey(skill)); copy.append(note(exact ? "当前已选择" : "已安装但未选择", "skill-picker-meta"));
      const remove = button("移除 " + skill.name, () => { if (valid(token) && stamp === rendered) void removeSkill(skill.name, token); }); remove.dataset.selected = String(chosen); row.append(copy, remove); content.append(row);
    }
    updateControls();
  }
  function showConflict() {
    clear(conflictHost); if (!blocked.has(selected)) { updateControls(); return; }
    const id = selected, token = epoch, latest = blocked.get(id);
    conflictHost.append(note("Agent 版本冲突或状态未知。草稿已保留；读取并明确接受最新版本后，才能再次应用。", "skill-picker-invalid"), button("读取最新版本", () => { if (valid(token, id)) void readLatest(id, token); }));
    if (latest) {
      conflictHost.append(note(latest.agent.displayName + " · 修订 " + latest.agent.revision), ...latest.agent.skills.map(s => { const row = el("div", "skill-picker-row-title"); row.append(el("span", "", s.name), digest(s.digest)); return row; }), button("接受最新版本", () => {
        if (!valid(token, id) || busy || blocked.get(id) !== latest) return;
        expectedRevision = latest.agent.revision; agent = latest.agent; catalog = latest.catalog; picker?.acceptBaseline(catalog.selected, catalog.skills); blocked.delete(id); showConflict(); renderCatalog(); message.textContent = "已接受最新修订。选择草稿未改变；核对后再次应用。";
      }));
    }
    updateControls();
  }
  async function readLatest(id: string, token: number) {
    if (!valid(token, id) || busy) return; setBusy(true); const read = ++dataEpoch;
    try { const latest = await fresh(id, token, read); if (readCurrent(token, id, read)) { blocked.set(id, latest); showConflict(); } }
    catch { if (readCurrent(token, id, read)) message.textContent = "最新版本读取失败；继续保留草稿并阻止写入。"; }
    finally { if (valid(token, id)) setBusy(false); }
  }
  const errorCode = (cause: unknown) => cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string" ? cause.code : "";
  function failureText(cause: unknown): string {
    const code = errorCode(cause), texts: Record<string, string> = { source_changed: "来源摘要已变化，请刷新来源并明确选择版本。", skill_conflict: "存在同名不同摘要，请只保留一个版本。", overwrite_required: "安装包已变化，请核对最新安装状态，再确认覆盖。", inspection_limit: "检查范围超过限制，请减少所选包或缩小目录。", revision_conflict: "Agent 版本冲突，请读取并接受最新版本。" };
    return (texts[code] ?? "应用未完成。请核对已安装状态后重试；不会自动重试。") + " 草稿已保留。";
  }
  function errorInstalled(cause: unknown): SkillRef[] {
    const details = cause && typeof cause === "object" && "details" in cause ? cause.details : cause;
    try { if (details && typeof details === "object" && "installedUnselected" in details && Array.isArray(details.installedUnselected) && details.installedUnselected.length <= 64) return details.installedUnselected.map(parseRef); } catch { /* Do not trust malformed error metadata. */ } return [];
  }
  async function applySelection() {
    cancelAutoSave();
    if (!current() || busy || roots.isBusy() || !picker || picker.isBusy() || !picker.isDirty() || !picker.isValid() || blocked.has(selected) || !catalog || expectedRevision === null) return;
    const owner = picker, token = epoch, id = selected, revision = expectedRevision, value = owner.value, signature = JSON.stringify(owner.draft);
    const replaceNames = [...new Set(owner.draft.sources.filter(s => catalog!.skills.some(i => i.name === s.name && i.digest !== s.digest)).map(s => s.name))];
    saveStatus.textContent = "正在保存…"; setBusy(true);
    try {
      if (replaceNames.length) {
        const answer = await ctx.dialogs.ask("覆盖同名 Skill 安装包", "将替换以下安装包并保存本次选择：" + replaceNames.join("、") + "。已有固定快照不会被删除；正在运行的对话不升级。", [["cancel", "取消"], ["yes", "确认覆盖并应用"]] as const, "cancel");
        if (answer !== "yes" || !valid(token, id) || picker !== owner) { if (valid(token, id)) saveStatus.textContent = "尚未保存，可继续修改或重新应用。"; return; }
      }
      if (!valid(token, id) || picker !== owner || signature !== JSON.stringify(owner.draft)) return;
      ctx.guard();
      const body: AgentSkillApplyInput = { expectedRevision: revision, sources: value.sources, retained: value.retained, ...(replaceNames.length ? { replaceNames } : {}) };
      const result = parseApply(await ctx.request(path(id) + "/skills/apply", { method: "POST", body }));
      if (!valid(token, id) || picker !== owner) return;
      if (result.agentId !== id || result.revision <= revision || !sameRefs(result.skills, value.skills)) throw new Error("Invalid apply result");
      owner.reset(result.skills); expectedRevision = result.revision;
      agents = agents.map(item => item.agentId === id ? { ...item, skills: result.skills, revision: result.revision } : item); renderSummary(); renderSelector(); saveStatus.textContent = "已保存 · 下次运行生效";
      const read = ++dataEpoch;
      try {
        const latest = await fresh(id, token, read); if (!readCurrent(token, id, read)) return;
        agent = latest.agent; catalog = latest.catalog;
        // Another editor may already have changed the just-saved revision.
        if (latest.agent.revision !== result.revision || !sameRefs(latest.catalog.selected, result.skills)) { blocked.set(id, null); showConflict(); }
        owner.updateInstalled(catalog.skills); renderCatalog(); message.textContent = "Skill 选择已应用；仅对未来运行生效。"; ctx.notify("Skill 选择已应用。");
      } catch { if (valid(token, id)) { catalog = null; clear(content); blocked.set(id, null); showConflict(); message.textContent = "选择已保存，但最新目录读取失败。请读取并核对最新版本，不要重复应用。"; } }
    } catch (cause) {
      if (!valid(token, id) || picker !== owner) return;
      const code = errorCode(cause), text = failureText(cause), installed = errorInstalled(cause);
      if (isConflict(cause) && !["source_changed", "skill_conflict", "overwrite_required"].includes(code)) blocked.set(id, null);
      message.textContent = text + (installed.length ? " 已安装但未选择：" + installed.map(s => s.name + " · " + s.digest.slice(0, 12)).join("、") : "");
      saveStatus.textContent = "保存失败 · 修改已保留";
      const read = ++dataEpoch;
      try {
        const latest = await fresh(id, token, read); if (!readCurrent(token, id, read)) return;
        agent = latest.agent; catalog = latest.catalog; if (agent.revision !== revision) blocked.set(id, null);
        owner.updateInstalled(catalog.skills); renderCatalog();
      } catch { if (valid(token, id)) { catalog = null; clear(content); blocked.set(id, null); message.textContent += " 安装状态读取失败，暂时阻止写入。"; } }
      if (valid(token, id)) showConflict();
    } finally { if (valid(token, id) && picker === owner) setBusy(false); }
  }
  async function removeSkill(name: string, token: number) {
    if (!valid(token) || busy || !agent || !catalog || !picker || picker.isBusy() || picker.isDirty() || blocked.has(selected) || catalog.selected.some(s => s.name === name)) return;
    const id = selected, owner = picker, signature = JSON.stringify(owner.draft); setBusy(true);
    try {
      const answer = await ctx.dialogs.ask("移除 Skill", "从 " + agent.displayName + " 移除 " + name + "？仅移除当前安装包，固定快照继续保留。", [["cancel", "取消"], ["yes", "确认移除"]] as const, "cancel");
      if (answer !== "yes" || !valid(token, id) || picker !== owner || signature !== JSON.stringify(owner.draft)) return;
      ctx.guard(); parseRemoved(await ctx.request(path(id) + "/skills/" + encodeURIComponent(name), { method: "DELETE" })); if (!valid(token, id)) return;
      const read = ++dataEpoch, latest = await fresh(id, token, read); if (!readCurrent(token, id, read)) return;
      agent = latest.agent; catalog = latest.catalog; owner.updateInstalled(catalog.skills); renderCatalog();
    } catch { if (valid(token, id)) message.textContent = "移除未完成。请确认已取消选择并应用；不会自动取消选择。"; }
    finally { if (valid(token, id)) setBusy(false); }
  }
  async function refresh() {
    if (!current() || busy || roots.isBusy()) return;
    if (picker?.isDirty() || blocked.size) { message.textContent = "保留当前草稿和待接受状态；请先处理后刷新。"; return; }
    const token = ++listEpoch; epoch++; selecting++; dataEpoch++; clearPicker(); agent = null; catalog = null; clear(content); clear(selectorHost); clear(conflictHost); message.textContent = "正在读取 Agents…";
    try { ctx.guard(); const [raw] = await Promise.all([ctx.request("/agents"), roots.load()]); const items = parseAgents(raw); if (!current() || token !== listEpoch) return; agents = items; if (!agents.some(a => a.agentId === selected)) selected = ""; renderSummary(); renderSelector(); await loadSelection(); }
    catch { if (current() && token === listEpoch) { agents = []; selected = ""; clear(summary); message.textContent = "Agent 列表读取失败，当前状态未知。"; } }
  }
  return { node, refresh, isDirty: () => !!picker?.isDirty() || roots.isDirty(), isBusy: () => busy || !!picker?.isBusy() || roots.isBusy(), beforeLeave: leaveDraft,
    dispose() { disposed = true; epoch++; listEpoch++; dataEpoch++; selecting++; rendered++; busy = false; clearPicker(); roots.dispose(); agents = []; agent = null; catalog = null; selected = ""; blocked.clear(); clear(node); },
  };
}
