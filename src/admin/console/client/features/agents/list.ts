import { servicePortrait, serviceProfileSummary } from "./service-profile.ts";
import { button, el, note } from "../../ui/dom.ts";
import { dataTable, emptyState, masterDetail, pageShell, statusBadge } from "../../ui/index.ts";
import { kindName, type AgentDraft, type AgentRecord } from "./model.ts";

export interface ListFilters { search: string; kind: string; enabled: string }

/** 「类型」 column text (R11: Agents no longer carry capability packs). */
export function kindText(agent: Pick<AgentDraft, "kind">): string {
  return kindName(agent.kind);
}

/**
 * Agents list (spec §6.2): table 名称 | 状态 | 模型 | 类型 | 用于会话, a summary pane for the selected row with
 * 编辑 / 配置助手 / 停用, and 创建 Agent as the one primary action. Shared by participants and the operator
 * (the operator also gets 删除 through `remove`). Never redirects into an editor.
 */
export function createAgentList(filters: ListFilters, actions: {
  title?: string; remove?(agent: AgentRecord): void; create(): void; reload(): void; select(id: string | null): void;
  edit(id: string): void; toggle(agent: AgentRecord): void; assistant(id: string): void;
  share?(agent: AgentRecord): void;
  /** Active session bindings of an Agent; null while unknown, absent when the audience has none (operator). */
  sessionCount?(agentId: string): number | null;
}) {
  const node = el("section", "page vl-page va-list-page"); node.dataset.design = "v2";
  // The operator gets the studio list: capability column and inline actions instead of a row menu.
  const operator = !!actions.remove;
  if (operator) node.dataset.layout = "studio";
  let records: AgentRecord[] = [], selected: string | null = null, loading = false, busy = false, loaded = false, updatedAt: number | null = null, syncing = false;
  const shell = pageShell({
    title: actions.title ?? "Agents", subtitle: "配置助手的模型、指令与能力。保存配置不会运行 Agent 或发送消息。",
    primary: { label: "创建 Agent", onClick: () => actions.create() },
    refresh: { onClick: () => actions.reload(), updatedAt: () => updatedAt },
  });
  const message = el("p", "message"); message.setAttribute("role", "status"); message.setAttribute("aria-live", "polite"); message.hidden = true;
  const emptyBox = el("div");
  const sessions = (agent: AgentRecord): string => {
    if (!actions.sessionCount) return "—";
    const count = actions.sessionCount(agent.agentId);
    return count === null ? "—" : `${count} 个会话`;
  };
  const rowsOf = (): AgentRecord[] => {
    const query = filters.search.trim().toLocaleLowerCase();
    return records.filter(agent => (!query || (agent.displayName + " " + agent.modelId).toLocaleLowerCase().includes(query))
      && (filters.kind === "all" || agent.kind === filters.kind)
      && (filters.enabled === "all" || agent.enabled === (filters.enabled === "enabled")));
  };
  const capability = (agent: AgentRecord): string => `Skill ${agent.skills.length} · MCP ${agent.mcpServers?.length ?? 0} · KB ${agent.knowloomKbs.length}`;
  const table = dataTable<AgentRecord>({
    columns: [
      { key: "name", label: "名称", render: agent => {
        const cell = el("div", "va-list-name"), text = el("div");
        text.append(el("strong", "", agent.displayName), el("span", "muted", agent.serviceProfile.tagline || agent.serviceProfile.specialty || ""));
        cell.append(servicePortrait(agent.serviceProfile.portrait), text); return cell;
      } },
      { key: "state", label: "状态", ...(operator ? { width: "74px" } : {}), render: agent => statusBadge(agent.enabled ? "ok" : "neutral", agent.enabled ? "已启用" : "已停用") },
      { key: "model", label: "模型", ...(operator ? { width: "150px" } : {}), render: agent => agent.kind === "local" ? agent.modelId : kindName(agent.kind) },
      { key: "kind", label: "类型", ...(operator ? { width: "74px" } : {}), render: agent => kindText(agent) },
      ...(operator ? [
        { key: "capability", label: "能力", width: "178px", render: (agent: AgentRecord) => capability(agent) },
        { key: "actions", label: "操作", width: "124px", render: (agent: AgentRecord) => {
          const row = el("div", "buttons va-row-actions");
          row.addEventListener("click", event => event.stopPropagation());
          row.append(button("编辑", () => actions.edit(agent.agentId), "button small text"), button("配置助手", () => actions.assistant(agent.agentId), "button small text"));
          return row;
        } },
      ] : [{ key: "sessions", label: "用于会话", render: sessions }]),
    ],
    rows: [], rowId: agent => agent.agentId, empty: emptyBox,
    onSelect: id => detail.select(id),
    ...(operator ? {} : { rowMenu: (agent: AgentRecord) => [
      { label: "编辑", onClick: () => actions.edit(agent.agentId) },
      { label: "配置助手", onClick: () => actions.assistant(agent.agentId) },
      ...(actions.share && agent.kind === "local" && agent.enabled ? [{ label: "分享 A2A", onClick: () => actions.share?.(agent), disabled: busy }] : []),
      { label: agent.enabled ? "停用" : "启用", onClick: () => actions.toggle(structuredClone(agent)), disabled: busy },
      ...(actions.remove ? [{ label: "删除", onClick: () => actions.remove?.(structuredClone(agent)), danger: true, disabled: busy || agent.enabled }] : []),
    ] }),
    filterBar: {
      search: { placeholder: "搜索名称、模型", onChange: value => { filters.search = value; paintRows(); } },
      filters: [
        { key: "enabled", label: "状态", options: [{ value: "all", label: "全部" }, { value: "enabled", label: "已启用" }, { value: "disabled", label: "已停用" }], onChange: value => { filters.enabled = value; paintRows(); } },
        { key: "kind", label: "类型", options: [{ value: "all", label: "全部" }, { value: "local", label: "本地" }, { value: "qca", label: "QCA" }, { value: "a2a", label: "外部 A2A" }], onChange: value => { filters.kind = value; paintRows(); } },
      ],
      counts: "",
    },
  });
  const detailHost = el("div", "va-list-detail");
  const detail = masterDetail({ list: table.el, detail: detailHost, minListWidth: operator ? 620 : 480, drawerTitle: "Agent 概要" });
  // Six-column operator table: the list takes the wider share of the split.
  if (operator) detail.el.style.gridTemplateColumns = "minmax(620px, 3fr) minmax(0, 2fr)";
  node.append(shell.el, message, detail.el);
  detail.onSelect(id => { if (!syncing) actions.select(id); });

  function paintRows() {
    const visible = rowsOf();
    emptyBox.replaceChildren(
      loading && !loaded ? el("p", "vl-empty-text", "正在读取 Agent…")
        : !loaded ? el("p", "vl-empty-text", "尚未读取 Agent 列表，请点击右上角刷新。")
        : records.length ? el("p", "vl-empty-text", "没有符合条件的 Agent，请调整筛选。")
        : emptyState({ message: "Agent 是可复用的助手：配置模型、指令和能力后，可在首页或会话中使用。", action: { label: "创建 Agent", onClick: () => actions.create() } }));
    table.setRows(visible);
    if (selected !== null) table.select(selected);
    const on = records.filter(agent => agent.enabled).length;
    table.setCounts(loaded ? `${visible.length} 个` + (records.length - on ? ` · ${records.length - on} 已停用` : "") : "");
    shell.setSubtitle(loaded ? `${records.length} 个 Agent · ${on} 已启用。保存配置不会运行 Agent 或发送消息。` : "配置助手的模型、指令与能力。保存配置不会运行 Agent 或发送消息。");
    shell.tick();
  }
  function paintDetail() {
    const agent = records.find(item => item.agentId === selected);
    if (!agent) { detailHost.replaceChildren(el("p", "vl-empty-text va-list-placeholder", "选择左侧的 Agent 查看概要。")); return; }
    const head = el("div", "va-detail-head"), titleBox = el("div");
    titleBox.append(el("h2", "", agent.displayName), el("p", "muted", agent.kind === "local" ? agent.modelId : kindName(agent.kind)));
    head.append(servicePortrait(agent.serviceProfile.portrait), titleBox, statusBadge(agent.enabled ? "ok" : "neutral", agent.enabled ? "已启用" : "已停用"), ...(agent.readOnly ? [statusBadge("neutral", "只读")] : []));
    const props = el("dl", "properties");
    const count = actions.sessionCount?.(agent.agentId);
    const rows: Array<[string, string]> = operator ? [
      ["类型", kindText(agent)], ["主模型", agent.kind === "local" ? agent.modelId : kindName(agent.kind)],
      ["备用模型", agent.backupModelId ?? "未设置"], ["思考强度", agent.thinkingEffort ?? "使用模型默认"],
      ["Skill", agent.skills.length ? `${agent.skills.length} 个 · ${agent.skills.map(skill => skill.name).join("、")}` : "未启用"],
      ["MCP", `${agent.mcpServers?.length ?? 0} 个`], ["知识库", agent.knowloomKbs.length ? `${agent.knowloomKbs.length} 个` : "未关联"],
      ["工作目录", `${agent.workspaceDirectories?.length ?? 0} 个`],
      ["修订", "v" + agent.revision], ...(agent.kind === "local" ? [["对外发布（A2A）", agent.a2aPublished ? "已发布" : "未发布"] as [string, string]] : []),
    ] : [
      ["类型", kindText(agent)], ["Skill", agent.skills.length ? `${agent.skills.length} 个 · ${agent.skills.map(skill => skill.name).join("、")}` : "未启用"],
      ["持续任务", agent.continuousTask?.enabled ? "已开启" : "未开启"], ["MCP", `${agent.mcpServers?.length ?? 0} 个`], ["知识库", agent.knowloomKbs.length ? `${agent.knowloomKbs.length} 个` : "未关联"],
      ...(actions.sessionCount ? [["用于会话", count === null || count === undefined ? "—" : `${count} 个`] as [string, string]] : []),
      ["修订", "v" + agent.revision], ...(agent.kind === "local" ? [["对外发布（A2A）", agent.a2aPublished ? "已发布" : "未发布"] as [string, string]] : []),
    ];
    for (const [key, value] of rows) props.append(el("dt", "", key), el("dd", "", value));
    const buttons = el("div", "buttons");
    const edit = button(operator ? "编辑配置" : "编辑", () => actions.edit(agent.agentId), "button primary");
    const assist = button("配置助手", () => actions.assistant(agent.agentId));
    const toggle = button(agent.enabled ? "停用 Agent" : "启用 Agent", () => actions.toggle(structuredClone(agent)));
    edit.disabled = busy; assist.disabled = busy; toggle.disabled = busy; buttons.append(edit, assist, toggle);
    if (actions.share && agent.kind === "local" && agent.enabled) {
      const share = button("分享 A2A", () => actions.share?.(agent));
      share.disabled = busy;
      buttons.append(share);
    }
    if (actions.remove) {
      const remove = button("删除 Agent", () => actions.remove?.(structuredClone(agent)));
      remove.disabled = busy || agent.enabled; buttons.append(remove);
    }
    detailHost.replaceChildren(head, serviceProfileSummary(agent.serviceProfile), props, buttons,
      ...(actions.remove ? [note("删除前请先停用，并解除会话、连接、团队、用户组和定时任务关联。历史记录与工作目录会保留。")] : []));
  }
  return {
    node,
    update(next: AgentRecord[], id: string | null, pending: boolean, text: string, actionBusy: boolean, hasLoaded: boolean) {
      if (hasLoaded && !pending && (loading || updatedAt === null)) updatedAt = Date.now();
      records = next; selected = id; loading = pending; busy = actionBusy; loaded = hasLoaded;
      message.textContent = text; message.hidden = !text;
      node.setAttribute("aria-busy", String(loading));
      paintRows(); paintDetail();
      if (detail.selected() !== id) { syncing = true; try { detail.select(id); } finally { syncing = false; } }
    },
    dispose() { detail.dispose(); shell.dispose(); },
  };
}
