import type { FeatureContext, FeaturePage } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import { button as domButton, el, field, note, sectionHeading, select, status } from "../../ui/dom.ts";
import { createFeatureForm, type FormField } from "../../ui/feature-form.ts";
import { isConflict, parseAgent, parseAgents, parseCatalog, parseInstalled, parseRemoved, sameRefs, validSource, type Catalog, type SkillAgent } from "./model.ts";

type Form = ReturnType<typeof createFeatureForm>;
export function createExtensionsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page"), header = el("header", "page-head"), message = status(), selectorHost = el("div"), content = el("div", "object-list"), editorHost = el("div"), installHost = el("div"), conflictHost = el("div");
  node.dataset.design = "v2";
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "扩展与 Agent Skills"));
  titleWrap.append(titleLine, note("管理当前 Agent 的本地 Skills。安装不自动启用，不授予工作区或其他额外权限；启用版本须单独保存。"));
  header.append(titleWrap);
  node.append(header, note("插件中心与自主成长尚未接入安装服务，本页不提供虚假安装操作。"), message, selectorHost, content, conflictHost, editorHost, installHost);
  let disposed = false, epoch = 0, listEpoch = 0, dataEpoch = 0, selecting = 0, rendered = 0, busy = false;
  let agents: SkillAgent[] = [], selected = "", agent: SkillAgent | null = null, catalog: Catalog | null = null;
  let editor: Form | null = null, installer: Form | null = null, editing: SkillAgent | null = null;
  const blocked = new Map<string, { agent: SkillAgent; catalog: Catalog } | null>();
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  function button(text: string, action: () => void) { const control = domButton(text, () => { if (current() && control.isConnected) action(); }); return control; }
  function clear(container: HTMLElement) { for (const child of Array.from(container.querySelectorAll("*")).reverse()) { if ("value" in child) (child as HTMLInputElement).value = ""; child.textContent = ""; } container.replaceChildren(); }
  const valid = (token: number, id = selected) => current() && token === epoch && id === selected;
  const error = (text = "操作未完成，请核对账号授权路径和 Skill 包后重试。") => new ApiError(400, "skills_failed", text);
  const path = (id = selected) => "/agents/" + encodeURIComponent(id);
  let mutation: symbol | null = null;
  const locked = () => busy || mutation !== null;
  function startMutation(): symbol { if (locked()) throw error("另一项操作尚未完成，请等待状态刷新。"); const owner = Symbol("skill mutation"); mutation = owner; return owner; }
  function finishMutation(owner: symbol | null) { if (owner !== null && mutation === owner) mutation = null; }
  function scoped(token: number): FeatureContext { return { ...ctx, isCurrent: current, guard() { ctx.guard(); if (!valid(token)) throw error(); }, async request(url, options) { ctx.guard(); if (!valid(token)) throw error(); const result = await ctx.request(url, options); if (!valid(token)) throw error(); return result; } }; }
  function clearEditor() { editor?.dispose(); editor = null; editing = null; clear(editorHost); }
  function clearForms() { clearEditor(); installer?.dispose(); installer = null; clear(installHost); }
  function renderSelector() {
    clear(selectorHost); const token = listEpoch;
    const control = select("extensions-agent", [["", "请选择 Agent"], ...agents.map(item => [item.agentId, item.displayName + (item.kind === "qca" ? " · QCA" : " · 本地")] as [string, string])], selected);
    control.addEventListener("change", () => { if (current() && token === listEpoch) void selectAgent(control.value, control); }); selectorHost.append(field("当前 Agent", control));
  }
  async function leaveInstaller(): Promise<boolean> {
    const owner = installer, token = epoch;
    if (!current() || owner?.isBusy()) return false;
    if (!owner?.isDirty()) return true;
    const snapshot = () => JSON.stringify(Array.from(owner.node.querySelectorAll<HTMLInputElement>("input,select,textarea")).map(control => [control.value, control.checked]));
    const captured = snapshot();
    const decision = await ctx.dialogs.ask("安装尚未执行", "离开不会安装 Skill。请选择继续编辑，或放弃安装输入后离开。", [["stay", "继续编辑"], ["discard", "放弃并离开"]] as const, "stay");
    if (!valid(token) || installer !== owner || owner.isBusy() || snapshot() !== captured || decision !== "discard") return false;
    createInstaller(token); return true;
  }
  async function leaveForms(): Promise<boolean> {
    const token = epoch;
    if (editor && !await editor.beforeLeave()) return false;
    return valid(token) ? leaveInstaller() : false;
  }
  async function selectAgent(id: string, control: HTMLSelectElement) {
    if (!current() || locked() || editor?.isBusy() || installer?.isBusy()) { control.value = selected; return; }
    const change = ++selecting;
    if (!await leaveForms()) { if (current() && change === selecting) control.value = selected; return; }
    if (!current() || change !== selecting) return;
    selected = agents.some(item => item.agentId === id) ? id : ""; epoch++; rendered++; clearForms(); clear(content); clear(conflictHost); catalog = null; agent = null;
    for (const id of blocked.keys()) blocked.set(id, null);
    await loadSelection();
  }
  const readCurrent = (token: number, id: string, read: number) => valid(token, id) && read === dataEpoch;
  async function fresh(id: string, token: number, read: number): Promise<{ agent: SkillAgent; catalog: Catalog }> {
    ctx.guard(); if (!readCurrent(token, id, read)) throw error();
    const rawAgents = await ctx.request("/agents"); if (!readCurrent(token, id, read)) throw error();
    const items = parseAgents(rawAgents), next = items.find(item => item.agentId === id);
    if (!next || next.kind !== "local") throw error("该 Agent 不再支持本地 Skills。");
    ctx.guard(); const rawCatalog = await ctx.request(path(id) + "/skills"); if (!readCurrent(token, id, read)) throw error();
    const result = parseCatalog(rawCatalog);
    if (!sameRefs(next.skills, result.selected)) throw error("Agent 与目录版本已变化，请重新读取。");
    agents = items; return { agent: next, catalog: result };
  }
  async function loadSelection() {
    const id = selected, token = ++epoch, read = ++dataEpoch; clearForms(); clear(content); clear(conflictHost); catalog = null; agent = null; rendered++;
    if (!id) { message.textContent = "请选择一个本地 Agent。"; return; }
    if (agents.find(item => item.agentId === id)?.kind === "qca") { message.textContent = "QCA Agent 不支持本地 Skill 安装、移除或选择。"; return; }
    message.textContent = "正在读取当前 Agent 的 Skills…";
    try { const value = await fresh(id, token, read); if (!readCurrent(token, id, read)) return; agent = value.agent; catalog = value.catalog; message.textContent = ""; renderCatalog(); createInstaller(token); showConflict(); }
    catch { if (readCurrent(token, id, read)) message.textContent = "Agent Skills 读取失败，目录和选择状态未知。"; }
  }
  // Refresh same-Agent data without invalidating the independent installer owner.
  async function refreshAgentData(token: number, id: string) {
    const read = ++dataEpoch;
    try {
      const value = await fresh(id, token, read); if (!readCurrent(token, id, read)) return;
      agent = value.agent; catalog = value.catalog; renderCatalog(); showConflict();
    } catch {
      if (readCurrent(token, id, read)) { agent = null; catalog = null; clear(content); rendered++; message.textContent = "Agent Skills 读取失败，目录和选择状态未知；安装输入已保留。"; }
    }
  }
  function renderCatalog() {
    clear(content); const stamp = ++rendered, token = epoch; if (!agent || !catalog) return;
    const agentHead = sectionHeading(agent.displayName + " · 修订 " + agent.revision); agentHead.append(button("编辑启用版本", () => { if (valid(token) && stamp === rendered) void openEditor(); })); content.append(agentHead);
    if (!catalog.skills.length) content.append(note("当前没有已安装 Skill。"));
    for (const skill of catalog.skills) {
      const chosen = catalog.selected.find(item => item.name === skill.name);
      const card = el("article", "panel"); card.append(el("h3", "", skill.name), note(skill.description), note("已安装摘要：" + skill.digest), note(chosen ? "已选择摘要：" + chosen.digest : "未启用"));
      const remove = button("移除 " + skill.name, () => { if (valid(token) && stamp === rendered && !chosen) void removeSkill(skill.name, token); }); remove.disabled = !!chosen;
      card.append(remove); if (chosen) card.append(note("须先取消 Agent 的启用选择并保存，才能移除；不会自动代为取消。")); content.append(card);
    }
    for (const chosen of catalog.selected.filter(item => !catalog!.skills.some(skill => skill.name === item.name))) content.append(note(chosen.name + " · 保留已选快照 " + chosen.digest));
  }
  function createInstaller(token: number) {
    installer?.dispose(); clear(installHost); if (!agent || agent.kind !== "local") return;
    const id = selected; let completion: symbol | null = null;
    installer = createFeatureForm(scoped(token), { id: "skills-install", title: "安装到 " + agent.displayName, saveLabel: "安装 Skill", fields: [
      { key: "source", label: "来源本地目录", required: true, hint: "当前 Console API 仅接入账号授权项目目录中含 SKILL.md 的现存本地目录。HTTPS/SSH Git resolver 尚未接入此入口，不接受 URL、压缩包或市场标识。最终路径由服务端校验。" },
      { key: "name", label: "安装名称（可选）", hint: "留空使用包名称；小写 kebab-case，最多 128 字符。" },
      { key: "force", label: "覆盖同名安装包", kind: "checkbox", hint: "覆盖需另行确认；已有固定摘要不自动升级。" },
    ], validate(values) {
      if (locked()) return "另一项操作尚未完成，请等待状态刷新。";
      const name = String(values.name).trim(); if (name && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) || name.length > 128)) return "名称须为小写 kebab-case，最多 128 字符。";
      return validSource(String(values.source).trim()) ? null : "当前入口仅接受账号授权范围内的绝对本地目录。";
    }, async submit(values, context) {
      if (!valid(token, id) || agent?.kind !== "local" || blocked.has(id)) throw error("请先处理 Agent 版本冲突。");
      if (editor && !await editor.beforeLeave()) throw error("请先处理启用版本草稿。");
      if (!valid(token, id) || agent?.kind !== "local" || blocked.has(id)) throw error("请重新读取 Agent 后重试安装。");
      clearEditor();
      if (values.force === true) {
        const yes = await ctx.dialogs.ask("覆盖同名 Skill", "仅替换 " + agent!.displayName + " 的同名安装包；不会升级已选摘要或自动启用。", [["cancel", "取消"], ["yes", "确认覆盖"]] as const, "cancel");
        if (yes !== "yes" || !valid(token, id)) throw error("安装已取消。");
      }
      context.guard(); completion = startMutation();
      try { parseInstalled(await context.request(path(id) + "/skills", { method: "POST", body: { source: String(values.source).trim(), ...(String(values.name).trim() ? { name: String(values.name).trim() } : {}), force: values.force === true } })); }
      catch { finishMutation(completion); completion = null; throw error(); }
    }, async onSaved() {
      try { if (valid(token, id)) { ctx.notify("Skill 已安装；未自动启用或扩大权限。请单独选择版本并保存。"); createInstaller(token); await refreshAgentData(token, id); } }
      finally { finishMutation(completion); completion = null; }
    } }); installHost.append(installer.node);
  }
  async function openEditor() {
    if (!current() || locked() || installer?.isBusy() || blocked.has(selected)) return;
    if (editor && !await editor.beforeLeave()) return;
    const token = epoch, id = selected, read = ++dataEpoch; busy = true;
    try {
      const value = await fresh(id, token, read); if (!readCurrent(token, id, read)) return;
      agent = value.agent; catalog = value.catalog; editing = value.agent; editor?.dispose(); clear(editorHost); renderCatalog();
      const names = [...new Set([...catalog.skills.map(item => item.name), ...catalog.selected.map(item => item.name)])].sort();
      const fields: FormField[] = names.map(name => {
        const installed = catalog!.skills.find(item => item.name === name), chosen = catalog!.selected.find(item => item.name === name);
        const options: Array<[string, string]> = [["", "不启用"]]; if (installed) options.push([installed.digest, "启用已安装版本 · " + installed.digest]); if (chosen && chosen.digest !== installed?.digest) options.push([chosen.digest, "保持已选版本 · " + chosen.digest]);
        return { key: name, label: name, kind: "select", options, hint: installed?.description ?? "保留已有快照" };
      });
      let completion: symbol | null = null;
      editor = createFeatureForm(scoped(token), { id: "skills-select", title: "选择启用版本 · " + agent.displayName, saveLabel: "保存启用版本", fields, initial: Object.fromEntries(names.map(name => [name, catalog!.selected.find(item => item.name === name)?.digest ?? ""])),
      validate(values) { if (locked()) return "另一项操作尚未完成，请等待状态刷新。"; if (blocked.has(id)) return "请先读取并接受最新版本；选择草稿已保留。"; if (editing?.kind !== "local") return "该 Agent 不支持本地 Skills。"; const refs = names.filter(name => values[name]); if (refs.length > 64) return "最多启用 64 个 Skill。"; return names.some(name => !fields.find(item => item.key === name)!.options!.some(([digest]) => digest === values[name])) ? "请选择已列出的版本。" : null; },
      async submit(values, context) {
        const skills = names.filter(name => values[name]).map(name => ({ name, digest: String(values[name]) }));
        completion = startMutation();
        try { const result = parseAgent(await context.request(path(id), { method: "PATCH", body: { expectedRevision: editing!.revision, skills } })); if (result.agentId !== id || !sameRefs(result.skills, skills)) throw error(); }
        catch (cause) { finishMutation(completion); completion = null; if (valid(token, id) && isConflict(cause)) { blocked.set(id, null); showConflict(); } throw error(isConflict(cause) ? "版本冲突；草稿已保留，须读取并接受最新 Agent 后重试。" : undefined); }
      }, async onSaved() {
        try { if (valid(token, id)) { clearEditor(); await refreshAgentData(token, id); } }
        finally { finishMutation(completion); completion = null; }
      } }); editorHost.append(editor.node);
    } catch { if (readCurrent(token, id, read)) message.textContent = "最新 Agent 或 Skill 目录读取失败，未打开过期编辑器。"; } finally { if (readCurrent(token, id, read)) busy = false; }
  }
  function showConflict() {
    clear(conflictHost); if (!blocked.has(selected)) return;
    const token = epoch, id = selected, latest = blocked.get(id);
    conflictHost.append(note("Agent 版本冲突。普通刷新、重新选择不会接受新版本。"), button("读取最新版本", () => { if (valid(token, id)) void readLatest(id, token); }));
    if (latest) conflictHost.append(note(latest.agent.displayName + " · 修订 " + latest.agent.revision), ...latest.agent.skills.map(item => note(item.name + " · " + item.digest)), button("接受最新版本", () => {
      if (!valid(token, id) || locked() || blocked.get(id) !== latest) return;
      editing = latest.agent; agent = latest.agent; catalog = latest.catalog; blocked.delete(id); showConflict(); renderCatalog();
    }));
  }
  async function readLatest(id: string, token: number) {
    if (!valid(token, id) || locked()) return; busy = true; const read = ++dataEpoch;
    try { const latest = await fresh(id, token, read); if (!readCurrent(token, id, read)) return; blocked.set(id, latest); showConflict(); }
    catch { if (readCurrent(token, id, read)) message.textContent = "最新版本读取失败；继续保留草稿并阻止写入。"; } finally { if (readCurrent(token, id, read)) busy = false; }
  }
  async function removeSkill(name: string, token: number) {
    if (!valid(token) || locked() || editor?.isBusy() || installer?.isBusy() || editor?.isDirty() || installer?.isDirty() || blocked.has(selected) || catalog?.selected.some(item => item.name === name)) return;
    const id = selected, completion = startMutation(), oldEditor = editor, oldInstaller = installer;
    const owners = [editor, installer].filter((form): form is Form => form !== null);
    const snapshot = () => JSON.stringify(owners.map(form => Array.from(form.node.querySelectorAll<HTMLInputElement>("input,select,textarea")).map(control => [control.value, control.checked])));
    const captured = snapshot();
    const fields = owners.map(form => form.node.querySelector("fieldset")).filter((field): field is HTMLFieldSetElement => field !== null);
    const disabled = fields.map(field => field.disabled); for (const field of fields) field.disabled = true;
    try {
      const yes = await ctx.dialogs.ask("移除 Skill", "从 " + agent!.displayName + " 移除 " + name + "？仅移除当前安装包，已固定快照继续保留。", [["cancel", "取消"], ["yes", "确认移除"]] as const, "cancel");
      if (yes !== "yes" || !valid(token, id)) return;
      if (editor !== oldEditor || installer !== oldInstaller || snapshot() !== captured || owners.some(form => form.isDirty() || form.isBusy())) { message.textContent = "输入已变化，未移除 Skill；请先处理草稿。"; return; }
      ctx.guard(); parseRemoved(await ctx.request(path(id) + "/skills/" + encodeURIComponent(name), { method: "DELETE" })); if (!valid(token, id)) return;
      // Keep both owners and the editor's original CAS revision, including any late draft.
      await refreshAgentData(token, id);
    } catch { if (valid(token, id)) message.textContent = "移除未完成。请确认该 Skill 已取消选择并保存；不会自动取消选择。"; }
    finally {
      finishMutation(completion);
      if (valid(token, id)) fields.forEach((field, index) => { if (field.isConnected) field.disabled = disabled[index]!; });
    }
  }
  async function refresh() {
    if (!current() || locked() || editor?.isBusy() || installer?.isBusy()) return;
    if (editor?.isDirty() || installer?.isDirty() || blocked.size) { message.textContent = "保留当前草稿和待接受状态；请先处理后刷新。"; return; }
    const token = ++listEpoch; epoch++; rendered++; clearForms(); agent = null; catalog = null; clear(content); clear(selectorHost); clear(conflictHost); message.textContent = "正在读取 Agents…";
    try { ctx.guard(); const items = parseAgents(await ctx.request("/agents")); if (!current() || token !== listEpoch) return; agents = items; if (!agents.some(item => item.agentId === selected)) selected = ""; renderSelector(); await loadSelection(); }
    catch { if (current() && token === listEpoch) { agents = []; selected = ""; message.textContent = "Agent 列表读取失败，当前状态未知。"; } }
  }
  return { node, refresh, isDirty: () => !!(editor?.isDirty() || installer?.isDirty()), isBusy: () => locked() || !!(editor?.isBusy() || installer?.isBusy()),
    async beforeLeave() { if (!current()) return true; if (locked()) return false; return leaveForms(); },
    dispose() { disposed = true; epoch++; listEpoch++; dataEpoch++; rendered++; selecting++; mutation = null; busy = false; clearForms(); agents = []; agent = null; catalog = null; selected = ""; blocked.clear(); clear(node); },
  };
}
