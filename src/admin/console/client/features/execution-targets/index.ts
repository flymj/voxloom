import type { ApiOptions } from "../../core/api.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { dataTable, describeError, emptyState, errorBar, masterDetail, pageShell, relativeTime, statusBadge } from "../../ui/index.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { parseTargetEnvelope, parseTargetLogins, parseTargetLogin, parseTargets, targetWrite, validateTargetDraft, type TargetLogin, type TargetRecord } from "./model.ts";
import { endpoint, loginLabel, machineStatus, profileEditor, profileFacts } from "./view.ts";

const targetPath = (id: string) => `/ops/targets/${encodeURIComponent(id)}`;
const conflict = (error: unknown) => !!error && typeof error === "object" && "status" in error && error.status === 409;

export function createExecutionTargetsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page vl-page vr-page"), message = status(), errorHost = el("div", "vc-errors"), emptyBox = el("div"), detailHost = el("div", "vc-detail-host");
  node.dataset.feature = "execution-targets";
  let selectedId: string | null = null, updatedAt: number | null = null;
  let disposed = false, busy = false, loading = false, loaded = false, stale = false, epoch = 0;
  let targets: TargetRecord[] = [], original: TargetRecord | null = null, latest: TargetRecord | null = null, blocked = false;
  let editor: ReturnType<typeof profileEditor> | null = null;
  const requests = new Set<AbortController>(), logins = new Map<string, TargetLogin>();
  const live = () => !disposed && ctx.isCurrent();
  const guard = () => { if (!live()) throw new DOMException("Stale target page", "AbortError"); ctx.guard(); };
  const say = (text: string) => { if (live()) message.textContent = text; };
  async function request(path: string, options: ApiOptions = {}): Promise<unknown> {
    guard(); const controller = new AbortController(); requests.add(controller);
    try { const result = await ctx.request(path, { ...options, signal: controller.signal }); guard(); if (controller.signal.aborted) throw new DOMException("Cancelled", "AbortError"); return result; }
    finally { requests.delete(controller); }
  }
  function action(label: string, run: () => void, unavailable = false, className = "button") {
    const control = button(label, () => { if (live() && control.isConnected && !busy && !control.disabled) run(); }, className);
    control.dataset.targetAction = "true"; control.dataset.unavailable = String(unavailable); control.disabled = busy || unavailable; return control;
  }
  function syncBusy() {
    if (!live()) return;
    for (const control of node.querySelectorAll<HTMLButtonElement>("button[data-target-action]")) control.disabled = busy || control.dataset.unavailable === "true";
    editor?.setBusy(busy, blocked);
  }
  const shell = pageShell({ title: "执行机器", subtitle: "", primary: { label: "添加机器", onClick: () => { if (!addButton().disabled) openEditor(null); } }, refresh: { onClick: () => { void refresh(); }, updatedAt: () => updatedAt } });
  const addButton = () => shell.el.querySelector(".primary") as HTMLButtonElement;
  const table = dataTable<TargetRecord>({
    columns: [
      { key: "name", label: "机器", render: t => { const w = el("div", "vc-name"); w.append(el("strong", "", t.displayName)); return w; } },
      { key: "host", label: "主机", render: t => { const c = el("span", "mono", t.host.includes(":") ? `[${t.host}]` : t.host); return c; } },
      { key: "status", label: "状态", render: t => { const s = machineStatus(t, logins.get(t.targetId)); return statusBadge(s.kind, s.text); } },
      { key: "used", label: "最近检查", render: t => { const s = machineStatus(t, logins.get(t.targetId)); return s.at === null ? "—" : relativeTime(s.at); } },
    ],
    rows: [], rowId: t => t.targetId, empty: emptyBox,
    onSelect: id => { selectedId = id; paintDetail(); md.select(id); },
    rowMenu: t => [{ label: "编辑配置", onClick: () => { selectedId = t.targetId; void choose(t); }, disabled: busy || stale || loading || !!editor }],
  });
  const md = masterDetail({ list: table.el, detail: detailHost, minListWidth: 420, drawerTitle: "机器详情" });
  node.append(shell.el, errorHost, message, md.el);
  md.onSelect(id => { if (id === null && selectedId !== null) { selectedId = null; table.select(null); paintDetail(); } });
  const selected = () => targets.find(t => t.targetId === selectedId) ?? null;
  function paintDetail() {
    if (!live()) return;
    const t = selected();
    if (!t) { detailHost.replaceChildren(el("p", "vl-empty-text vc-placeholder", "选择左侧的机器查看配置，并测试 SSH 免密登录。")); return; }
    const login = logins.get(t.targetId), s = machineStatus(t, login), root = el("div", "vc-detail"), head = el("div", "vc-detail-head"), titles = el("div", "vc-detail-titles"), actions = el("div", "vc-detail-actions");
    titles.append(el("h2", "", t.displayName), el("p", "vl-page-subtitle", endpoint(t)));
    actions.append(statusBadge(s.kind, s.text), action("测试 SSH", () => { void runTest(t); }, !t.enabled || stale || loading || !!editor, "button small"), action("编辑配置", () => { void choose(t); }, stale || loading || !!editor, "button small"));
    head.append(titles, actions); root.append(head);
    const facts = el("dl", "vc-facts"), fact = (k: string, v: string) => { facts.append(el("dt", "", k), el("dd", "", v)); };
    fact("主机", t.host); fact("端口", String(t.port)); fact("登录用户", t.user); fact("免密登录", loginLabel(t, login));
    if (s.at !== null) fact("最近检查", relativeTime(s.at)); fact("主机密钥", t.hostKeyPolicy === "strict" ? "严格校验" : "首次连接时记录");
    root.append(facts); detailHost.replaceChildren(root); syncBusy();
  }
  function render() {
    if (!live()) return;
    const add = addButton(); if (add) add.disabled = !loaded || stale || !!editor || loading || busy;
    emptyBox.replaceChildren(!loaded ? el("p", "vl-empty-text", stale ? "无法读取机器，请稍后刷新。" : "正在读取机器…") : emptyState({ message: "还没有机器。添加一台可以通过 SSH 免密登录的机器，Agent 才能在上面执行任务。", action: { label: "添加机器", onClick: () => { if (!addButton().disabled) openEditor(null); } } }));
    errorHost.replaceChildren(...(stale ? [errorBar({ message: loaded ? "数据已过期，请刷新后再修改。" : "无法读取机器，请稍后刷新。", retry: () => { void refresh(); } })] : []));
    table.setRows(targets); if (selectedId !== null && !selected()) { selectedId = null; table.select(null); } else if (selectedId !== null) table.select(selectedId);
    shell.setSubtitle(loaded ? `${targets.length} 台机器` : ""); table.select(selectedId); paintDetail(); shell.tick();
    syncBusy();
  }
  /** Explicit login test of the saved configuration (no editor needed). */
  async function runTest(value: TargetRecord) {
    if (!live() || busy || editor || stale || !value.enabled) return;
    busy = true; render(); say("正在测试 SSH 免密登录…");
    try {
      const result = parseTargetLogin(await request(targetPath(value.targetId) + "/test-login", { method: "POST", body: { expectedConfigVersion: value.configVersion } }), value);
      guard(); logins.set(value.targetId, result);
      say(result.status === "connected" ? "SSH 免密登录成功。" : result.status === "timed_out" ? "连接超时，请检查机器地址、端口及网络。" : "无法免密登录，请检查用户、SSH 密钥、主机密钥及网络。");
    } catch (error) { if (live()) { logins.delete(value.targetId); say("测试结果未确认，请刷新后重试。" + (conflict(error) ? "机器配置已变化。" : describeError(error).message)); } }
    finally { busy = false; render(); }
  }
  async function refresh() {
    if (!live() || busy || loading || editor) return;
    loading = true; const token = ++epoch; render();
    try {
      const next = parseTargets(await request("/ops/targets")); guard(); if (token !== epoch) return;
      for (const old of targets) { const value = next.find(item => item.targetId === old.targetId); if (value && value.configVersion < old.configVersion) throw new Error("stale version"); }
      targets = next.filter(value => value.retiredAt === null); loaded = true; stale = false; updatedAt = Date.now(); say("");
      for (const [id, login] of logins) if (!targets.some(value => value.targetId === id && value.configVersion === login.configVersion)) logins.delete(id);
      try {
        const saved = parseTargetLogins(await request("/ops/targets/test-logins"), targets);
        guard(); if (token !== epoch) return;
        logins.clear(); for (const login of saved) logins.set(login.targetId, login);
      } catch { /* Configuration stays usable when historical receipts are unavailable. */ }
    } catch (error) { if (live() && token === epoch) { stale = true; say("无法读取机器：" + describeError(error).message); } }
    finally { if (live() && token === epoch) { loading = false; render(); } }
  }
  async function choose(value: TargetRecord) {
    if (!live() || busy || editor || stale) return; busy = true; render();
    try {
      const current = parseTargetEnvelope(await request(targetPath(value.targetId)), value.targetId);
      if (current.configVersion < value.configVersion || current.retiredAt !== null) throw new Error("stale machine");
      guard(); putTarget(current); busy = false; openEditor(current);
    } catch { say("无法读取这台机器，请刷新后重试。"); }
    finally { busy = false; render(); }
  }
  function openEditor(value: TargetRecord | null) {
    if (!live() || busy || editor || stale) return; guard(); original = value; latest = null; blocked = false;
    try {
      editor = profileEditor(value, live, () => { void saveProfile(); }, () => { void closeEditor(); }, () => { void testLogin(); }, () => { void remove(); });
      editor.mount(node);
      if (value) editor.message.textContent = loginLabel(value, logins.get(value.targetId));
      say("");
    } catch {
      disposeEditor();
      say("无法打开机器配置，请重试或刷新页面。");
    }
    render();
  }
  function disposeEditor() { editor?.dispose(); editor = null; original = null; latest = null; blocked = false; }
  async function discard(title: string): Promise<boolean> {
    const answer = await ctx.dialogs.ask(title, "未保存的配置将丢弃。", [["stay", "保留草稿"], ["discard", "放弃草稿"]], "stay"); guard(); return answer === "discard";
  }
  async function closeEditor() {
    if (!live() || busy || !editor) return;
    if (!editor.isDirty()) { disposeEditor(); render(); return; }
    busy = true; syncBusy();
    try { if (await discard("放弃修改？")) disposeEditor(); } catch { /* Disposal owns cleanup. */ }
    finally { busy = false; render(); }
  }
  function editorRecovery() {
    if (!editor || !live()) return;
    editor.recovery.replaceChildren(action("重新读取配置", () => { void reloadEditor(); }));
    if (latest) {
      editor.recovery.append(note("机器已被修改。核对最新配置后再保存你的草稿。", "targets-warning"), profileFacts(latest));
      editor.recovery.append(action("接受最新版本并保留草稿", () => { if (!editor || !latest) return; editor.rebase(latest); putTarget(latest); original = latest; latest = null; blocked = false; editor.recovery.replaceChildren(); editor.message.textContent = "请核对草稿后保存。"; render(); }, latest.retiredAt !== null));
    }
    syncBusy();
  }
  async function reloadEditor() {
    if (!editor || busy || !live()) return; busy = true; latest = null; syncBusy();
    try {
      const id = original?.targetId ?? editor.draft().targetId;
      const value = parseTargetEnvelope(await request(targetPath(id) + "?includeRetired=true"), id); guard();
      if (original && value.configVersion < original.configVersion) throw new Error("stale version"); latest = value;
    } catch { if (live() && editor) editor.message.textContent = "读取失败，草稿已保留。"; }
    finally { busy = false; editorRecovery(); }
  }
  function putTarget(value: TargetRecord) {
    const index = targets.findIndex(item => item.targetId === value.targetId);
    if (index >= 0) targets = targets.flatMap((item, position) => position === index ? value.retiredAt === null ? [value] : [] : [item]);
    else if (value.retiredAt === null) targets.push(value);
    if (logins.get(value.targetId)?.configVersion !== value.configVersion) logins.delete(value.targetId);
  }
  async function saveProfile() {
    if (!live() || busy || !editor || blocked) return; const form = editor;
    const validation = validateTargetDraft(original, form.draft(), form.secrets());
    if (validation) { form.message.textContent = validation; return; }
    // The save action records the first-use trust stated beside the fields.
    const write = targetWrite(original, form.draft(), form.secrets(), true);
    if (!write) { form.clearSecrets(); disposeEditor(); say("机器配置已保存，无需修改。"); render(); return; }
    busy = true; syncBusy();
    try {
      const version = original?.configVersion ?? 0;
      const saved = parseTargetEnvelope(await request(write.path, { method: write.method, body: write.body }), form.draft().targetId); guard();
      if (saved.configVersion !== version + 1 || saved.retiredAt !== null) throw new Error("unconfirmed save");
      for (const [key, value] of Object.entries(write.body)) if (!["expectedConfigVersion", "privateKey", "knownHosts", "confirmAcceptNew"].includes(key) && JSON.stringify(saved[key as keyof TargetRecord]) !== JSON.stringify(value)) throw new Error("unconfirmed config");
      form.clearSecrets(); disposeEditor(); putTarget(saved); ctx.notify("机器已保存"); say("机器已保存，可在右侧详情中测试 SSH。");
    } catch (error) {
      if (live() && editor === form) {
        blocked = conflict(error); latest = null;
        form.message.textContent = blocked ? "机器配置已变化。草稿保留，请重新读取后核对。" : "保存未确认，草稿已保留。请检查地址、用户和 SSH 私钥后重试。";
        if (blocked) editorRecovery();
      }
    } finally { busy = false; if (live()) render(); }
  }
  async function testLogin() {
    if (!live() || busy || !editor || !original || blocked) return;
    const form = editor, value = original;
    if (form.isDirty()) { form.message.textContent = "请先保存修改，再测试免密登录。"; return; }
    busy = true; syncBusy(); form.message.textContent = "正在测试免密登录…";
    try {
      const result = parseTargetLogin(await request(targetPath(value.targetId) + "/test-login", { method: "POST", body: { expectedConfigVersion: value.configVersion } }), value);
      guard(); logins.set(value.targetId, result);
      if (editor === form) form.message.textContent = result.status === "connected" ? "免密登录成功。" : result.status === "timed_out" ? "连接超时，请检查机器地址、端口及网络。" : "无法免密登录，请检查用户、SSH 密钥、主机密钥及网络。";
    } catch (error) { if (live() && editor === form) { logins.delete(value.targetId); blocked = conflict(error); form.message.textContent = "测试结果未确认，请重新读取机器配置后重试。"; if (blocked) editorRecovery(); } }
    finally { busy = false; render(); }
  }
  async function remove() {
    if (!live() || busy || !editor || !original || blocked) return;
    const value = original; busy = true; syncBusy();
    try {
      const answer = await ctx.dialogs.ask("移除机器？", `移除 ${value.displayName}（${endpoint(value)}）及其 Agent 分配。`, [["back", "取消"], ["remove", "确认移除"]], "back"); guard(); if (answer !== "remove") return;
      const saved = parseTargetEnvelope(await request(targetPath(value.targetId), { method: "DELETE", body: { expectedConfigVersion: value.configVersion } }), value.targetId);
      if (saved.retiredAt === null || saved.enabled || saved.configVersion !== value.configVersion + 1) throw new Error("unconfirmed removal");
      disposeEditor(); putTarget(saved); say("机器已移除。");
    } catch { if (live() && editor) { blocked = true; editor.message.textContent = "移除未确认，请重新读取机器配置。"; editorRecovery(); } }
    finally { busy = false; render(); }
  }
  async function beforeLeave(): Promise<boolean> {
    if (!live()) return true; if (busy) return false; if (!editor?.isDirty()) return true;
    busy = true; syncBusy();
    try { if (!await discard("离开机器管理？")) return false; disposeEditor(); return true; }
    catch { return !live(); } finally { busy = false; syncBusy(); }
  }
  render();
  return { node, refresh, beforeLeave, isDirty: () => live() && !!editor?.isDirty(), isBusy: () => live() && busy,
    dispose() { if (disposed) return; disposed = true; epoch++; md.dispose(); shell.dispose(); for (const controller of requests) controller.abort(); requests.clear(); ctx.dialogs.reset(); disposeEditor(); targets = []; logins.clear(); node.replaceChildren(); },
  };
}
