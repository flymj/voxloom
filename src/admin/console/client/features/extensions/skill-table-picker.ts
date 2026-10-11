import { button, el, field, input, note, status } from "../../ui/dom.ts";
import { sameRefs, type Skill, type SkillRef } from "./model.ts";
import { covers, parseRoots, parseScan, refKey, selectionIssues, selectionValue, type SkillCatalogRoot, type SkillCatalogScanResult, type SkillPickerState, type SkillSelectionDraft, type ValidSkillEntry } from "./picker-model.ts";
import { clearSkillNodes, type SkillPicker, type SkillPickerContext, type SkillPickerOptions } from "./skill-picker.ts";

interface CatalogRow { skill: Skill; owned?: "installed" | "snapshot"; sources: ValidSkillEntry[] }
let instance = 0;

/** A compact, read-only catalog. The host owns saving the selection. */
export function createSkillTablePicker(ctx: SkillPickerContext, options: SkillPickerOptions): SkillPicker {
  const prefix = "skill-table-" + ++instance, base = "/agents/" + encodeURIComponent(options.agentId) + "/skill-sources";
  const node = el("section", "skill-picker skill-table-picker"), toolbar = el("div", "skill-table-toolbar"), message = status(), rootStatus = el("div", "skill-table-roots");
  const search = input(prefix + "-search", "", "search"), source = el("select"), scroll = el("div", "skill-table-scroll"), table = el("table", "skill-table"), body = el("tbody"), footer = el("div", "skill-table-footer");
  source.id = prefix + "-source"; source.setAttribute("aria-label", "筛选 Skill 来源"); search.setAttribute("aria-label", "搜索 Skills"); search.placeholder = "搜索名称、描述或来源";
  const refreshButton = action("刷新来源", () => { void refresh(); });
  toolbar.append(field("搜索 Skills", search), field("来源", source), refreshButton);
  const head = el("thead"), headings = el("tr");
  for (const title of ["选择", "Skill", "描述", "来源"]) { const cell = el("th", "", title); cell.setAttribute("scope", "col"); headings.append(cell); }
  head.append(headings); table.append(head, body); scroll.append(table); node.append(toolbar, message, rootStatus, scroll, footer);
  table.setAttribute("aria-label", "可用 Skills"); scroll.tabIndex = 0;
  let disposed = false, generation = 0, loading = false, externalBusy = false, failure = "";
  let roots: SkillCatalogRoot[] = [], scans = new Map<string, SkillCatalogScanResult>(), errors = new Map<string, string>();
  let installed: Skill[] = (options.installed ?? []).map(copySkill), snapshots: Skill[] = [], initial: SkillRef[] = [];
  let draft: SkillSelectionDraft = { retained: [], sources: [] };
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  const busy = () => loading || externalBusy;
  const snapshot = (): SkillSelectionDraft => structuredClone(draft);
  const dirty = () => !sameRefs(initial, selectionValue(draft).skills);
  const state = (): SkillPickerState => { const issues = selectionIssues(draft); return { dirty: dirty(), busy: busy(), valid: !issues.length, issues }; };
  const notify = () => { if (current()) options.onChange?.(snapshot(), state()); };
  const live = (token: number) => current() && token === generation;
  const chosen = (ref: SkillRef) => selectionValue(draft).skills.some(item => refKey(item) === refKey(ref));
  function copySkill(skill: Skill): Skill { return { name: skill.name, digest: skill.digest, description: skill.description }; }
  function allowed(control: HTMLElement) { if (!current() || !control.isConnected || externalBusy) return false; try { ctx.guard(); return true; } catch { return false; } }
  function action(label: string, fn: () => void) { const control = button(label, () => { if (allowed(control) && !control.disabled && !loading) fn(); }, "button small"); return control; }
  function digest(value: string) { const code = el("code", "skill-picker-digest", value.slice(0, 12)); code.setAttribute("title", value); code.setAttribute("aria-label", value); code.tabIndex = 0; return code; }
  function remove(ref: SkillRef) { draft.retained = draft.retained.filter(item => refKey(item) !== refKey(ref)); draft.sources = draft.sources.filter(item => refKey(item) !== refKey(ref)); }
  function addSource(entry: ValidSkillEntry) {
    if (!chosen(entry)) draft.sources.push({ kind: "source", ...copySkill(entry), rootId: entry.rootId, relativePath: entry.relativePath, ...(entry.plugin ? { plugin: { ...entry.plugin } } : {}), sourceState: "current" });
  }
  function changed() { renderRows(); renderFooter(); notify(); }
  function restoreFocus(id: string | undefined, host: HTMLElement) { if (id) Array.from(host.querySelectorAll<HTMLElement>("input,button,code")).find(control => control.id === id)?.focus(); }
  function rows(): CatalogRow[] {
    const all = new Map<string, CatalogRow>();
    for (const skill of installed) all.set(refKey(skill), { skill, owned: "installed", sources: [] });
    for (const skill of [...snapshots, ...draft.retained]) if (!all.has(refKey(skill))) all.set(refKey(skill), { skill, owned: "snapshot", sources: [] });
    for (const result of scans.values()) for (const skill of result.entries) if (skill.status === "valid") {
      let row = all.get(refKey(skill)); if (!row) { row = { skill, sources: [] }; all.set(refKey(skill), row); } row.sources.push(skill);
    }
    return [...all.values()];
  }
  const rootLabel = (id: string) => roots.find(root => root.id === id)?.label ?? id;
  function sourceText(row: CatalogRow) { return [row.owned === "installed" ? "已安装" : row.owned ? "保留快照" : "", ...row.sources.map(item => rootLabel(item.rootId) + " / " + item.relativePath + (item.plugin ? " · " + item.plugin.label : ""))].filter(Boolean).join(" · "); }
  function renderRows() {
    const focus = document.activeElement?.id, position = scroll.scrollTop; clearSkillNodes(body);
    const query = search.value.trim().toLocaleLowerCase();
    const allRows = rows(), nameCounts = new Map<string, number>();
    for (const row of allRows) nameCounts.set(row.skill.name, (nameCounts.get(row.skill.name) ?? 0) + 1);
    const visible = allRows.filter(row => (!source.value || source.value === "owned" && !!row.owned || row.sources.some(item => item.rootId === source.value)) && (!query || [row.skill.name, row.skill.description, sourceText(row)].join(" ").toLocaleLowerCase().includes(query)));
    for (const row of visible) {
      const key = refKey(row.skill), checked = chosen(row.skill), control = input(prefix + "-choice-" + key, "", "checkbox");
      control.checked = checked; control.disabled = busy(); control.setAttribute("aria-label", "选择" + (row.owned === "installed" ? "已安装 " : row.owned ? "快照 " : " ") + row.skill.name);
      control.addEventListener("change", () => {
        if (!allowed(control) || control.disabled || loading) { control.checked = checked; return; }
        if (!control.checked) remove(row.skill);
        else if (!chosen(row.skill)) { if (row.owned) draft.retained.push({ ...copySkill(row.skill), kind: "retained" }); else if (row.sources[0]) addSource(row.sources[0]); }
        changed();
      });
      const line = el("tr", nameCounts.get(row.skill.name)! > 1 ? "skill-version-conflict" : ""), choice = el("td", "skill-table-choice"), name = el("td", "skill-table-name"), description = el("td", "skill-table-description", row.skill.description), provenance = el("td", "skill-table-source", sourceText(row));
      choice.append(control); const label = el("label", "", row.skill.name); label.setAttribute("for", control.id); name.append(label, digest(row.skill.digest));
      description.setAttribute("title", row.skill.description); provenance.setAttribute("title", sourceText(row)); line.append(choice, name, description, provenance); body.append(line);
    }
    if (!visible.length) {
      const unknown = errors.size > 0 || roots.some(root => root.status === "unreadable") || [...scans.values()].some(result => !result.complete || result.status === "missing" || result.status === "unreadable");
      const text = loading ? "正在扫描目录…" : failure || errors.size ? "部分目录读取失败，请刷新来源。" : unknown ? "扫描不完整，请刷新来源。" : roots.length && roots.every(root => root.status !== "ready" && root.status !== "empty") ? "目录不可用，请检查发现目录。" : query || source.value ? "没有匹配的 Skill。" : "暂无可用 Skill，请添加发现目录。";
      const line = el("tr"), empty = el("td", "skill-table-empty", text); empty.setAttribute("colspan", "4"); line.append(empty); body.append(line);
    }
    scroll.scrollTop = position; restoreFocus(focus, body);
  }
  function renderFooter() {
    const focus = document.activeElement?.id; clearSkillNodes(footer);
    const selected = selectionValue(draft), details = el("details", "skill-table-selection"), summary = el("summary", "", "已选 " + selected.skills.length + "/64"); details.append(summary);
    for (const issue of selectionIssues(draft)) footer.append(note(issue, "skill-picker-invalid"));
    for (const ref of [...draft.retained, ...draft.sources]) {
      const line = el("div", "skill-table-selection-row"), cancel = action("取消选择 " + ref.name, () => { remove(ref); changed(); }); cancel.id = prefix + "-remove-" + refKey(ref); cancel.disabled = busy();
      line.append(el("span", "", ref.name), digest(ref.digest), cancel);
      if (ref.kind === "source" && ref.sourceState === "changed" && ref.latest) { const latest = ref.latest, accept = action("采用新摘要 " + ref.name, () => { remove(ref); addSource(latest); changed(); }); accept.disabled = busy(); line.append(digest(latest.digest), accept); }
      details.append(line);
    }
    footer.append(details); restoreFocus(focus, footer);
  }
  function renderSources() {
    const selected = source.value; clearSkillNodes(source);
    for (const [id, label] of [["", "全部来源"], ["owned", "已安装与保留快照"], ...roots.map(root => [root.id, root.label])]) { const option = el("option", "", label); option.value = id!; source.append(option); }
    source.value = selected && (selected === "owned" || roots.some(root => root.id === selected)) ? selected : "";
    rootStatus.textContent = roots.filter(root => root.status !== "ready").map(root => root.label + " · " + (root.status === "empty" ? "空目录" : "不可用 · " + root.status)).join("；");
    for (const [id, reason] of errors) rootStatus.append(note(rootLabel(id) + " · " + reason, "skill-picker-invalid"));
    for (const result of scans.values()) {
      if (!result.complete || result.status === "missing" || result.status === "unreadable") rootStatus.append(note(rootLabel(result.rootId) + " · 扫描不完整 · " + (result.reason ?? result.status), "skill-picker-invalid"));
      for (const entry of result.entries) if (entry.status === "invalid") rootStatus.append(note(rootLabel(result.rootId) + " / " + entry.relativePath + " · " + entry.reason, "skill-picker-invalid"));
    }
  }
  function render() { node.setAttribute("aria-busy", String(busy())); message.textContent = failure || (loading ? "正在扫描发现目录…" : ""); search.disabled = externalBusy; source.disabled = externalBusy; refreshButton.disabled = externalBusy; renderSources(); renderRows(); renderFooter(); }
  function reconcile(result: SkillCatalogScanResult) {
    for (const selected of draft.sources) {
      if (selected.rootId !== result.rootId || !covers(result.relativePath, selected.relativePath)) continue;
      const entry = result.entries.find(item => item.relativePath === selected.relativePath); delete selected.latest;
      if (entry?.status === "valid") { selected.sourceState = refKey(entry) === refKey(selected) ? "current" : "changed"; if (selected.sourceState === "changed") selected.latest = entry; }
      else selected.sourceState = entry || result.complete || result.status === "missing" ? "missing" : "unverified";
    }
  }
  async function read(url: string, token: number) { ctx.guard(); if (!live(token)) throw new Error("Stale picker"); const result = await ctx.request(url); if (!live(token)) throw new Error("Stale picker"); return result; }
  async function readScan(rootId: string, path: string, token: number) {
    const result = parseScan(await read(base + "/scan?rootId=" + encodeURIComponent(rootId) + "&path=" + encodeURIComponent(path), token));
    if (result.rootId !== rootId || result.relativePath !== path) throw new Error("Mismatched source"); return result;
  }
  async function refresh() {
    if (!current() || externalBusy) return; const token = ++generation; loading = true; failure = ""; scans = new Map(); errors = new Map();
    for (const selected of draft.sources) { selected.sourceState = "unverified"; delete selected.latest; } render(); notify();
    try {
      const listed = parseRoots(await read(base, token)); if (!live(token)) return;
      roots = listed.sort((left, right) => Number(!!right.configured) - Number(!!left.configured));
      const configured = roots.some(root => root.configured), available = roots.filter(root => (root.status === "ready" || root.status === "empty") && !(configured && root.id === "home"));
      const results = await Promise.allSettled(available.map(root => readScan(root.id, "", token))); if (!live(token)) return;
      for (let i = 0; i < results.length; i++) { const result = results[i]!, root = available[i]!; if (result.status === "fulfilled") { scans.set(root.id, result.value); reconcile(result.value); } else errors.set(root.id, "读取失败，请刷新来源。"); }
      // A partial root scan or a selected Home entry gets a narrow verification.
      const unresolved = draft.sources.filter(selected => selected.sourceState === "unverified");
      const verified = await Promise.allSettled(unresolved.map(async selected => {
        const root = roots.find(root => root.id === selected.rootId);
        if (!root || root.status === "missing") return null;
        if (root.status !== "ready" && root.status !== "empty") throw new Error("Unavailable source");
        return readScan(selected.rootId, selected.relativePath, token);
      })); if (!live(token)) return;
      for (let i = 0; i < verified.length; i++) { const result = verified[i]!; if (result.status === "fulfilled") { if (result.value) reconcile(result.value); else unresolved[i]!.sourceState = "missing"; } }
    } catch { if (live(token)) failure = "目录读取失败；选择已保留，请刷新来源。"; }
    finally { if (live(token)) { loading = false; render(); notify(); } }
  }
  function baseline(selected: readonly SkillRef[], skills = installed) {
    initial = selected.map(ref => ({ name: ref.name, digest: ref.digest })); installed = skills.map(copySkill);
    for (const ref of initial) if (!snapshots.some(skill => refKey(skill) === refKey(ref))) snapshots.push({ ...ref, description: installed.find(skill => refKey(skill) === refKey(ref))?.description ?? "已有固定版本" });
  }
  function reset(selected: readonly SkillRef[], skills = installed) { snapshots = []; baseline(selected, skills); draft = { retained: snapshots.map(skill => ({ ...skill, kind: "retained" })), sources: [] }; }
  reset(options.selected); if (options.initialDraft) draft = structuredClone(options.initialDraft); render();
  search.addEventListener("input", () => { if (allowed(search)) renderRows(); }); source.addEventListener("change", () => { if (allowed(source)) renderRows(); });
  return { node, get draft() { return snapshot(); }, get value() { return selectionValue(draft); }, get state() { return state(); }, isDirty: dirty, isBusy: busy, isValid: () => !selectionIssues(draft).length,
    load: refresh, refresh, setBusy(value) { if (!disposed) { externalBusy = value; render(); notify(); } },
    updateInstalled(skills) { if (!current()) return; installed = skills.map(copySkill); renderRows(); },
    acceptBaseline(selected, skills) { if (!current()) return; baseline(selected, skills ? [...skills] : installed); render(); notify(); },
    reset(selected, skills) { if (!current()) return; reset(selected, skills ? [...skills] : installed); render(); notify(); },
    dispose() { disposed = true; generation++; loading = false; externalBusy = false; roots = []; scans.clear(); errors.clear(); installed = []; snapshots = []; initial = []; draft = { retained: [], sources: [] }; clearSkillNodes(node); },
  };
}
