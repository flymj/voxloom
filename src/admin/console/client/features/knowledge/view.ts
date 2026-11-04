import type { FeatureContext, FeaturePage } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import { featureOn } from "../../core/features.ts";
import { button as domButton, el, field, note, sectionHeading, select, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm } from "../../ui/feature-form.ts";
import { isConflict, parseBundle, parseCandidate, parseInstallations, parseKbs, parseKnowledge, parseReachable, parseReleases, safeText, validReleasePath, type Bundle, type Candidate, type Installation, type Kb, type Knowledge } from "./model.ts";

type Form = ReturnType<typeof createFeatureForm>;
type Conflict = { scope: string; kind: "candidate" | "bundle"; id: string; latest: Candidate | Bundle | null };
/** One conversation, already chosen: the 群知识 section inside the session detail (spec 6.9). */
export interface ConversationScope { installationId: string; conversationId: string; state: Installation["state"] }
export function createKnowledgePage(ctx: FeatureContext): FeaturePage { return buildKnowledge(ctx); }
/** Dynamic memory and static knowledge of ONE conversation: the same records, actions and conflict handling as the
 * standalone page, with the target fixed. `conversationId` is shown as the target name, so callers pass the display name. */
export function createConversationKnowledge(ctx: FeatureContext, scope: ConversationScope): FeaturePage { return buildKnowledge(ctx, scope); }
function buildKnowledge(ctx: FeatureContext, scope?: ConversationScope): FeaturePage {
  const node = el("section", scope ? "vc-knowledge" : "feature-page"), header = el("header", "page-head"), catalog = el("section", "panel"), privateSection = el("section", "panel");
  node.dataset.design = "v2";
  const catalogMessage = status(), directory = el("div", "object-list"), releases = el("div");
  const selectorHost = el("div"), privateMessage = status(), records = el("div", "object-list"), editorHost = el("div"), conflictsHost = el("div");
  const catalogTitle = el("div", "panel-title"); catalogTitle.append(el("h2", "", "账号可见 KnowLoom 知识资源"));
  catalog.append(catalogTitle, note("目录与发布版本。此处不会自动为 Agent 绑定知识库。"), catalogMessage, directory, releases);
  const privateTitle = el("div", "panel-title"); privateTitle.append(el("h2", "", "会话知识：动态经验与静态副本"));
  if (scope) privateSection.append(privateMessage, records, conflictsHost, editorHost);
  else privateSection.append(privateTitle, note("请显式选择目标会话；知识不会在会话间共享。"), selectorHost, privateMessage, records, conflictsHost, editorHost);
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "知识"));
  titleWrap.append(titleLine, note("账号可见的 KnowLoom 资源目录；发布导入与会话知识均需显式选择目标。"));
  header.append(titleWrap);
  if (scope) { privateSection.className = "vc-knowledge-body"; node.append(privateSection); } else node.append(header, catalog, privateSection);
  let disposed = false, catalogEpoch = 0, scopeEpoch = 0, releaseEpoch = 0, renderEpoch = 0, selecting = 0, busy = false;
  let kbs: Kb[] = [], installations: Installation[] = scope ? [{ installationId: scope.installationId, conversationId: scope.conversationId, state: scope.state }] : [], selected = scope?.installationId ?? "", data: Knowledge | null = null, releaseDir = "", releaseLabel = "";
  let editor: Form | null = null, editing: Candidate | null = null;
  const conflicts = new Map<string, Conflict>();
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  function button(text: string, action: () => void) { const control = domButton(text, () => { if (current() && control.isConnected) action(); }); return control; }
  function clear(container: HTMLElement) { for (const child of Array.from(container.querySelectorAll("*")).reverse()) { if ("value" in child) (child as HTMLInputElement).value = ""; child.textContent = ""; } container.replaceChildren(); }
  const scopeCurrent = (token: number, id = selected) => current() && token === scopeEpoch && id === selected;
  const active = () => installations.find(item => item.installationId === selected)?.state === "active";
  const error = (text = "操作未完成，请核对输入和服务端授权后重试。") => new ApiError(400, "knowledge_failed", text);
  const path = (id = selected) => "/installations/" + encodeURIComponent(id) + "/knowledge";
  const conflictKey = (kind: string, id: string) => selected + ":" + kind + ":" + id;
  function scoped(test: () => boolean): FeatureContext { return { ...ctx, isCurrent: current, guard() { ctx.guard(); if (!test()) throw error(); }, async request(url, options) { ctx.guard(); if (!test()) throw error(); const result = await ctx.request(url, options); if (!test()) throw error(); return result; } }; }
  function clearEditor() { editor?.dispose(); editor = null; editing = null; clear(editorHost); }
  function renderCatalog() {
    clear(directory);
    if (!kbs.length) { directory.append(note("账号可见目录为空。")); return; }
    const token = catalogEpoch;
    // One dense row per knowledge base: a stacked card per KB spent a screen
    // each and buried the only action in the card.
    const table = el("table", "agents-table fluid dense"), head = el("tr");
    for (const label of ["名称", "KB ID", "状态", "文档", "配方", "可查询", "操作"]) head.append(el("th", "", label));
    const thead = el("thead"); thead.append(head); const body = el("tbody");
    for (const kb of kbs) {
      const row = el("tr");
      const name = el("td", "", safeText(kb.name)); name.title = safeText(kb.path);
      const id = el("td", "", safeText(kb.kbId)); id.title = safeText(kb.kbId);
      const action = el("td", ""); action.append(button("发布版本", () => { if (current() && token === catalogEpoch) void loadReleases(kb); }));
      row.append(name, id, el("td", "", safeText(kb.state)), el("td", "", String(kb.docs)), el("td", "", safeText(kb.recipe || "默认")), el("td", "", kb.queryable ? "可查询" : "当前不可查询"), action);
      body.append(row);
    }
    table.append(thead, body); const scroll = tableScroll(table); scroll.classList.add("resource-scroll"); directory.append(scroll);
  }
  async function loadReleases(kb: Kb) {
    const token = ++releaseEpoch; clear(releases); releaseDir = ""; releaseLabel = "";
    try {
      ctx.guard(); const items = parseReleases(await ctx.request("/knowloom/releases?kbPath=" + encodeURIComponent(kb.path)));
      if (!current() || token !== releaseEpoch) return;
      if (!items.length) { releases.append(note("此知识库尚无可导入发布。")); return; }
      const control = select("knowledge-release", [["", "请选择发布版本"], ...items.map(item => [item.releaseDir, item.buildId + " · " + item.createdAt] as [string, string])], "");
      control.addEventListener("change", () => { if (!current() || token !== releaseEpoch) return; releaseDir = items.find(item => item.releaseDir === control.value)?.releaseDir ?? ""; releaseLabel = kb.name; });
      releases.append(field("已构建的不可变发布", control, "选择发布后，还需选择目标会话并确认导入。不是 ZIP 上传。"));
    } catch { if (current() && token === releaseEpoch) releases.append(note("发布版本读取失败，状态未知。")); }
  }
  function renderSelector() {
    clear(selectorHost); const token = catalogEpoch;
    const selector = select("knowledge-installation", [["", "请选择会话"], ...installations.map(item => [item.installationId, item.conversationId + " · " + item.state] as [string, string])], selected);
    selector.addEventListener("change", () => { if (current() && token === catalogEpoch) void selectScope(selector.value, selector); }); selectorHost.append(field("目标会话", selector));
  }
  async function selectScope(id: string, selector: HTMLSelectElement) {
    if (!current() || busy || editor?.isBusy()) { selector.value = selected; return; }
    const change = ++selecting;
    if (editor && !await editor.beforeLeave()) { if (current() && change === selecting) selector.value = selected; return; }
    if (!current() || change !== selecting) return;
    clearEditor(); scopeEpoch++; renderEpoch++; selected = installations.some(item => item.installationId === id) ? id : ""; data = null; clear(records); clear(conflictsHost);
    for (const conflict of conflicts.values()) conflict.latest = null;
    privateMessage.textContent = selected ? "正在读取会话知识…" : "请选择会话。"; await loadScope();
  }
  async function loadScope() {
    if (!current() || !selected) return;
    const token = ++scopeEpoch, id = selected; data = null; clear(records); renderEpoch++;
    try { ctx.guard(); const loaded = parseKnowledge(await ctx.request(path(id)), id); if (!scopeCurrent(token, id)) return; data = loaded; privateMessage.textContent = active() ? "仅待确认的候选可修改；确认后立即对本会话生效。" : "会话未启用：只读，不允许导入、停用或修改。"; renderRecords(); showConflicts(); }
    catch { if (scopeCurrent(token, id)) privateMessage.textContent = "会话知识读取失败，当前状态未知。"; }
  }
  function renderRecords() {
    const stamp = ++renderEpoch; clear(records); if (!data) return;
    const action = (label: string, run: () => void) => button(label, () => { if (current() && stamp === renderEpoch && active() && !busy && !editor?.isBusy()) run(); });
    if (active()) records.append(action("导入静态副本", () => { void openImport(); }));
    records.append(sectionHeading("静态副本"));
    if (!data.staticBundles.length) records.append(note("没有静态知识副本。"));
    for (const item of data.staticBundles) {
      const card = el("article", "panel"); card.append(el("h4", "", safeText(item.label)), note(item.status + " · 修订 " + item.revision + " · " + item.segmentCount + " 个片段"), note("Build " + safeText(item.buildId) + " · " + safeText(item.releaseDigest)), note("导入于 " + new Date(item.importedAt).toISOString()));
      if (active() && item.active) card.append(action("停用 " + safeText(item.label), () => { void command("bundle", item, "disable", stamp); })); records.append(card);
    }
    // group-memory-basic has no candidate review: the 动态经验 section only exists with the full feature (群档案 lives on the session detail).
    if (!featureOn("group-memory")) return;
    records.append(sectionHeading("动态经验")); if (!data.dynamicCandidates.length) records.append(note("没有动态候选。"));
    for (const item of data.dynamicCandidates) {
      const card = el("article", "panel"); card.append(el("h4", "", safeText(item.title)), el("pre", "", safeText(item.content)), note(item.status + " · " + item.kind + " · 修订 " + item.revision), note("来源消息 " + item.sourceMessageIds.length + " 条 · 分析运行 " + safeText(item.sourceRuntimeRunId) + " · " + new Date(item.createdAt).toISOString()));
      if (active() && item.status === "pending") card.append(action("编辑 " + safeText(item.title), () => { void openCandidate(item); }), action("确认生效 " + safeText(item.title), () => { void command("candidate", item, "confirm", stamp); }), action("拒绝 " + safeText(item.title), () => { void command("candidate", item, "reject", stamp); })); records.append(card);
    }
  }
  async function canOpen(): Promise<boolean> { return current() && active() && !busy && (!editor || await editor.beforeLeave()); }
  async function openImport() {
    const token = scopeEpoch; if (!await canOpen() || !scopeCurrent(token)) return; clearEditor();
    editor = createFeatureForm(scoped(() => scopeCurrent(token)), { id: "knowledge-import", title: "导入到 " + target(), saveLabel: "确认导入", fields: [
      { key: "label", label: "知识名称", required: true }, { key: "releaseDir", label: "已构建 release 绝对目录", required: true, hint: "仅可导入账号授权路径内的 KnowLoom 构建发布（最多 512MB）；服务端校验真实路径和发布内容，不是任意 ZIP 上传。" },
    ], initial: { label: releaseLabel, releaseDir }, validate(values) { return String(values.label).trim().length > 200 ? "名称最多 200 字符。" : validReleasePath(String(values.releaseDir).trim()) ? null : "请输入构建发布的绝对目录，不能包含上级路径。"; },
    async submit(values, context) { if (!active()) throw error(); try { parseBundle(await context.request(path() + "/import", { method: "POST", body: { label: String(values.label).trim(), releaseDir: String(values.releaseDir).trim() } })); } catch { throw error("导入失败，请核对账号授权目录及有效构建发布；原始发布未修改。"); } },
    async onSaved() { if (scopeCurrent(token)) { clearEditor(); await loadScope(); } },
    }); editorHost.append(editor.node);
  }
  async function openCandidate(item: Candidate) {
    const token = scopeEpoch; if (!await canOpen() || !scopeCurrent(token)) return; clearEditor(); editing = item;
    editor = createFeatureForm(scoped(() => scopeCurrent(token)), { id: "knowledge-candidate", title: "编辑候选 · " + target(), saveLabel: "保存候选", fields: [ { key: "title", label: "标题", required: true }, { key: "content", label: "完整内容", kind: "textarea", required: true } ], initial: { title: item.title, content: item.content },
    validate(values) { if (conflicts.has(conflictKey("candidate", item.candidateId))) return "请先读取并明确接受最新版本；草稿已保留。"; if (!active() || editing?.status !== "pending") return "仅已启用会话中待确认的候选可编辑。"; return String(values.title).trim().length > 120 || String(values.content).trim().length > 64000 ? "标题最多 120 字符，内容最多 64000 字符。" : null; },
    async submit(values, context) {
      try { const result = parseCandidate(await context.request(path() + "/candidates/" + encodeURIComponent(item.candidateId), { method: "PATCH", body: { expectedRevision: editing!.revision, title: String(values.title).trim(), content: String(values.content).trim() } })); if (result.candidateId !== item.candidateId) throw error(); }
      catch (cause) { if (scopeCurrent(token) && isConflict(cause)) markConflict("candidate", item.candidateId); throw error(isConflict(cause) ? "版本冲突；草稿已保留，请读取并接受最新版本。" : undefined); }
    }, async onSaved() { if (scopeCurrent(token)) { clearEditor(); await loadScope(); } } }); editorHost.append(editor.node);
  }
  const target = () => installations.find(item => item.installationId === selected)?.conversationId ?? selected;
  function markConflict(kind: Conflict["kind"], id: string) { conflicts.set(conflictKey(kind, id), { scope: selected, kind, id, latest: null }); showConflicts(); }
  function showConflicts() {
    clear(conflictsHost); const token = scopeEpoch;
    for (const [key, conflict] of conflicts) {
      if (conflict.scope !== selected) continue;
      conflictsHost.append(note("版本冲突：普通刷新或重选不能接受新版本。"), button("读取最新版本", () => { if (scopeCurrent(token)) void readLatest(conflict, token); }));
      const latest = conflict.latest;
      if (latest) conflictsHost.append(note("修订 " + latest.revision + " · " + latest.status), el("pre", "", safeText("content" in latest ? latest.title + "\n" + latest.content : latest.label)), button("接受最新版本", () => {
        if (!scopeCurrent(token) || busy || conflict.latest !== latest) return;
        if (editing?.candidateId === conflict.id && "content" in latest) {
          editing = latest;
          if (latest.status !== "pending" || !active()) {
            const fields = editor?.node.querySelector("fieldset"); if (fields) fields.disabled = true;
            privateMessage.textContent = "候选已不再可编辑；保留只读草稿，不会再次写入。";
          }
        }
        if (data) { if ("content" in latest) data.dynamicCandidates = data.dynamicCandidates.map(item => item.candidateId === latest.candidateId ? latest : item); else data.staticBundles = data.staticBundles.map(item => item.bundleId === latest.bundleId ? latest : item); }
        conflicts.delete(key); showConflicts(); renderRecords();
      }));
    }
  }
  async function readLatest(conflict: Conflict, token: number) {
    if (!scopeCurrent(token) || busy) return; busy = true;
    try { ctx.guard(); const [raw, scopes] = await Promise.all([ctx.request(path()), scope ? Promise.resolve(null) : ctx.request("/installations")]); if (!scopeCurrent(token)) return; const latest = parseKnowledge(raw, selected); if (!scope) installations = parseInstallations(scopes); const item = conflict.kind === "candidate" ? latest.dynamicCandidates.find(item => item.candidateId === conflict.id) : latest.staticBundles.find(item => item.bundleId === conflict.id); if (!item) throw error(); conflict.latest = item; showConflicts(); }
    catch { if (scopeCurrent(token)) privateMessage.textContent = "最新版本读取失败，继续保留草稿并阻止写入。"; } finally { busy = false; }
  }
  async function command(kind: Conflict["kind"], item: Candidate | Bundle, verb: "confirm" | "reject" | "disable", stamp: number) {
    const id = "candidateId" in item ? item.candidateId : item.bundleId;
    if (!current() || !active() || busy || conflicts.has(conflictKey(kind, id)) || editor?.isDirty()) return;
    const token = scopeEpoch, owner = editor, fields = owner?.node.querySelector("fieldset"), wasDisabled = fields?.disabled ?? false; busy = true;
    try {
      const description = verb === "confirm" ? "确认后立即对该会话生效" : verb === "disable" ? "停用后不再用于新问题，不删除历史" : "拒绝这条待确认候选";
      const yes = await ctx.dialogs.ask("知识变更确认", "目标：" + target() + " · " + ("title" in item ? safeText(item.title) : safeText(item.label)) + "。" + description, [["cancel", "取消"], ["yes", "确认操作"]] as const, "cancel");
      if (yes !== "yes" || !scopeCurrent(token) || stamp !== renderEpoch || !active()) return;
      if (editor !== owner || owner?.isDirty() || owner?.isBusy()) { privateMessage.textContent = "编辑内容已变化，未执行操作；请先处理草稿。"; return; }
      if (fields) fields.disabled = true;
      ctx.guard();
      const result = await ctx.request(path() + "/" + (kind === "candidate" ? "candidates" : "bundles") + "/" + encodeURIComponent(id) + "/" + verb, { method: "POST", body: { expectedRevision: item.revision } });
      if (!scopeCurrent(token)) return;
      const candidate = kind === "candidate" ? parseCandidate(result) : null;
      const bundle = kind === "bundle" ? parseBundle(result) : null;
      if (candidate ? candidate.candidateId !== id || candidate.status !== (verb === "confirm" ? "active" : "rejected") : !bundle || bundle.bundleId !== id || bundle.active) throw error();
      if (editor?.isDirty()) {
        // Disabled controls prevent normal edits; retain even programmatic late changes.
        if (data && candidate) data.dynamicCandidates = data.dynamicCandidates.map(row => row.candidateId === id ? candidate : row);
        if (data && bundle) data.staticBundles = data.staticBundles.map(row => row.bundleId === id ? bundle : row);
        if (candidate && editing?.candidateId === id) editing = candidate;
        privateMessage.textContent = "操作已完成；期间变化的草稿已保留，已生效或拒绝的候选只读。";
        renderRecords(); return;
      }
      clearEditor(); await loadScope();
    } catch (cause) { if (scopeCurrent(token)) { if (isConflict(cause)) markConflict(kind, id); privateMessage.textContent = isConflict(cause) ? "版本冲突，请核对最新版本。" : error().message; } }
    finally { busy = false; if (scopeCurrent(token) && editor === owner && fields && (!editing || editing.status === "pending") && active()) fields.disabled = wasDisabled; }
  }
  async function refresh() {
    if (!current() || busy || editor?.isBusy()) return;
    if (editor?.isDirty() || conflicts.size) { privateMessage.textContent = "保留草稿和待接受状态，请先处理后刷新。"; return; }
    if (scope) { clearEditor(); privateMessage.textContent = "正在读取会话知识…"; await loadScope(); return; }
    const token = ++catalogEpoch; releaseEpoch++; clearEditor(); clear(directory); clear(releases); releaseDir = ""; releaseLabel = ""; scopeEpoch++; clear(records); clear(selectorHost); data = null;
    catalogMessage.textContent = "正在读取账号目录…";
    const results = await Promise.allSettled([ctx.request("/knowloom/status"), ctx.request("/knowloom/kbs"), ctx.request("/installations")]);
    if (!current() || token !== catalogEpoch) return;
    const [health, directoryResult, scopes] = results;
    let healthMessage = "知识服务状态读取失败，状态未知。";
    try { if (health.status === "fulfilled") healthMessage = parseReachable(health.value) ? "知识服务可连接。" : "知识服务不可连接；目录不代表服务可用。"; } catch { /* Keep the catalog independent of health reads. */ }
    try { if (directoryResult.status !== "fulfilled") throw error(); kbs = parseKbs(directoryResult.value); renderCatalog(); catalogMessage.textContent = healthMessage; }
    catch { kbs = []; catalogMessage.textContent = "知识目录读取失败，当前状态未知。" + healthMessage; }
    try { if (scopes.status !== "fulfilled") throw error(); installations = parseInstallations(scopes.value); if (!installations.some(item => item.installationId === selected)) selected = ""; renderSelector(); privateMessage.textContent = installations.length ? "请选择会话。" : "尚无会话。"; await loadScope(); }
    catch { installations = []; selected = ""; privateMessage.textContent = "会话读取失败，当前状态未知。"; }
  }
  return { node, refresh, isDirty: () => !!(editor?.isDirty()), isBusy: () => busy || !!(editor?.isBusy()),
    async beforeLeave() { if (!current()) return true; if (busy) return false; if (editor && !await editor.beforeLeave()) return false; return true; },
    dispose() { disposed = true; catalogEpoch++; scopeEpoch++; releaseEpoch++; renderEpoch++; selecting++; clearEditor(); kbs = []; installations = []; selected = ""; data = null; releaseDir = ""; releaseLabel = ""; conflicts.clear(); clear(node); },
  };
}
