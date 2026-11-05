import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";
import { drawer, pageShell, relativeTime, statusBadge, type Drawer } from "../../ui/index.ts";
import { agentEditHash } from "../../core/routes.ts";
import {
  AUTH_LABEL, exportError, MISSING_LABEL, parseExport, parseExports, STATE_KIND, STATE_LABEL, type ExportMcp, type ExportView,
} from "../agents/export-model.ts";

const API = "/agent-exports";

interface ImportResult { agentId: string; displayName: string; mcp: Array<{ serverId: string; platformServerId: string; credentialState: "none" | "credential_missing" }> }
function parseResult(value: unknown): ImportResult | null {
  const row = (value ?? {}) as { agent?: { agentId?: unknown; displayName?: unknown }; mcp?: unknown };
  if (typeof row.agent?.agentId !== "string") return null;
  const mcp = Array.isArray(row.mcp) ? row.mcp.flatMap((item: Record<string, unknown>) => item && typeof item.serverId === "string"
    ? [{ serverId: item.serverId, platformServerId: typeof item.platformServerId === "string" ? item.platformServerId : item.serverId, credentialState: item.credentialState === "credential_missing" ? "credential_missing" as const : "none" as const }] : []) : [];
  return { agentId: row.agent.agentId, displayName: typeof row.agent.displayName === "string" ? row.agent.displayName : row.agent.agentId, mcp };
}

