import type { FeatureContext, FeaturePage } from "../types.ts";
import { button as domButton, el, field, note, sectionHeading, select, status } from "../../ui/dom.ts";
import { isConflict, parseAgents, parseCatalog, parseRef, parseRemoved, sameRefs, type Catalog, type SkillAgent, type SkillRef } from "./model.ts";
import { clearSkillNodes as clear, createSkillPicker, type SkillPicker } from "./skill-picker.ts";
import { parseApply, refKey, type AgentSkillApplyInput } from "./picker-model.ts";

type Snapshot = { agent: SkillAgent; catalog: Catalog };
export function createExtensionsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page"), header = el("header", "page-head"), message = status(), selectorHost = el("div"), pickerHost = el("div"), content = el("div", "skill-picker-installed"), conflictHost = el("div", "skill-picker-conflict"), actions = el("div", "skill-picker-actions");
  node.dataset.design = "v2";
  const title = el("div"); title.append(el("h1", "", "扩展与 Agent Skills"), note("从授权服务器目录选择 Skill 或 Plugin。只有应用后才安装并保存下次运行使用的版本，不扩大其他权限。")); header.append(title);
  node.append(header, message, selectorHost, conflictHost, pickerHost, actions, content);
  let disposed = false, epoch = 0, listEpoch = 0, dataEpoch = 0, selecting = 0, rendered = 0, busy = false;
  let agents: SkillAgent[] = [], selected = "", agent: SkillAgent | null = null, catalog: Catalog | null = null, picker: SkillPicker | null = null;
  // Revision ownership is separate from catalog refreshes (including removal).
  let expectedRevision: number | null = null;
  const blocked = new Map<string, Snapshot | null>();
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  const valid = (token: number, id = selected) => current() && token === epoch && id === selected;
  const path = (id = selected) => "/agents/" + encodeURIComponent(id);
  function button(text: string, fn: () => void, className?: string) { const c = domButton(text, () => { if (current() && c.isConnected && !c.disabled) { try { ctx.guard(); } catch { return; } fn(); } }, className); return c; }
  const apply = button("应用 Skill 选择", () => { void applySelection(); }, "button primary");
  actions.append(apply, note("仅对未来运行生效；正在运行的对话保持原快照。")); actions.hidden = true;
  function updateControls() {
    apply.disabled = busy || !picker || picker.isBusy() || !picker.isDirty() || !picker.isValid() || blocked.has(selected) || expectedRevision === null || !catalog;
    const selector = selectorHost.querySelector("select"); if (selector) selector.disabled = busy;
    for (const control of Array.from(content.querySelectorAll<HTMLButtonElement>("button"))) control.disabled = busy || !!picker?.isDirty() || !!picker?.isBusy() || blocked.has(selected) || control.dataset.selected === "true";
  }
  function setBusy(value: boolean) { busy = value; picker?.setBusy(value); updateControls(); }
  function clearPicker() { picker?.dispose(); picker = null; clear(pickerHost); actions.hidden = true; expectedRevision = null; }
  function renderSelector() {
    clear(selectorHost); const stamp = listEpoch;
    const control = select("extensions-agent", [["", "请选择 Agent"], ...agents.map(a => [a.agentId, a.displayName + (a.kind === "qca" ? " · QCA" : a.kind === "a2a" ? " · A2A" : " · 本地")] as [string, string])], selected);
    control.addEventListener("change", () => { if (current() && control.isConnected && stamp === listEpoch) void selectAgent(control.value, control); }); selectorHost.append(field("当前 Agent", control)); updateControls();
  }
  async function leaveDraft(): Promise<boolean> {
    if (!current()) return true; if (busy) return false; if (!picker?.isDirty()) return true;
    const owner = picker, token = epoch, signature = JSON.stringify(owner.draft);
    const choice = await ctx.dialogs.ask("Skill 选择尚未应用", "离开不会安装或保存选择。可继续编辑，或放弃本次草稿。", [["stay", "继续编辑"], ["discard", "放弃并离开"]] as const, "stay");
    if (!valid(token) || picker !== owner || busy || signature !== JSON.stringify(owner.draft) || choice !== "discard") return false;
    owner.reset(catalog?.selected ?? [], catalog?.skills ?? []); return true;
  }
  async function selectAgent(id: string, control: HTMLSelectElement) {
    if (!current() || busy) { control.value = selected; return; }
    const change = ++selecting;
    if (!await leaveDraft()) { if (current() && change === selecting) control.value = selected; return; }
    if (!current() || change !== selecting || busy) return;
    selected = agents.some(a => a.agentId === id) ? id : "";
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
    agents = items; return { agent: next, catalog: result };
  }
  async function loadSelection() {
    const id = selected, token = ++epoch, read = ++dataEpoch; clearPicker(); clear(content); clear(conflictHost); agent = null; catalog = null; rendered++; updateControls();
    if (!id) { message.textContent = "请选择一个本地 Agent。"; return; }
    if (agents.find(a => a.agentId === id)?.kind !== "local") { message.textContent = "远端 Agent 不支持本地 Skill 安装、移除或选择。"; return; }
    message.textContent = "正在读取当前 Agent 的 Skills…";
    try {
      const value = await fresh(id, token, read); if (!readCurrent(token, id, read)) return;
      agent = value.agent; catalog = value.catalog; expectedRevision = agent.revision;
      picker = createSkillPicker({ request: ctx.request, guard() { ctx.guard(); if (!valid(token, id)) throw new Error("Stale picker"); }, isCurrent: () => valid(token, id) }, { agentId: id, selected: catalog.selected, installed: catalog.skills, onChange: updateControls });
      pickerHost.append(picker.node); actions.hidden = false; message.textContent = ""; renderCatalog(); showConflict(); updateControls(); await picker.load();
    } catch { if (readCurrent(token, id, read)) message.textContent = "Agent Skills 读取失败，目录和选择状态未知。"; }
  }
  function digest(value: string) { const c = el("code", "skill-picker-digest", value.slice(0, 12)); c.setAttribute("title", value); c.setAttribute("aria-label", value); c.tabIndex = 0; return c; }
  function renderCatalog() {
    clear(content); const stamp = ++rendered, token = epoch; if (!agent || !catalog) return;
    content.append(sectionHeading(agent.displayName + " · 修订 " + agent.revision), note("已安装包；已选包须先取消选择并应用，才能移除。", "skill-picker-meta"));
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
    if (!current() || busy || !picker || picker.isBusy() || !picker.isDirty() || !picker.isValid() || blocked.has(selected) || !catalog || expectedRevision === null) return;
    const owner = picker, token = epoch, id = selected, revision = expectedRevision, value = owner.value, signature = JSON.stringify(owner.draft);
    const replaceNames = [...new Set(owner.draft.sources.filter(s => catalog!.skills.some(i => i.name === s.name && i.digest !== s.digest)).map(s => s.name))];
    setBusy(true);
    try {
      if (replaceNames.length) {
        const answer = await ctx.dialogs.ask("覆盖同名 Skill 安装包", "将替换以下安装包并保存本次选择：" + replaceNames.join("、") + "。已有固定快照不会被删除；正在运行的对话不升级。", [["cancel", "取消"], ["yes", "确认覆盖并应用"]] as const, "cancel");
        if (answer !== "yes" || !valid(token, id) || picker !== owner) return;
      }
      if (!valid(token, id) || picker !== owner || signature !== JSON.stringify(owner.draft)) return;
      ctx.guard();
      const body: AgentSkillApplyInput = { expectedRevision: revision, sources: value.sources, retained: value.retained, ...(replaceNames.length ? { replaceNames } : {}) };
      const result = parseApply(await ctx.request(path(id) + "/skills/apply", { method: "POST", body }));
      if (!valid(token, id) || picker !== owner) return;
      if (result.agentId !== id || result.revision <= revision || !sameRefs(result.skills, value.skills)) throw new Error("Invalid apply result");
      owner.reset(result.skills); expectedRevision = result.revision;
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
    if (!current() || busy) return;
    if (picker?.isDirty() || blocked.size) { message.textContent = "保留当前草稿和待接受状态；请先处理后刷新。"; return; }
    const token = ++listEpoch; epoch++; selecting++; dataEpoch++; clearPicker(); agent = null; catalog = null; clear(content); clear(selectorHost); clear(conflictHost); message.textContent = "正在读取 Agents…";
    try { ctx.guard(); const items = parseAgents(await ctx.request("/agents")); if (!current() || token !== listEpoch) return; agents = items; if (!agents.some(a => a.agentId === selected)) selected = ""; renderSelector(); await loadSelection(); }
    catch { if (current() && token === listEpoch) { agents = []; selected = ""; message.textContent = "Agent 列表读取失败，当前状态未知。"; } }
  }
  return { node, refresh, isDirty: () => !!picker?.isDirty(), isBusy: () => busy || !!picker?.isBusy(), beforeLeave: leaveDraft,
    dispose() { disposed = true; epoch++; listEpoch++; dataEpoch++; selecting++; rendered++; busy = false; clearPicker(); agents = []; agent = null; catalog = null; selected = ""; blocked.clear(); clear(node); },
  };
}
