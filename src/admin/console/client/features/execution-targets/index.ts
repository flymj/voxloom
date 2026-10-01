import type { ApiOptions } from "../../core/api.ts";
import { button, check, el, note, status } from "../../ui/dom.ts";
import { loadAgents, type AgentRecord } from "../agents/model.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { canAssign, parseAssignments, parseBindingEnvelope, parseTargetEnvelope, parseTargets, targetWrite, validateTargetDraft, type Assignments, type TargetBinding, type TargetRecord } from "./model.ts";
import { endpoint, profileEditor, profileFacts, profileList } from "./view.ts";

interface AssignmentRow { agent: AgentRecord; facts: Assignments | null; desired: boolean; blocked: boolean; refreshed: boolean; notice: string }
const targetPath = (id: string) => `/ops/targets/${encodeURIComponent(id)}`;
const agentPath = (id: string) => `/ops/agents/${encodeURIComponent(id)}/targets`;
const conflict = (error: unknown) => !!error && typeof error === "object" && "status" in error && error.status === 409;

/** Configuration-only owner UI. Reads never bind; every write is an explicit,
 * individually confirmed CAS. No executor, probe, credential read or storage. */
export function createExecutionTargetsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "targets-page"), message = status(), listHost = el("div", "list-panel targets-list"), detailHost = el("section", "targets-detail"), toolbar = el("div", "targets-toolbar"), layout = el("div", "targets-layout");
  let disposed = false, busy = false, loading = false, loaded = false, stale = false, selection = 0, listEpoch = 0;
  let targets: TargetRecord[] = [], agents: AgentRecord[] = [], selectedId = "", selected: TargetRecord | null = null, selectedStale = false;
  let rows = new Map<string, AssignmentRow>();
  let editor: ReturnType<typeof profileEditor> | null = null, original: TargetRecord | null = null, editorBlocked = false, latest: TargetRecord | null = null;
  const requests = new Set<AbortController>();
  const live = () => !disposed && ctx.isCurrent();
  const guard = () => { if (!live()) throw new DOMException("Stale target page", "AbortError"); ctx.guard(); };
  const validSelection = (token: number) => live() && token === selection;
  const bindingOf = (row: AssignmentRow): TargetBinding | undefined => row.facts?.bindings.find(binding => binding.targetId === selectedId);
  const assigned = (row: AssignmentRow) => bindingOf(row)?.unboundAt === null;
  const assignmentsDirty = () => [...rows.values()].some(row => row.desired !== assigned(row));
  const dirty = () => !!editor?.isDirty() || assignmentsDirty();
  const say = (text: string) => { if (live()) message.textContent = text; };
  async function request(path: string, options: ApiOptions = {}): Promise<unknown> {
    guard(); const controller = new AbortController(); requests.add(controller);
    try { const result = await ctx.request(path, { ...options, signal: controller.signal }); guard(); if (controller.signal.aborted) throw new DOMException("Cancelled target read", "AbortError"); return result; }
    finally { requests.delete(controller); }
  }
  function abortRequests() { for (const controller of requests) controller.abort(); requests.clear(); }
  function action(label: string, run: () => void, unavailable = false, className = "button") {
    const control = button(label, () => { if (live() && control.isConnected && !busy && !control.disabled) run(); }, className);
    control.dataset.targetAction = "true"; control.dataset.unavailable = String(unavailable); control.disabled = busy || unavailable; return control;
  }
  function syncBusy() {
    if (!live()) return;
    for (const control of node.querySelectorAll<HTMLButtonElement>("button[data-target-action]")) control.disabled = busy || control.dataset.unavailable === "true";
    for (const control of detailHost.querySelectorAll<HTMLInputElement>("input")) control.disabled = busy || control.dataset.unavailable === "true";
    editor?.setBusy(busy, editorBlocked);
  }
  async function confirm(title: string, text: string, label: string): Promise<boolean> {
    guard(); const result = await ctx.dialogs.ask(title, text, [["back", "返回"], ["confirm", label]], "back"); guard(); return result === "confirm";
  }
  function renderList() {
    if (!live()) return; const epoch = listEpoch;
    listHost.replaceChildren();
    if (stale) listHost.append(note("数据已过期：保留上次公开事实，重新读取成功前不能修改。", "targets-warning"));
    if (!loaded && !stale) listHost.append(note("读取机器配置后，选择一个配置管理 Agent 分配。", "targets-empty"));
    else if (!targets.length && !stale) listHost.append(note("尚无机器配置。新建配置并明确分配给 Agent；保存不会连接机器。", "targets-empty"));
    else listHost.append(profileList(targets, selectedId, target => { if (live() && !busy && !editor && epoch === listEpoch) void choose(target.targetId); }));
    toolbar.replaceChildren(action("新建机器配置", () => openEditor(null), !loaded || stale || !!editor, "button primary"), action("重新读取资源", () => { void refresh(); }, loading || !!editor));
    syncBusy();
  }
  function rowUnavailable(row: AssignmentRow): boolean {
    if (stale || selectedStale || !selected || selected.retiredAt !== null || !row.facts) return true;
    const bound = bindingOf(row);
    if (bound?.unboundAt === null) {
      const eligibility = row.facts.eligibility.find(item => item.target.targetId === selectedId);
      if (!eligibility || eligibility.target.configVersion !== selected.configVersion || eligibility.target.enabled !== selected.enabled || eligibility.target.enforcement !== selected.enforcement) return true;
    }
    return false;
  }
  function renderDetail() {
    if (!live()) return; detailHost.replaceChildren(); const token = selection;
    if (!selected) { detailHost.append(note(selectedId ? "配置详情不可用或正在读取；分配操作已禁用。" : "选择机器配置，查看公开事实与 Agent 分配。", "targets-empty")); return; }
    detailHost.append(profileFacts(selected));
    if (selectedStale) detailHost.append(note("配置不可用或数据已过期。请重新读取资源后核对，不使用旧事实修改。", "targets-warning"));
    const actions = el("div", "buttons");
    actions.append(action(selected.retiredAt === null ? "编辑配置" : "重新创建配置", () => { if (validSelection(token) && selected) openEditor(selected); }, stale || selectedStale || !!editor));
    if (selected.retiredAt === null) actions.append(action("退役配置", () => { if (validSelection(token)) void retire(); }, stale || selectedStale || !!editor, "button danger"));
    detailHost.append(actions, el("h3", "", "Agent 分配"), note("多位 Agent 可共享此配置；每个 Agent 也可分配多个配置。没有独占机器锁。复选框只保留草稿，每行单独确认保存，不是原子批量操作。", "hint"));
    if (selected.retiredAt !== null) { detailHost.append(note("已退役配置不可分配。重新创建不会恢复旧分配。", "targets-warning")); syncBusy(); return; }
    if (!rows.size) detailHost.append(note("尚无可读取的 Agent。请先创建已启用的本地 exec Agent。", "hint"));
    for (const row of rows.values()) {
      const bound = bindingOf(row), active = assigned(row), unavailable = rowUnavailable(row), canBind = canAssign(row.agent, selected), section = el("div", "targets-assignment");
      const disabled = unavailable || (!active && !canBind);
      const checkbox = check("target-agent-" + row.agent.agentId, row.agent.displayName, row.desired, value => {
        if (!validSelection(token) || busy || !section.isConnected || disabled) return;
        row.desired = value; renderDetail();
      });
      const control = checkbox.querySelector<HTMLInputElement>("input")!; control.dataset.unavailable = String(disabled); control.disabled = busy || disabled;
      section.append(checkbox, note(`${active ? bound?.enabled ? "已分配" : "已分配但绑定停用" : "未分配"} · r${bound?.revision ?? 0} · ${row.agent.agentId}`, "targets-meta"));
      if (!canBind) section.append(note("新增分配需要启用的本地 exec Agent 和启用的配置；此处不会自动增加能力。", "hint"));
      const eligibility = row.facts?.eligibility.find(item => item.target.targetId === selectedId);
      if (eligibility) section.append(note(`配置资格：${eligibility.reason}（不是执行授权）`, "targets-meta"));
      if (unavailable) section.append(note("当前分配事实不可用，操作已禁用。", "targets-warning"));
      if (row.notice) section.append(note(row.notice, "targets-meta"));
      if (row.blocked) {
        section.append(note("此行写入未确认或版本变化；选择草稿保留，不会自动重放。", "targets-warning"));
        section.append(action(`接受 ${row.agent.displayName} 最新分配事实`, () => { if (!validSelection(token)) return; row.blocked = false; row.refreshed = false; renderDetail(); }, !row.refreshed || unavailable));
      }
      section.append(action(`保存 ${row.agent.displayName} 分配`, () => { if (validSelection(token)) void saveAssignment(row); }, unavailable || row.blocked || row.desired === active || (row.desired && !canBind)));
      detailHost.append(section);
    }
    syncBusy();
  }
  async function readRows(token: number, preserve: boolean) {
    // Bound read concurrency; every row fails closed independently.
    const next = new Map<string, AssignmentRow>(), id = selectedId, previous = rows;
    for (let offset = 0; offset < agents.length; offset += 8) {
      if (!validSelection(token)) return;
      await Promise.all(agents.slice(offset, offset + 8).map(async agent => {
        const old = previous.get(agent.agentId), intended = preserve && old && (old.desired !== assigned(old) || old.blocked);
        try {
          const facts = parseAssignments(await request(agentPath(agent.agentId)), agent.agentId); if (!validSelection(token)) return;
          const binding = facts.bindings.find(item => item.targetId === id), was = old?.facts?.bindings.find(item => item.targetId === id);
          const blocked = !!old?.blocked || (!!intended && (was?.revision ?? 0) !== (binding?.revision ?? 0));
          next.set(agent.agentId, { agent, facts, desired: intended ? old.desired : binding?.unboundAt === null, blocked, refreshed: blocked, notice: old?.notice ?? "" });
        } catch {
          if (!validSelection(token)) return;
          next.set(agent.agentId, { agent, facts: null, desired: intended ? old.desired : false, blocked: true, refreshed: false, notice: old?.notice ?? "分配读取失败；不会猜测当前绑定。" });
        }
      }));
    }
    if (validSelection(token)) rows = new Map(agents.flatMap(agent => { const row = next.get(agent.agentId); return row ? [[agent.agentId, row] as const] : []; }));
  }
  async function loadSelection(token: number, preserve: boolean) {
    try {
      const current = parseTargetEnvelope(await request(targetPath(selectedId) + "?includeRetired=true"), selectedId);
      if (!validSelection(token)) return;
      if (selected && current.configVersion < selected.configVersion) throw new Error("stale version");
      selected = current; selectedStale = false;
      if (current.retiredAt === null) await readRows(token, preserve); else rows.clear();
    } catch { if (validSelection(token)) { selectedStale = true; say("配置详情不可用；分配操作已禁用，请重新读取。"); } }
    if (validSelection(token)) { renderList(); renderDetail(); }
  }
  async function choose(id: string) {
    if (!live() || busy || editor || id === selectedId && selected && !selectedStale) return;
    if (assignmentsDirty()) {
      busy = true; syncBusy();
      try { if (!await confirm("切换机器配置", "切换会放弃尚未保存的分配选择；已确认的独立写入不会撤销。", "放弃选择并切换")) return; }
      catch { return; } finally { busy = false; syncBusy(); }
    }
    if (!live()) return; guard(); selection++; abortRequests(); selectedId = id; selected = null; selectedStale = false; rows.clear(); renderList(); renderDetail(); await loadSelection(selection, false);
  }
  async function refresh() {
    if (!live() || busy || loading || editor) return;
    loading = true; const epoch = ++listEpoch; renderList();
    try {
      const [nextTargets, nextAgents] = await Promise.all([request("/ops/targets?includeRetired=true").then(parseTargets), loadAgents(request)]);
      guard(); if (epoch !== listEpoch) return;
      for (const old of targets) { const next = nextTargets.find(item => item.targetId === old.targetId); if (next && next.configVersion < old.configVersion) throw new Error("stale version"); }
      targets = nextTargets; agents = nextAgents; loaded = true; stale = false; say("");
      if (selectedId) {
        // A missing/retired profile is never inferred to be enabled from an old list.
        if (!targets.some(target => target.targetId === selectedId)) { selectedStale = true; rows.clear(); }
        else await loadSelection(selection, true);
      }
    } catch { if (live() && epoch === listEpoch) { stale = true; say("读取失败或机器资源数据格式异常；保留上次事实，操作已禁用。"); } }
    finally { if (live() && epoch === listEpoch) { loading = false; renderList(); renderDetail(); } }
  }
  function openEditor(value: TargetRecord | null) {
    if (!live() || busy || editor || stale) return; guard(); original = value; latest = null; editorBlocked = false;
    editor = profileEditor(value, live, () => { void saveProfile(); }, () => { void closeEditor(); });
    editor.mount(node); syncBusy();
  }
  function disposeEditor() { editor?.dispose(); editor = null; original = null; latest = null; editorBlocked = false; }
  async function closeEditor() {
    if (!live() || busy || !editor) return;
    if (!editor.isDirty()) { disposeEditor(); syncBusy(); return; }
    busy = true; syncBusy();
    try {
      const answer = await ctx.dialogs.ask("放弃机器配置草稿？", "未保存的配置与只写入材料将清除。", [["stay", "保留草稿"], ["discard", "放弃草稿"]], "stay"); guard();
      if (answer === "discard") disposeEditor();
    } catch { /* Scope disposal owns cleanup. */ }
    finally { busy = false; syncBusy(); }
  }
  function editorRecovery() {
    if (!editor || !live()) return;
    editor.recovery.replaceChildren(action("重新读取配置", () => { void reloadEditor(); }));
    if (latest) {
      editor.recovery.append(note("最新公开事实如下；接受后仍保留你的原草稿。后续保存可能覆盖这些字段，请逐项核对。", "targets-warning"), profileFacts(latest));
      const creating = original === null || original.retiredAt !== null;
      const compatible = creating ? latest.retiredAt !== null : latest.retiredAt === null;
      if (!compatible) editor.recovery.append(note("配置已创建或已退役，不能将此草稿自动转换为另一种操作。关闭后从列表明确选择编辑或重新创建。", "targets-warning"));
      editor.recovery.append(action("接受最新版本并保留草稿", () => { if (!editor || !latest) return; original = latest; latest = null; editorBlocked = false; editor.recovery.replaceChildren(); editor.message.textContent = "已接受最新版本；请复核保留的草稿，再明确保存。"; syncBusy(); }, !compatible));
    }
    syncBusy();
  }
  async function reloadEditor() {
    if (!editor || busy || !live()) return; busy = true; latest = null; syncBusy();
    try {
      const id = original?.targetId ?? editor.draft().targetId.trim();
      const value = parseTargetEnvelope(await request(targetPath(id) + "?includeRetired=true"), id); guard();
      if (original && value.configVersion < original.configVersion) throw new Error("stale version"); latest = value;
    } catch { if (live() && editor) editor.message.textContent = "重新读取失败；草稿保留，不能接受未知版本。"; }
    finally { busy = false; editorRecovery(); }
  }
  function putTarget(value: TargetRecord) {
    targets = [...targets.filter(target => target.targetId !== value.targetId), value];
    selectedId = value.targetId; selected = value; selectedStale = false; loaded = true;
  }
  async function saveProfile() {
    if (!live() || busy || !editor || editorBlocked) return;
    const form = editor;
    const validation = validateTargetDraft(original, form.draft(), form.secrets());
    if (validation) { form.message.textContent = validation; return; }
    if (!targetWrite(original, form.draft(), form.secrets(), true)) { form.message.textContent = "没有配置变更；未发送写入。"; return; }
    if (form.draft().hostKeyPolicy === "accept-new" && !form.tofuConfirmed()) { form.message.textContent = "请明确确认此配置的首次使用信任（TOFU）；不代表已验证主机身份。"; return; }
    busy = true; syncBusy();
    try {
      const version = original?.configVersion ?? 0;
      // Never interpolate a secret, request body or raw exception into this dialog.
      const trust = form.draft().hostKeyPolicy === "accept-new" ? "使用首次使用信任（TOFU），不代表已验证主机身份。" : "保留严格主机验证要求。";
      if (!await confirm("确认保存机器配置", `基于配置 v${version} 保存当前草稿。填写私钥或替换 known_hosts 将轮换写入材料（内容不显示）。${trust} 仅保存配置，不测试连接、不授予任务权限。`, "确认保存")) return;
      guard(); if (editor !== form) return;
      const write = targetWrite(original, form.draft(), form.secrets(), form.tofuConfirmed()); if (!write) return;
      const saved = parseTargetEnvelope(await request(write.path, { method: write.method, body: write.body }), form.draft().targetId.trim()); guard();
      if (saved.configVersion !== version + 1 || saved.retiredAt !== null) throw new Error("unconfirmed save");
      for (const [key, value] of Object.entries(write.body)) if (!["expectedConfigVersion", "privateKey", "knownHosts", "confirmAcceptNew"].includes(key) && JSON.stringify(saved[key as keyof TargetRecord]) !== JSON.stringify(value)) throw new Error("unconfirmed config");
      form.clearSecrets(); disposeEditor(); putTarget(saved); selection++; rows.clear();
      ctx.notify("机器配置已保存；配置不代表已连接。"); say("机器配置已保存；尚未进行连接或权限探测。");
      await readRows(selection, false);
    } catch (error) {
      if (live() && editor === form) {
        editorBlocked = conflict(error); latest = null;
        form.message.textContent = editorBlocked ? "配置版本已变化。草稿保留；重新读取并明确接受最新版本后再保存，不会自动重发。" : "保存未确认。草稿保留；请检查配置，可明确重试。不会展示服务返回的敏感诊断。";
        if (editorBlocked) editorRecovery();
      }
    } finally { busy = false; if (live()) { syncBusy(); if (!editor) { renderList(); renderDetail(); } } }
  }
  async function retire() {
    if (!live() || busy || !selected || selectedStale || stale || selected.retiredAt !== null) return;
    const target = selected; busy = true; syncBusy();
    try {
      if (!await confirm("退役机器配置", `${endpoint(target)} · ${target.defaultCwd} · v${target.configVersion}。退役此配置将解除其分配，不代表停止已发出的执行。`, "确认退役")) return;
      const saved = parseTargetEnvelope(await request(targetPath(target.targetId), { method: "DELETE", body: { expectedConfigVersion: target.configVersion } }), target.targetId);
      if (saved.retiredAt === null || saved.enabled || saved.configVersion !== target.configVersion + 1) throw new Error("unconfirmed retirement");
      putTarget(saved); rows.clear(); say("配置已退役；不代表终止或回滚已发出的调用。");
    } catch { if (live()) { selectedStale = true; say("退役未确认。请重新读取资源并核对最新配置，再明确操作。"); } }
    finally { busy = false; if (live()) { renderList(); renderDetail(); } }
  }
  async function saveAssignment(row: AssignmentRow) {
    if (!live() || busy || rows.get(row.agent.agentId) !== row || row.blocked || rowUnavailable(row) || !selected || row.desired === assigned(row) || (row.desired && !canAssign(row.agent, selected))) return;
    const token = selection, id = selectedId, desired = row.desired, revision = bindingOf(row)?.revision ?? 0;
    busy = true; syncBusy();
    try {
      if (!await confirm(desired ? "分配机器配置" : "解除机器分配", `${row.agent.displayName} · ${endpoint(selected)} · ${selected.defaultCwd} · v${selected.configVersion} · 绑定 r${revision}。仅修改这一行，不修改其他 Agent 或配置，不添加能力或执行授权。`, desired ? "确认分配" : "确认解除分配")) return;
      guard(); if (!validSelection(token)) return;
      const saved = parseBindingEnvelope(await request(`${agentPath(row.agent.agentId)}/${encodeURIComponent(id)}`, { method: desired ? "POST" : "DELETE", body: { expectedRevision: revision, ...(desired ? { enabled: true } : {}) } }), row.agent.agentId, id);
      if (saved.revision !== revision + 1 || (saved.unboundAt === null) !== desired || saved.enabled !== desired) throw new Error("unconfirmed assignment");
      row.facts = { bindings: [...(row.facts?.bindings ?? []).filter(item => item.targetId !== id), saved], eligibility: row.facts?.eligibility ?? [] };
      row.notice = `${row.agent.displayName}：${desired ? "已分配" : "已解除分配"} · r${saved.revision}`; row.blocked = false;
      say("此行分配已确认；其他未保存选择仍为草稿。不会进行批量重放。");
      await readRows(token, true);
    } catch {
      if (validSelection(token)) {
        row.blocked = true; row.refreshed = false; row.notice = `${row.agent.displayName}：本次分配写入未确认。已确认的其他行不会撤销。`;
        say("部分独立操作未确认。已确认的行保留，正在重新读取事实；剩余选择不会自动重发。");
        // Refresh factual revisions, preserving each unsaved intention. An
        // explicit review remains mandatory even when the refresh succeeds.
        await loadSelection(token, true);
      }
    } finally { busy = false; if (validSelection(token)) renderDetail(); syncBusy(); }
  }
  async function beforeLeave(): Promise<boolean> {
    if (!live()) return true; if (busy) return false; if (!dirty()) return true;
    busy = true; syncBusy();
    try {
      const answer = await ctx.dialogs.ask("离开机器资源？", "未保存的配置、只写入材料和分配选择将清除；已确认的独立操作不会撤销。", [["stay", "保留草稿"], ["discard", "放弃草稿"]], "stay");
      if (!live()) return true; guard(); if (answer !== "discard") return false;
      disposeEditor(); for (const row of rows.values()) row.desired = assigned(row); return true;
    } catch { return !live(); } finally { busy = false; syncBusy(); }
  }
  node.append(el("h1", "", "机器资源"), note("按主机、执行账号与工作目录管理可复用配置；同一主机可以有多个独立配置。", "hint"), note("当前仅支持配置管理。执行器尚不可用；连接测试与只读权限探测尚不可用；手动效果审批尚不可用。凭据配置不代表已连接。", "targets-phase"), toolbar, message);
  layout.append(listHost, detailHost); node.append(layout); renderList(); renderDetail();
  return { node, refresh, beforeLeave, isDirty: () => live() && dirty(), isBusy: () => live() && busy,
    dispose() { if (disposed) return; disposed = true; selection++; listEpoch++; abortRequests(); ctx.dialogs.reset(); disposeEditor(); rows.clear(); agents = []; targets = []; selected = null; node.replaceChildren(); },
  };
}