/** Agent 导入 (operator): accounts' exported Agent snapshots, their missing model / credential state, import and reject. */
export function createAgentImportsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page vl-page"), message = status(), list = el("div");
  node.dataset.design = "v2";
  const operator = ctx.session.operator;
  let disposed = false, loading = false, acting = false, epoch = 0, updatedAt: number | null = null;
  let rows: ExportView[] = [], panel: Drawer | undefined;
  const shell = pageShell({ title: "Agent 导入", subtitle: "账号导出给平台的 Agent 快照。导入后是独立的平台 Agent，不与源 Agent 同步。", refresh: { onClick: () => { void refresh(); }, updatedAt: () => updatedAt } });
  node.append(shell.el, message, list);
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || operator !== ctx.session.operator) { dispose(); return false; }
    return operator;
  }
  function dispose() { if (disposed) return; disposed = true; epoch++; panel?.close(); panel = undefined; shell.dispose(); node.replaceChildren(); }

  function missingBadges(row: ExportView): HTMLElement {
    const box = el("span");
    if (!row.readable) box.append(statusBadge("error", "导出包不可读"));
    for (const item of row.missing) box.append(statusBadge("warn", `${MISSING_LABEL[item.kind]} ${item.id}`), " ");
    if (row.readable && row.missing.length === 0) box.append("—");
    return box;
  }
  function render() {
    list.replaceChildren();
    if (rows.length === 0) { list.append(note("还没有账号导出 Agent。")); return; }
    const table = el("table", "agents-table fluid"), head = el("tr");
    for (const label of ["Agent", "所有者", "状态", "缺项", "技能", "MCP", "知识库", "提交", ""]) head.append(el("th", "", label));
    table.append(head);
    for (const row of rows) {
      const tr = el("tr"), state = el("td"), actions = el("td");
      state.append(statusBadge(STATE_KIND[row.state], STATE_LABEL[row.state]));
      if (row.state === "rejected" && row.reason) state.append(" ", el("span", "vr-muted", row.reason));
      if (row.state === "submitted") actions.append(button("导入", () => { if (current()) openImport(row); }, "button small primary"), " ", button("拒绝", () => { if (current()) openReject(row); }, "button small"));
      if (row.state === "imported" && row.platformAgentId) actions.append(button("查看平台 Agent", () => { if (current()) ctx.navigate(agentEditHash(row.platformAgentId!)); }, "button small"));
      tr.append(el("td", "", row.displayName), el("td", "", row.ownerName ?? "—"), state, el("td"), el("td", "", String(row.skills.length)), el("td", "", String(row.mcp.length)),
        el("td", "", String(row.knowledge.length)), el("td", "", row.createdAt ? relativeTime(row.createdAt) : ""), actions);
      tr.children[3]!.append(missingBadges(row));
      table.append(tr);
    }
    list.append(tableScroll(table));
  }
  async function refresh() {
    if (!current() || loading) return;
    const ticket = ++epoch; loading = true;
    try {
      const value = await ctx.request(API);
      if (!current() || ticket !== epoch) return;
      rows = parseExports(value); updatedAt = Date.now(); shell.tick(); message.textContent = ""; render();
    } catch (error) { if (current() && ticket === epoch) message.textContent = exportError(error); }
    finally { if (ticket === epoch) loading = false; }
  }
  function mcpLine(server: ExportMcp): HTMLElement {
    const li = el("li"); li.append(`${server.label} · ${server.url} · ${AUTH_LABEL[server.authKind] ?? server.authKind} · ${server.readOnly ? "只读" : "可写"} `);
    if (server.credentialState === "credential_missing") li.append(statusBadge("warn", "缺凭据，导入后请到 MCP 页认证"));
    return li;
  }
  function closePanel() { const old = panel; panel = undefined; old?.close(); }

  function openImport(row: ExportView) {
    closePanel();
    const live = () => panel === handle && current();
    const handle = drawer({ title: `导入 Agent · ${row.displayName}`, width: 640, onClose: () => { if (panel === handle) panel = undefined; } });
    panel = handle;
    const text = status(), nameInput = el("input"), modelSelect = el("select");
    const backupSelect = el("select"); backupSelect.id = "import-backup-model";
    const keepBackup = el("option", "", row.backupModel ? `沿用备用模型（${row.backupModel.modelId}）` : "不使用备用模型"); keepBackup.value = ""; backupSelect.append(keepBackup);
    const noBackup = el("option", "", "关闭备用模型"); noBackup.value = "__none__"; backupSelect.append(noBackup);
    nameInput.id = "import-name"; nameInput.name = "import-name"; nameInput.value = row.displayName; nameInput.maxLength = 120;
    modelSelect.id = "import-model"; modelSelect.name = "import-model";
    const modelMissing = row.model?.resolved.kind === "model_missing";
    const sections: HTMLElement[] = [];
    const block = (title: string, ...children: Array<HTMLElement | string>) => { const box = el("section", "panel"); box.append(el("h3", "", title)); for (const c of children) box.append(typeof c === "string" ? note(c) : c); sections.push(box); };
    if (!row.readable) { handle.body.append(note("导出包无法读取，不能导入；请拒绝或让所有者重新导出。")); handle.footer.append(button("关闭", () => handle.close())); return; }
    const modelNote = el("p");
    if (row.model !== null) modelNote.append(`${row.model.modelId} `, row.model.resolved.kind === "model_missing" ? statusBadge("warn", "私有模型，必须另选平台模型") : statusBadge("ok", row.model.resolved.kind === "platform-default" ? "平台默认模型" : `平台模型 ${row.model.resolved.modelId}`));
    const nameLabel = el("label", "field-label", "平台 Agent 名称"); nameLabel.setAttribute("for", nameInput.id);
    const modelLabel = el("label", "field-label", modelMissing ? "选择平台模型（必选）" : "平台模型"); modelLabel.setAttribute("for", modelSelect.id);
    block("基本", nameLabel, nameInput, modelNote, modelLabel, modelSelect);
    const backupLabel = el("label", "field-label", "备用模型"); backupLabel.setAttribute("for", backupSelect.id);
    block("备用模型", backupLabel, backupSelect, row.backupModel?.resolved.kind === "model_missing" ? "原备用模型为私有模型，请另选平台模型或明确关闭。" : "备用模型在主模型失败后继续同一任务。");
    block(`技能（${row.skills.length}）`, ...(row.skills.length ? [Object.assign(el("ul", "export-list"), {})] : ["（无）"]));
    if (row.skills.length) { const ul = sections[sections.length - 1]!.querySelector("ul")!; for (const s of row.skills) ul.append(el("li", "", `${s.name} · ${s.digest.slice(0, 8)}${s.archived ? "" : " · 缺技能包"}`)); }
    const mcpList = el("ul", "export-list"); for (const s of row.mcp) mcpList.append(mcpLine(s));
    block(`MCP 服务（${row.mcp.length}）`, ...(row.mcp.length ? [mcpList, "平台上还没有同地址服务时按配置创建（不含凭据，未认证前不可用）。"] : ["（无）"]));
    block(`知识库（${row.knowledge.length}）`, row.knowledge.length ? row.knowledge.map(k => k.kbId).join("、") + " —— 所有者开放的只读检索，所有者可随时撤回。" : "未带知识库。");
    if (row.note) block("所有者的说明", row.note);
    handle.body.append(text, ...sections);
    let models: string[] = [];
    void (async () => {
      try {
        const value = await ctx.request(`${API}/models`);
        if (!live()) return;
        models = Array.isArray((value as { models?: unknown } | null)?.models) ? (value as { models: unknown[] }).models.filter((m): m is string => typeof m === "string") : [];
        if (!modelMissing) { const keep = el("option", "", row.model?.resolved.kind === "model_missing" || row.model === null ? "" : `沿用导出模型（${row.model.resolved.modelId}）`); keep.value = ""; modelSelect.append(keep); }
        else { const pick = el("option", "", "请选择…"); pick.value = ""; modelSelect.append(pick); }
        for (const id of models) { const option = el("option", "", id); option.value = id; modelSelect.append(option); }
        for (const id of models) { const option = el("option", "", id); option.value = id; backupSelect.append(option); }
      } catch (error) { if (live()) text.textContent = exportError(error); }
    })();
    const submit = button("导入为平台 Agent", () => { void run(); }, "button primary");
    handle.footer.append(button("取消", () => handle.close()), submit);
    async function run() {
      if (!live() || acting) return;
      const modelId = modelSelect.value;
      if (modelMissing && modelId === "") { text.textContent = "这个 Agent 用的是私有模型，请先选一个平台模型。"; return; }
      if (row.backupModel?.resolved.kind === "model_missing" && backupSelect.value === "") { text.textContent = "请选择平台备用模型，或明确关闭备用模型。"; return; }
      acting = true; handle.setBusy(true); text.textContent = "正在导入…";
      try {
        const value = await ctx.request(`${API}/${encodeURIComponent(row.exportId)}/import`, { method: "POST", body: {
          ...(modelId ? { modelId } : {}), ...(nameInput.value.trim() && nameInput.value.trim() !== row.displayName ? { displayName: nameInput.value.trim() } : {}),
          ...(backupSelect.value ? { backupModelId: backupSelect.value === "__none__" ? null : backupSelect.value } : {}),
        } });
        if (!live()) return;
        const result = parseResult(value);
        if (result === null) { text.textContent = "导入结果无法识别，请刷新确认。"; return; }
        renderResult(handle, result);
      } catch (error) { if (live()) text.textContent = exportError(error); }
      finally { acting = false; if (live()) handle.setBusy(false); if (current()) await refresh(); }
    }
  }
  function renderResult(handle: Drawer, result: ImportResult) {
    handle.body.replaceChildren(); handle.footer.replaceChildren();
    const box = el("section", "panel"); box.append(el("h3", "", "已导入"), note(`平台 Agent「${result.displayName}」已创建。`));
    const missing = result.mcp.filter(s => s.credentialState === "credential_missing");
    if (missing.length) {
      const ul = el("ul", "export-list");
      for (const s of missing) ul.append(el("li", "", `${s.platformServerId}：缺凭据，请到 MCP 页认证`));
      box.append(ul);
    }
    handle.body.append(box);
    handle.footer.append(button("关闭", () => handle.close()));
    if (missing.length) handle.footer.append(button("去 MCP 页认证", () => { handle.close(); ctx.navigate("#supply/mcp"); }));
    handle.footer.append(button("打开平台 Agent", () => { handle.close(); ctx.navigate(agentEditHash(result.agentId)); }, "button primary"));
  }
  function openReject(row: ExportView) {
    closePanel();
    const live = () => panel === handle && current();
    const handle = drawer({ title: `拒绝导出 · ${row.displayName}`, width: 480, onClose: () => { if (panel === handle) panel = undefined; } });
    panel = handle;
    const reason = el("textarea"); reason.id = "reject-reason"; reason.name = "reject-reason"; reason.rows = 4; reason.maxLength = 1000; reason.placeholder = "拒绝原因（所有者可见，可选）";
    const text = status();
    handle.body.append(note("拒绝后所有者的导出标记为已拒绝，随包开放的知识库同时收回。"), reason, text);
    handle.footer.append(button("取消", () => handle.close()), button("拒绝", () => { void run(); }, "button primary"));
    async function run() {
      if (!live() || acting) return;
      acting = true; handle.setBusy(true);
      try {
        const value = await ctx.request(`${API}/${encodeURIComponent(row.exportId)}/reject`, { method: "POST", body: reason.value.trim() ? { reason: reason.value.trim() } : {} });
        if (!live()) return;
        if (parseExport((value as { export?: unknown } | null)?.export) === null) { text.textContent = "结果无法识别，请刷新确认。"; return; }
        handle.close();
      } catch (error) { if (live()) text.textContent = exportError(error); }
      finally { acting = false; if (current()) await refresh(); }
    }
  }
  return {
    node, refresh, dispose, isDirty: () => false, isBusy: () => loading || acting,
    async beforeLeave() { if (!current()) return true; if (acting) return false; closePanel(); return true; },
  };
}
