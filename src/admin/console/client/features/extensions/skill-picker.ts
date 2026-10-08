import type { FeatureContext } from "../types.ts";
import { button, el, field, input, note, status } from "../../ui/dom.ts";
import { sameRefs, type Skill, type SkillRef } from "./model.ts";
import { covers, parseBrowse, parseRoots, parseScan, refKey, selectionIssues, selectionValue, type SkillCatalogBrowseResult, type SkillCatalogRoot, type SkillCatalogScanResult, type SkillPickerState, type SkillPickerValue, type SkillSelectionDraft, type SourceSkillSelection, type ValidSkillEntry } from "./picker-model.ts";
export type * from "./picker-model.ts";
export type { Skill, SkillRef } from "./model.ts";

/** Scrub detached controls as well as live content on scope changes. */
export function clearSkillNodes(node: HTMLElement): void { for (const child of Array.from(node.querySelectorAll("*")).reverse()) { if ("value" in child) (child as HTMLInputElement).value = ""; for (const attr of ["title", "aria-label"]) child.removeAttribute(attr); child.textContent = ""; } node.replaceChildren(); }

export type SkillPickerContext = Pick<FeatureContext, "request" | "guard" | "isCurrent">;
export interface SkillPickerOptions {
  agentId: string;
  selected: readonly SkillRef[];
  installed?: readonly Skill[];
  /** Restore host-owned unsaved provenance, without changing the baseline. */
  initialDraft?: SkillSelectionDraft;
  onChange?: (draft: SkillSelectionDraft, state: SkillPickerState) => void;
}
export interface SkillPicker {
  readonly node: HTMLElement;
  readonly draft: SkillSelectionDraft;
  readonly value: SkillPickerValue;
  readonly state: SkillPickerState;
  isDirty(): boolean;
  isBusy(): boolean;
  isValid(): boolean;
  load(): Promise<void>;
  refresh(): Promise<void>;
  setBusy(busy: boolean): void;
  /** Update catalog metadata only; never rebase the selection draft. */
  updateInstalled(skills: readonly Skill[]): void;
  /** Explicitly accept a new saved baseline without changing this draft. */
  acceptBaseline(selected: readonly SkillRef[], installed?: readonly Skill[]): void;
  /** Host calls only after an explicit successful save/discard. */
  reset(selected: readonly SkillRef[], installed?: readonly Skill[]): void;
  dispose(): void;
}
let instance = 0;
/** A read-only browser plus local selection draft. It never installs or publishes. */
export function createSkillPicker(ctx: SkillPickerContext, options: SkillPickerOptions): SkillPicker {
  const prefix = "skill-picker-" + ++instance, base = "/agents/" + encodeURIComponent(options.agentId) + "/skill-sources";
  const node = el("section", "skill-picker"), toolbar = el("div", "skill-picker-toolbar"), layout = el("div", "skill-picker-layout"), browser = el("nav", "skill-picker-browser"), results = el("div", "skill-picker-results"), preview = el("div", "skill-picker-preview"), message = status();
  node.dataset.design = "v2"; browser.setAttribute("aria-label", "授权来源与文件夹"); message.className = "skill-picker-message";
  const search = input(prefix + "-search", "", "search"); search.setAttribute("aria-label", "搜索 Skills"); search.placeholder = "名称、描述、Plugin 或相对路径";
  const refreshButton = action("刷新来源", () => { void refresh(); });
  toolbar.append(field("搜索 Skills", search), refreshButton); layout.append(browser, results);
  node.append(toolbar, message, layout, preview);
  let disposed = false, generation = 0, loading = false, externalBusy = false, rootId = "", relativePath = "", failure = "";
  let roots: SkillCatalogRoot[] = [], browse: SkillCatalogBrowseResult | null = null, scan: SkillCatalogScanResult | null = null;
  let installed: Skill[] = (options.installed ?? []).map(s => ({ name: s.name, digest: s.digest, description: s.description })), initial = options.selected.map(s => ({ ...s }));
  let draft: SkillSelectionDraft = { retained: [], sources: [] }, snapshots: Skill[] = [];
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  const busy = () => loading || externalBusy;
  const snapshot = (): SkillSelectionDraft => ({ retained: draft.retained.map(s => ({ ...s })), sources: draft.sources.map(s => ({ ...s, ...(s.plugin ? { plugin: { ...s.plugin } } : {}), ...(s.latest ? { latest: { ...s.latest, ...(s.latest.plugin ? { plugin: { ...s.latest.plugin } } : {}) } } : {}) })) });
  const dirty = () => !sameRefs(initial, selectionValue(draft).skills);
  const state = (): SkillPickerState => { const issues = selectionIssues(draft); return { dirty: dirty(), busy: busy(), valid: !issues.length, issues }; };
  const notify = () => { if (current()) options.onChange?.(snapshot(), state()); };
  function allowed(control: HTMLElement): boolean { if (!current() || !control.isConnected || externalBusy) return false; try { ctx.guard(); return true; } catch { return false; } }
  function action(text: string, fn: () => void): HTMLButtonElement { const control = button(text, () => { if (allowed(control) && !control.disabled) fn(); }, "button small"); return control; }
  function digest(value: string): HTMLElement { const code = el("code", "skill-picker-digest", value.slice(0, 12)); code.setAttribute("title", value); code.setAttribute("aria-label", value); code.tabIndex = 0; return code; }
  const chosen = (ref: SkillRef) => selectionValue(draft).skills.some(s => refKey(s) === refKey(ref));
  function remove(ref: SkillRef) { draft.retained = draft.retained.filter(s => refKey(s) !== refKey(ref)); draft.sources = draft.sources.filter(s => refKey(s) !== refKey(ref)); }
  function addSource(entry: ValidSkillEntry) { if (!chosen(entry)) draft.sources.push({ kind: "source", name: entry.name, description: entry.description, digest: entry.digest, rootId: entry.rootId, relativePath: entry.relativePath, ...(entry.plugin ? { plugin: { ...entry.plugin } } : {}), sourceState: "current" }); }
  function changed() { renderResults(); renderPreview(); notify(); }
  function checkbox(id: string, label: string, checked: boolean, fn: (value: boolean) => void, disabled = false, mixed = false): HTMLInputElement {
    const control = input(prefix + "-" + id, "", "checkbox"); control.setAttribute("aria-label", label); control.checked = checked; control.indeterminate = mixed; control.disabled = disabled || externalBusy || loading;
    control.addEventListener("change", () => { if (!allowed(control) || control.disabled || loading) { control.checked = checked; control.indeterminate = mixed; return; } fn(control.checked); changed(); }); return control;
  }
  function row(ref: Skill, control: HTMLInputElement, detail: string): HTMLElement {
    const label = el("label", "skill-picker-row"), copy = el("span", "skill-picker-copy"), top = el("span", "skill-picker-row-title");
    top.append(el("strong", "", ref.name), digest(ref.digest)); copy.append(top, el("span", "skill-picker-description", ref.description), el("span", "skill-picker-meta", detail)); label.append(control, copy); return label;
  }
  function restoreFocus(id: string | undefined, host: HTMLElement) { if (id) Array.from(host.querySelectorAll<HTMLElement>("input,button,code")).find(n => n.id === id)?.focus(); }
  function renderResults() {
    const focus = document.activeElement?.id; clearSkillNodes(results);
    const query = search.value.trim().toLocaleLowerCase(), matches = (...texts: string[]) => !query || texts.join(" ").toLocaleLowerCase().includes(query);
    const owned = new Map(installed.map(s => [refKey(s), s]));
    for (const s of [...snapshots, ...draft.retained]) if (!owned.has(refKey(s))) owned.set(refKey(s), s);
    if (owned.size) {
      results.append(el("h3", "skill-picker-group-title", "已有快照"));
      for (const ref of owned.values()) if (matches(ref.name, ref.description)) {
        const isInstalled = installed.some(s => refKey(s) === refKey(ref));
        results.append(row(ref, checkbox("owned-" + refKey(ref), "选择" + (isInstalled ? "已安装 " : "快照 ") + ref.name, chosen(ref), value => { if (value && !chosen(ref)) draft.retained.push({ ...ref, kind: "retained" }); else if (!value) remove(ref); }), isInstalled ? "已安装 · 不会自动升级已选摘要" : "保留快照 · 无需来源仍然存在"));
      }
    }
    if (!scan) { results.append(note(loading ? "正在扫描授权目录…" : failure || "请选择授权来源。", "skill-picker-empty")); return; }
    results.append(el("h3", "skill-picker-group-title", "目录 Skills · " + scan.discoveredCount + " 个已发现"));
    const visible = (e: SkillCatalogScanResult["entries"][number]) => matches(e.relativePath, e.plugin?.label ?? "", e.status === "valid" ? e.name + " " + e.description : e.reason);
    const grouped = new Set<string>();
    for (const plugin of scan.plugins) {
      const members = scan.entries.filter(e => plugin.entryIds.includes(e.id) || e.plugin?.id === plugin.id), valid = members.filter((e): e is ValidSkillEntry => e.status === "valid");
      members.forEach(e => grouped.add(e.id)); if (!members.some(visible) && !matches(plugin.label, plugin.relativePath)) continue;
      const group = el("section", "skill-picker-group"), head = el("label", "skill-picker-plugin");
      const count = valid.filter(chosen).length;
      const complete = scan.complete && scan.status === "ready" && plugin.complete && plugin.entryIds.length === members.length && plugin.entryIds.every(id => members.some(e => e.id === id)) && valid.length > 0;
      const control = checkbox("plugin-" + plugin.id, "选择 Plugin " + plugin.label, complete && count === valid.length, value => { for (const entry of valid) { if (value) addSource(entry); else remove(entry); } }, !complete, count > 0 && (!complete || count < valid.length));
      head.append(control, el("strong", "", plugin.label), el("span", "skill-picker-meta", count + "/" + valid.length + " 有效成员")); group.append(head);
      group.append(note(complete ? "整组选择包含搜索隐藏成员；无效成员不加入。" : "成员不完整，不能整组选择；可逐项选择已验证成员。", "skill-picker-meta"));
      for (const entry of valid.filter(visible)) group.append(sourceRow(entry));
      const invalid = members.filter(e => e.status === "invalid"); if (invalid.length) { group.append(el("h4", "skill-picker-invalid-title", "无效成员 · " + invalid.length)); for (const e of invalid) if (e.status === "invalid") group.append(note(e.relativePath + " · " + e.reason, "skill-picker-invalid")); }
      results.append(group);
    }
    for (const e of scan.entries.filter(e => !grouped.has(e.id) && visible(e))) results.append(e.status === "valid" ? sourceRow(e) : note("无效成员 · " + e.relativePath + " · " + e.reason, "skill-picker-invalid"));
    if (!scan.entries.some(visible)) results.append(note(query ? "没有匹配项；搜索不会改变选择。" : scan.complete ? "没有可用 Skill。可打开其他文件夹或来源。" : "扫描不完整，请缩小目录后重试。", "skill-picker-empty"));
    restoreFocus(focus, results);
  }
  function sourceRow(entry: ValidSkillEntry) { return row(entry, checkbox("source-" + entry.id, "选择 " + entry.name, chosen(entry), value => { if (value) addSource(entry); else remove(entry); }), entry.relativePath); }
  function renderPreview() {
    const focus = document.activeElement?.id; clearSkillNodes(preview); const value = selectionValue(draft);
    preview.append(el("h3", "skill-picker-group-title", "下次运行使用 · " + value.skills.length + "/64"), note("这是选择草稿。浏览或勾选不会安装、启用或扩大权限；应用后才对未来运行生效。", "skill-picker-meta"));
    for (const issue of selectionIssues(draft)) preview.append(note(issue, "skill-picker-invalid"));
    if (!value.skills.length) preview.append(note("未选择 Skill。", "skill-picker-meta"));
    for (const ref of [...draft.retained, ...draft.sources]) {
      const line = el("div", "skill-picker-selection"), copy = el("div", "skill-picker-copy"), title = el("div", "skill-picker-row-title"); title.append(el("strong", "", ref.name), digest(ref.digest));
      copy.append(title, note(ref.description, "skill-picker-description"), note(ref.kind === "retained" ? "保留快照" : "新来源 · " + ref.rootId + "/" + ref.relativePath + (ref.plugin ? " · " + ref.plugin.label : ""), "skill-picker-meta"));
      const cancel = action("取消选择 " + ref.name, () => { if (loading) return; remove(ref); changed(); }); cancel.id = prefix + "-remove-" + refKey(ref); cancel.disabled = busy(); line.append(copy, cancel);
      if (ref.kind === "source" && ref.sourceState === "changed" && ref.latest) { const latest = ref.latest; const accept = action("采用新摘要 " + ref.name, () => { if (loading) return; remove(ref); addSource(latest); changed(); }); accept.disabled = busy(); line.append(digest(latest.digest), accept); }
      preview.append(line);
    }
    restoreFocus(focus, preview);
  }
  function renderBrowser() {
    clearSkillNodes(browser); browser.append(el("h3", "skill-picker-group-title", "授权来源"));
    for (const root of roots) {
      const available = root.status === "ready" || root.status === "empty";
      const control = action(root.label, () => { rootId = root.id; relativePath = ""; void loadDirectory(); }); control.className = "skill-picker-root"; control.disabled = !available || externalBusy; control.setAttribute("aria-current", String(root.id === rootId));
      browser.append(control, note((root.configured ? "管理员配置 · " : "") + (available ? root.status === "empty" ? "空目录" : "可浏览" : "不可用 · " + root.status), "skill-picker-meta"));
    }
    browser.append(el("h3", "skill-picker-group-title", "文件夹"), note(relativePath || "/", "skill-picker-path"));
    if (relativePath) browser.append(action("上一级", () => { relativePath = relativePath.split("/").slice(0, -1).join("/"); void loadDirectory(); }));
    for (const folder of browse?.directories ?? []) browser.append(action("打开文件夹 " + folder.name, () => { relativePath = folder.relativePath; void loadDirectory(); }));
    if (browse && !browse.complete) browser.append(note("文件夹列表不完整 · " + (browse.reason ?? browse.status), "skill-picker-invalid"));
    if (externalBusy) for (const control of Array.from(browser.querySelectorAll<HTMLButtonElement>("button"))) control.disabled = true;
  }
  function render() {
    message.textContent = failure || (loading ? "正在读取目录…" : scan && (!scan.complete || scan.status === "missing" || scan.status === "unreadable") ? "扫描不完整 · " + (scan.reason ?? scan.status) : "");
    node.setAttribute("aria-busy", String(busy())); search.disabled = externalBusy; refreshButton.disabled = externalBusy; renderBrowser(); renderResults(); renderPreview();
  }
  function reconcile(result: SkillCatalogScanResult) {
    for (const selected of draft.sources) {
      if (selected.rootId !== result.rootId || !covers(result.relativePath, selected.relativePath)) continue;
      const entry = result.entries.find(e => e.relativePath === selected.relativePath); delete selected.latest;
      if (entry?.status === "valid") { selected.sourceState = refKey(entry) === refKey(selected) ? "current" : "changed"; if (selected.sourceState === "changed") selected.latest = entry; }
      else selected.sourceState = entry || result.complete || result.status === "missing" ? "missing" : "unverified";
    }
  }
  const live = (token: number) => current() && generation === token;
  async function read(url: string, token: number) { ctx.guard(); if (!live(token)) throw new Error("Stale picker"); const result = await ctx.request(url); if (!live(token)) throw new Error("Stale picker"); return result; }
  async function directory(token: number) {
    if (!rootId) return;
    const query = "?rootId=" + encodeURIComponent(rootId) + "&path=" + encodeURIComponent(relativePath);
    const [rawBrowse, rawScan] = await Promise.all([read(base + "/browse" + query, token), read(base + "/scan" + query, token)]);
    if (!live(token)) return;
    const nextBrowse = parseBrowse(rawBrowse), nextScan = parseScan(rawScan);
    if (nextBrowse.rootId !== rootId || nextScan.rootId !== rootId || nextBrowse.relativePath !== relativePath || nextScan.relativePath !== relativePath) throw new Error("Mismatched directory");
    browse = nextBrowse; scan = nextScan; reconcile(scan);
  }
  async function loadDirectory() { if (!current() || externalBusy) return; const token = ++generation; loading = true; failure = ""; browse = null; scan = null; render(); notify(); try { await directory(token); } catch { if (live(token)) failure = "目录读取失败；请刷新来源。"; } finally { if (live(token)) { loading = false; render(); notify(); } } }
  async function refresh() {
    if (!current() || externalBusy) return; const token = ++generation; loading = true; failure = ""; browse = null; scan = null;
    for (const s of draft.sources) { s.sourceState = "unverified"; delete s.latest; } render(); notify();
    try {
      const rawRoots = await read(base, token); if (!live(token)) return; roots = parseRoots(rawRoots);
      if (!roots.some(r => r.id === rootId && (r.status === "ready" || r.status === "empty"))) { rootId = roots.find(r => r.status === "ready" || r.status === "empty")?.id ?? ""; relativePath = ""; }
      await directory(token);
      // Refresh selections outside the visible folder too, without changing pins.
      for (const s of draft.sources.filter(s => s.sourceState === "unverified")) {
        const rawScan = await read(base + "/scan?rootId=" + encodeURIComponent(s.rootId) + "&path=" + encodeURIComponent(s.relativePath), token); if (!live(token)) return;
        const result = parseScan(rawScan);
        if (result.rootId !== s.rootId || result.relativePath !== s.relativePath) throw new Error("Mismatched source"); reconcile(result);
      }
    } catch { if (live(token)) failure = "目录读取失败；选择草稿已保留，请刷新来源。"; }
    finally { if (live(token)) { loading = false; render(); notify(); } }
  }
  function baseline(selected: readonly SkillRef[], skills = installed) {
    initial = selected.map(s => ({ name: s.name, digest: s.digest })); installed = skills.map(s => ({ name: s.name, digest: s.digest, description: s.description }));
    for (const ref of initial) if (!snapshots.some(s => refKey(s) === refKey(ref))) snapshots.push({ ...ref, description: installed.find(s => refKey(s) === refKey(ref))?.description ?? "已有固定版本" });
  }
  function reset(selected: readonly SkillRef[], skills = installed) { snapshots = []; baseline(selected, skills); draft = { retained: snapshots.map(s => ({ ...s, kind: "retained" })), sources: [] }; }
  reset(options.selected);
  if (options.initialDraft) draft = structuredClone(options.initialDraft);
  render();
  search.addEventListener("input", () => { if (allowed(search)) renderResults(); });
  return { node, get draft() { return snapshot(); }, get value() { return selectionValue(draft); }, get state() { return state(); }, isDirty: dirty, isBusy: busy, isValid: () => !selectionIssues(draft).length,
    load: refresh, refresh, setBusy(value) { if (!disposed) { externalBusy = value; render(); notify(); } },
    updateInstalled(skills) { if (!current()) return; installed = skills.map(s => ({ name: s.name, digest: s.digest, description: s.description })); renderResults(); },
    acceptBaseline(selected, skills) { if (!current()) return; baseline(selected, skills ? [...skills] : installed); render(); notify(); },
    reset(selected, skills) { if (!current()) return; reset(selected, skills ? [...skills] : installed); render(); notify(); },
    dispose() { disposed = true; generation++; loading = false; externalBusy = false; roots = []; installed = []; snapshots = []; initial = []; draft = { retained: [], sources: [] }; scan = null; browse = null; clearSkillNodes(node); },
  };
}
