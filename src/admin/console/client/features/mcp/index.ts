import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el } from "../../ui/dom.ts";
import { dataTable, emptyState, errorBar, masterDetail, pageShell, relativeTime, statusBadge, toast, type MenuItem } from "../../ui/index.ts";
import { isCancelled, putServer, serverPath } from "./actions.ts";
import type { CredentialPartRef } from "./credential-lines.ts";
import { openCredentialDrawer } from "./credential-drawer.ts";
import { renderDetail, statusView, type ToolsState } from "./detail.ts";
import { openServerDrawer } from "./form-drawer.ts";
import { describeMcpError, REASON_TEXT } from "./messages.ts";
import { countsText, hostOf, levelRank, needsAttention, parseServers, parseTested, parseTools, putBody, usedCount, usedNames, type Level, type McpServer } from "./model.ts";

const STATE_FILTER = [{ value: "", label: "全部" }, { value: "ok", label: "已连接" }, { value: "attention", label: "需处理" }, { value: "unchecked", label: "未检查" }];

/** The MCP page (spec §4.2): server list with cached status, detail pane with credentials and per-tool levels, add / edit / credential drawers. */
export function createMcpPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page vl-page vm-page"); node.dataset.feature = "mcp";
  let servers: McpServer[] | null = null, loadFailed = false, loading = false, disposed = false, busy = false, epoch = 0;
  let updatedAt: number | null = null, search = "", stateFilter = "", selectedId: string | null = null;
  let editLevels = false, pending: { tool: string; level: Level } | null = null;
  const toolsCache = new Map<string, ToolsState>();
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;

  const shell = pageShell({
    title: "MCP", subtitle: "",
    primary: { label: "添加 MCP 服务", onClick: () => openAdd() },
    refresh: { onClick: () => { void load("all"); }, updatedAt: () => updatedAt },
  });
  const errorHost = el("div", "vm-errors");
  const emptyBox = el("div");
  const rowsOf = (): McpServer[] => {
    const q = search.trim().toLowerCase();
    return (servers ?? []).filter(s => (!q || (s.label + " " + s.serverId + " " + s.url).toLowerCase().includes(q))
      && (stateFilter === "" || (stateFilter === "ok" ? s.status.state === "connected" : stateFilter === "attention" ? needsAttention(s) : s.status.state === "unchecked")));
  };
  const table = dataTable<McpServer>({
    columns: [
      { key: "name", label: "名称 / 地址", render: s => { const c = el("div", "vm-name"); c.append(el("strong", "", s.label), el("span", "muted mono", hostOf(s.url))); return c; } },
      { key: "status", label: "状态", render: s => {
        const c = el("div", "vm-statuscell"), v = statusView(s);
        c.append(statusBadge(v.kind, v.text));
        if (s.status.checkedAt !== null) c.append(el("span", "muted", relativeTime(s.status.checkedAt)));
        if (s.status.state === "missing_credential") c.append(button("配置凭据", () => openCredential(s), "button small text"));
        return c;
      } },
      { key: "tools", label: "工具", render: s => countsText(s.status.counts) },
      { key: "used", label: "用于", render: s => { const c = el("span", "", String(usedCount(s))); const names = usedNames(s); if (names.length) c.title = names.join("、"); return c; } },
    ],
    rows: [], rowId: s => s.serverId, empty: emptyBox,
    onSelect: id => md.select(id),
    rowMenu: s => [
      { label: "测试连接", onClick: () => { void test(s); } }, { label: "编辑", onClick: () => openEdit(s) },
      { label: "凭证", onClick: () => openCredential(s), disabled: s.auth.kind === "none" }, { label: "删除", onClick: () => { void remove(s); }, danger: true },
    ] satisfies MenuItem[],
    filterBar: { search: { placeholder: "搜索名称、标识或地址", onChange: v => { search = v; paintRows(); } },
      filters: [{ key: "state", label: "状态", options: STATE_FILTER, onChange: v => { stateFilter = v; paintRows(); } }], counts: "" },
  });
  const detailHost = el("div", "vm-detail-host");
  const md = masterDetail({ list: table.el, detail: detailHost, minListWidth: 440, drawerTitle: "MCP 服务详情" });
  node.append(shell.el, errorHost, md.el);
  md.onSelect(id => { selectedId = id; editLevels = false; pending = null; table.select(id); paintDetail(); const s = selected(); if (s) void loadTools(s, false); });

  const selected = (): McpServer | null => (servers ?? []).find(s => s.serverId === selectedId) ?? null;
  const fail = (error: unknown) => { const d = describeMcpError(error); toast("error", d.message); };

  function paintEmpty() {
    emptyBox.replaceChildren(
      loading && servers === null ? el("p", "vl-empty-text", "正在读取 MCP 服务…")
        : loadFailed && servers === null ? errorBar({ message: "MCP 服务列表读取失败，状态未知。", retry: () => { void load("stale"); } })
        : (servers ?? []).length ? el("p", "vl-empty-text", "没有符合条件的服务。")
        : emptyState({ message: "MCP 是 Agent 调用外部工具的服务。添加后可先读取并确认每个工具的读写级别，再交给 Agent 使用。", action: { label: "添加 MCP 服务", onClick: () => openAdd() } }));
  }
  function paintRows() {
    const all = servers ?? [], rows = rowsOf();
    paintEmpty(); table.setRows(rows);
    if (selectedId !== null) table.select(selectedId);
    const attention = all.filter(needsAttention).length;
    table.setCounts(`${rows.length} 个` + (attention ? ` · ${attention} 需处理` : ""));
    shell.setSubtitle(servers === null ? "" : `${all.length} 个服务 · ${all.filter(s => s.status.state === "connected").length} 可用 · ${attention} 需处理`);
    shell.tick();
  }
  function paintDetail() {
    const s = selected();
    if (!s) { detailHost.replaceChildren(el("p", "vl-empty-text vm-placeholder", "选择左侧的服务查看详情。")); return; }
    const tools = toolsCache.get(s.serverId) ?? { kind: "loading" as const, tools: [], error: "" };
    detailHost.replaceChildren(renderDetail({ server: s, tools, editLevels, pending, busy }, {
      test: () => { void test(s); }, edit: () => openEdit(s), credential: () => openCredential(s), remove: () => { void remove(s); },
      rotate: () => openCredential(s), clear: part => { void clearPart(s, part); },
      toggleEdit: () => { editLevels = !editLevels; pending = null; paintDetail(); },
      setLevel: (tool, level) => { void setLevel(s, tool, level); }, confirmLevel: () => { void confirmLevel(s); }, cancelLevel: () => { pending = null; paintDetail(); },
      setBlocked: (tool, blocked) => { void setBlocked(s, tool, blocked); }, setWrite: allow => { void mutate(s, { readOnly: !allow }); }, retryTools: () => { void loadTools(s, true); },
    }));
  }

  // --- data ------------------------------------------------------------------------------------------------------
  async function load(mode: "stale" | "all" | ""): Promise<void> {
    if (!current()) return;
    const scope = ++epoch; loading = true; loadFailed = false; errorHost.replaceChildren(); if (servers === null) paintEmpty();
    try {
      const list = parseServers(await ctx.request("/mcp/servers" + (mode ? "?refresh=" + mode : "")));
      if (!current() || scope !== epoch) return;
      servers = list; updatedAt = Date.now();
      if (selectedId !== null && !list.some(s => s.serverId === selectedId)) { selectedId = null; md.select(null); }
    } catch (error) {
      if (!current() || scope !== epoch) return;
      loadFailed = true;
      const d = describeMcpError(error);
      errorHost.replaceChildren(errorBar({ code: d.detail, message: d.message, retry: () => { void load("stale"); } }));
    } finally { if (scope === epoch) loading = false; }
    if (!current()) return;
    paintRows(); paintDetail();
  }
  const refreshAfterChange = async () => { toolsCache.clear(); await load("stale"); const s = selected(); if (s) void loadTools(s, true); };

  async function loadTools(s: McpServer, force: boolean): Promise<void> {
    const have = toolsCache.get(s.serverId);
    if (have && !force && have.kind !== "loading") { paintDetail(); return; }
    if (s.credential.state === "missing" || s.credential.state === "partial") { toolsCache.set(s.serverId, { kind: "needs_credential", tools: [], error: "" }); paintDetail(); return; }
    const mine: ToolsState = { kind: "loading", tools: [], error: "" }; toolsCache.set(s.serverId, mine); paintDetail();
    try {
      const tools = parseTools(await ctx.request(serverPath(s.serverId) + "/tools"));
      if (!current() || toolsCache.get(s.serverId) !== mine) return;
      toolsCache.set(s.serverId, { kind: "ready", tools, error: "" });
    } catch (error) {
      if (!current() || toolsCache.get(s.serverId) !== mine) return;
      toolsCache.set(s.serverId, { kind: "error", tools: [], error: describeMcpError(error).message });
    }
    paintDetail();
  }

  // --- mutations -------------------------------------------------------------------------------------------------
  async function mutate(s: McpServer, patch: { readOnly?: boolean; levels?: Record<string, Level>; deny?: string[] }, ack: string[] = []): Promise<void> {
    if (!current() || busy) return;
    busy = true; paintDetail();
    try {
      await putServer(ctx, s.serverId, putBody(s, patch), ack);
      if (!current()) return;
      pending = null; busy = false;
      await refreshAfterChange();
    } catch (error) {
      if (!current()) return;
      if (!isCancelled(error)) fail(error);
    } finally { busy = false; if (current()) paintDetail(); }
  }
  async function setLevel(s: McpServer, tool: string, level: Level): Promise<void> {
    const state = toolsCache.get(s.serverId), t = state?.tools.find(x => x.name === tool);
    if (!t) return;
    if (level === t.level) { pending = null; paintDetail(); return; }
    if (levelRank(level) < levelRank(t.level)) { pending = { tool, level }; paintDetail(); return; }
    await applyLevel(s, tool, level, []);
  }
  async function confirmLevel(s: McpServer): Promise<void> {
    if (pending) await applyLevel(s, pending.tool, pending.level, ["tool_level:" + pending.tool]);
  }
  async function applyLevel(s: McpServer, tool: string, level: Level, ack: string[]): Promise<void> {
    const t = toolsCache.get(s.serverId)?.tools.find(x => x.name === tool);
    const levels = { ...s.tools.levels };
    if (t && level === t.declaredLevel && t.levelSource !== "legacy_confirm") delete levels[tool]; else levels[tool] = level;
    await mutate(s, { levels }, ack);
  }
  async function setBlocked(s: McpServer, tool: string, blocked: boolean): Promise<void> {
    await mutate(s, { deny: blocked ? [...new Set([...s.tools.deny, tool])] : s.tools.deny.filter(x => x !== tool) });
  }

  async function test(s: McpServer): Promise<void> {
    if (!current()) return;
    toast("neutral", "正在测试「" + s.label + "」…", { ttlMs: 1500 });
    try {
      const r = parseTested(await ctx.request(serverPath(s.serverId) + "/test", { method: "POST", body: {} }));
      if (!current()) return;
      if (r.ok) toast("ok", `连接成功，共 ${r.toolCount} 个工具`); else toast("error", REASON_TEXT[r.reason] ?? REASON_TEXT["invalid_response"]!);
      await load("");
    } catch (error) { if (current()) fail(error); }
  }
  async function remove(s: McpServer): Promise<void> {
    if (!current() || busy) return;
    const yes = await ctx.dialogs.ask("删除 MCP 服务", "删除「" + s.label + "」（" + s.serverId + "）及其已保存的凭据。", [["cancel", "取消"], ["yes", "确认删除"]] as const, "cancel");
    if (!current() || yes !== "yes") return;
    try {
      await ctx.request(serverPath(s.serverId), { method: "DELETE", body: {} });
      if (!current()) return;
      toast("ok", "已删除「" + s.label + "」"); ctx.notify("已删除 MCP 服务「" + s.label + "」。");
      if (selectedId === s.serverId) { selectedId = null; md.select(null); }
      toolsCache.delete(s.serverId); await load("");
    } catch (error) {
      if (!current()) return;
      const e = error as { code?: unknown; extra?: { agents?: unknown } } | null;
      if (e?.code === "in_use") {
        const agents = [...new Set([...(Array.isArray(e.extra?.agents) ? e.extra!.agents as string[] : []), ...s.usedBy.agents.map(a => a.name)])];
        const groups = s.usedBy.installations.map(i => i.label);
        const parts = [agents.length ? "助手：" + agents.join("、") : "", groups.length ? "群会话：" + groups.join("、") : ""].filter(Boolean);
        await load("");
        errorHost.replaceChildren(errorBar({ code: "in_use", message: `无法删除「${s.label}」，仍被使用。${parts.join("；")}。请先取消这些关联。` }));
      } else fail(error);
    }
  }
  async function clearPart(s: McpServer, part: CredentialPartRef): Promise<void> {
    const what = part.kind === "header" ? "请求头「" + part.name + "」的值" : "「" + s.label + "」已保存的全部凭据";
    const yes = await ctx.dialogs.ask("清除凭据", "清除" + what + "后，需要重新配置才能使用。", [["cancel", "取消"], ["yes", "确认清除"]] as const, "cancel");
    if (!current() || yes !== "yes") return;
    try {
      await ctx.request(serverPath(s.serverId) + "/credential", { method: "POST", body: part.kind === "header" ? { clearHeaders: [part.name] } : { clear: true } });
      if (!current()) return;
      toast("ok", "凭据已清除"); await refreshAfterChange();
    } catch (error) { if (current()) fail(error); }
  }

  // --- drawers ---------------------------------------------------------------------------------------------------
  function openCredential(s: McpServer, autoBegin = false) {
    if (!current()) return;
    openCredentialDrawer({ ctx, server: s, alive: current, autoBegin, onDone: () => { void refreshAfterChange(); } });
  }
  function openForm(s?: McpServer) {
    if (!current() || servers === null) return;
    openServerDrawer({
      ctx, servers, server: s, alive: current,
      onRotate: (server) => openCredential(server), onClear: (server, part) => { void clearPart(server, part); },
      onSaved: ({ serverId, created, authorize }) => {
        void (async () => {
          toolsCache.delete(serverId); await load("stale");
          if (!current()) return;
          const saved = (servers ?? []).find(x => x.serverId === serverId);
          if (created && saved) { md.select(serverId); table.select(serverId); }
          toast("ok", created ? "已添加「" + (saved?.label ?? serverId) + "」" : "已保存"); ctx.notify(created ? "MCP 服务已添加。" : "MCP 服务已保存。");
          if (authorize && saved) openCredential(saved, true);
        })();
      },
    });
  }
  const openAdd = () => openForm();
  const openEdit = (s: McpServer) => openForm(s);

  paintRows(); paintDetail();
  return {
    node, refresh: () => load("stale"),
    isDirty: () => false, isBusy: () => busy || loading,
    beforeLeave: async () => true,
    dispose() { disposed = true; epoch++; shell.dispose(); md.dispose(); node.replaceChildren(); },
  };
}
