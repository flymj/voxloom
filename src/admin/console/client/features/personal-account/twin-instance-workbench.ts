import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, select, status, tableScroll } from "../../ui/dom.ts";
import { boolean, integer, oneOf, record, scrub, text, uuid } from "./metadata.ts";
import { instanceAliases, instanceView, twinInstancesBase, type TwinInstanceView } from "./twin-instance-contract.ts";
import { sharedTwinDraftStore, type TwinGroupDraft } from "./twin-draft-store.ts";
import { twinCopy } from "./twin-copy.ts";
import { ApiError } from "../../core/errors.ts";

interface GroupView {
  id: string;
  twinId: string;
  name: string;
  enabled: boolean;
  replyMode: "approval" | "automatic";
  hostExecutionAuthorized: boolean;
  selfTriggerEnabled: boolean;
  aliasOverride: string[] | null;
  defaultReceiver: boolean;
  triggerAliases: string[];
  revision: number;
  instructions: string;
  monitorEnabled: boolean;
  monitorAction: "owner" | "group" | "prompt";
  share: { skills: string[]; plugins: Array<{ id: string; level: string }>; mcp: Array<{ serverId: string; tools: Array<{ name: string; level: string }> }> };
}

function groupsOf(value: unknown, twinId: string): GroupView[] {
  if (!Array.isArray(value) || value.length > 500) throw Error("invalid groups");
  return value.map(item => {
    const row = record(item);
    if (uuid(row.twinId) !== twinId) throw Error("wrong instance group");
    if (!Array.isArray(row.triggerAliases) || row.triggerAliases.length > 8) throw Error("invalid aliases");
    const share = record(row.share);
    if (!Array.isArray(share.skills) || !Array.isArray(share.plugins) || !Array.isArray(share.mcp)) throw Error("invalid share");
    return {
      id: uuid(row.id), twinId, name: text(row.name, 512), enabled: boolean(row.enabled),
      replyMode: oneOf(row.replyMode, ["approval", "automatic"] as const),
      hostExecutionAuthorized: boolean(row.hostExecutionAuthorized), selfTriggerEnabled: boolean(row.selfTriggerEnabled),
      aliasOverride: row.aliasOverride === null ? null : instanceAliases(row.aliasOverride),
      defaultReceiver: boolean(row.defaultReceiver), triggerAliases: row.triggerAliases.map(value => text(value, 32)),
      revision: integer(row.revision, 1), instructions: row.instructions === undefined || row.instructions === "" ? "" : text(row.instructions, 4000),
      monitorEnabled: row.monitorEnabled === undefined ? false : boolean(row.monitorEnabled),
      monitorAction: row.monitorAction === undefined ? "prompt" : oneOf(row.monitorAction, ["owner", "group", "prompt"] as const),
      share: {
        skills: share.skills.map(value => text(value, 128)),
        plugins: share.plugins.map(value => { const plugin = record(value); return { id: text(plugin.id, 128), level: oneOf(plugin.level, ["read", "write", "high"] as const) }; }),
        mcp: share.mcp.map(value => {
          const server = record(value);
          if (!Array.isArray(server.tools)) throw Error("invalid tools");
          return { serverId: text(server.serverId, 128), tools: server.tools.map(tool => { const item = record(tool); return { name: text(item.name, 256), level: oneOf(item.level, ["read", "write", "high"] as const) }; }) };
        }),
      },
    };
  });
}

interface DraftView { id: string; taskId: string | null; kind: "task" | "resource_notice"; groupName: string; text: string; digest: string; revision: number; status: string }
interface TelemetryView {
  totals: { messages: number; senders: number; messages24h: number; triggers: number; pending: number; active: number; lastMessageAt: number | null };
  retention: { perGroup: number; recent: number };
  groups: Array<{ id: string; name: string; enabled: boolean; messages: number; messages24h: number; senders: number; triggers: number; pending: number; lastMessageAt: number | null }>;
  messages: Array<{ id: string; groupId: string; groupName: string; senderName: string | null; senderId: string; text: string; at: number | null; triggered: boolean; outcome: string | null; reason: string | null; monitorState?: string; monitorReason?: string | null; evaluationId?: string }>;
}
interface ListenerView { state: string; reason: string | null; coverage: string | null; history: Array<{ reason: string; recordedAt: number }>; resourceIssues: Array<{ groupName: string; reason: string }> }

function draftsOf(value: unknown): DraftView[] {
  if (!Array.isArray(value) || value.length > 200) throw Error("invalid drafts");
  return value.map(item => {
    const row = record(item), status = text(row.status, 32), digest = text(row.digest, 64);
    if (!/^[a-f0-9]{64}$/u.test(digest)) throw Error("invalid draft");
    return {
      id: uuid(row.id), taskId: row.taskId === null ? null : uuid(row.taskId),
      kind: oneOf(row.kind, ["task", "resource_notice"] as const), groupName: text(row.groupName, 512),
      text: text(row.text, 40_000), digest, revision: integer(row.revision, 1), status,
    };
  });
}

function statusOf(value: unknown): ListenerView {
  const row = record(value);
  if (!Array.isArray(row.history) || row.history.length > 50 || !Array.isArray(row.resourceIssues) || row.resourceIssues.length > 500) throw Error("invalid status");
  return {
    state: oneOf(row.state, ["stopped", "connecting", "ready", "degraded", "held"] as const),
    reason: row.reason === null ? null : text(row.reason, 128),
    coverage: row.coverage === null ? null : oneOf(row.coverage, ["uncertain"] as const),
    history: row.history.map(item => { const line = record(item); return { reason: text(line.reason, 128), recordedAt: integer(line.recordedAt) }; }),
    resourceIssues: row.resourceIssues.map(item => { const line = record(item); return { groupName: text(line.groupName, 512), reason: oneOf(line.reason, ["changed", "unavailable"] as const) }; }),
  };
}

function telemetryOf(value: unknown): TelemetryView {
  const row = record(value), totals = record(row.totals), retention = record(row.retention);
  if (!Array.isArray(row.groups) || !Array.isArray(row.messages)) throw Error("invalid telemetry");
  const at = (value: unknown) => value === null || value === undefined ? null : integer(value);
  return {
    totals: {
      messages: integer(totals.messages), senders: integer(totals.senders), messages24h: integer(totals.messages24h),
      triggers: integer(totals.triggers), pending: integer(totals.pending), active: integer(totals.active), lastMessageAt: at(totals.lastMessageAt),
    },
    retention: { perGroup: integer(retention.perGroup, 1), recent: integer(retention.recent, 1) },
    groups: row.groups.map(item => { const group = record(item); return { id: uuid(group.id), name: text(group.name, 512), enabled: boolean(group.enabled), messages: integer(group.messages), messages24h: integer(group.messages24h), senders: integer(group.senders), triggers: integer(group.triggers), pending: integer(group.pending), lastMessageAt: at(group.lastMessageAt) }; }),
    messages: row.messages.map(item => {
      const message = record(item);
      return {
        id: text(message.id, 128), groupId: uuid(message.groupId), groupName: text(message.groupName, 512),
        senderName: message.senderName === null ? null : text(message.senderName, 128), senderId: text(message.senderId, 128),
        text: text(message.text, 512), at: at(message.at), triggered: boolean(message.triggered),
        outcome: message.outcome === null || message.outcome === undefined ? null : oneOf(message.outcome, ["queued", "active", "completed", "failed", "cancelled", "refused"] as const),
        reason: message.reason === null || message.reason === undefined ? null : text(message.reason, 128),
        ...(message.monitorState === undefined ? {} : { monitorState: oneOf(message.monitorState, ["pending", "ignored", "skipped_triggered", "skipped_stale", "matched", "queued", "failed", "overflow"] as const) }),
        ...(message.monitorReason === undefined || message.monitorReason === null ? {} : { monitorReason: text(message.monitorReason, 160) }),
        ...(message.evaluationId === undefined ? {} : { evaluationId: text(message.evaluationId, 32) }),
      };
    }),
  };
}

function groupDraftOf(group: GroupView, inheritedAliases: readonly string[]): TwinGroupDraft {
  const names = group.aliasOverride ?? inheritedAliases;
  const role = names.length > 0 ? "keyword" : group.defaultReceiver ? "mention" : "observe";
  return {
    id: group.id, name: group.name, revision: group.revision, enabled: group.enabled,
    replyMode: group.replyMode, hostExecutionAuthorized: group.hostExecutionAuthorized,
    selfTriggerEnabled: group.selfTriggerEnabled, aliasOverride: group.aliasOverride,
    defaultReceiver: group.defaultReceiver, role, instructions: group.instructions,
    monitorEnabled: group.monitorEnabled, monitorAction: group.monitorAction,
  };
}

function roleOf(group: TwinGroupDraft): "observe" | "mention" | "keyword" { return group.role; }

function failureText(error: unknown): string {
  const api = error instanceof ApiError ? error : error instanceof Error ? error as ApiError : null;
  if (api !== null && typeof api.code === "string" && typeof api.status === "number") {
    if (api.code === "twin_group_limit") return api.message;
    if (api.status === 401) return twinCopy.identityChanged;
    if (api.code === "not_found") return twinCopy.agentUnavailable;
    if (api.code === "conflict") return twinCopy.twinConflict;
    if (api.status === 0) return twinCopy.saveUnknown;
  }
  return twinCopy.genericFailure;
}

export function createTwinInstanceWorkbench(ctx: FeatureContext, twinId: string, initialTab?: string): FeaturePage {
  const base = `${twinInstancesBase}/${uuid(twinId)}`;
  const node = el("section", "page digital-twin-page twin-instance-workbench"), message = status(), body = el("div");
  node.append(message, body);
  const owner = ctx.session.user?.userId ?? "";
  const draft = sharedTwinDraftStore(owner, twinId);
  let disposed = false, busy = false, saving = false, loaded = false, resumed = false;
  let config: TwinInstanceView | null = null, groups: GroupView[] = [], agents: Array<{ id: string; name: string }> = [];
  let drafts: DraftView[] = [], telemetry: TelemetryView | null = null, listener: ListenerView | null = null;
  let selectedGroupId: string | null = null, tab: "runtime" | "telemetry" | "sharing" | "history" =
    initialTab === "telemetry" || initialTab === "sharing" || initialTab === "history" ? initialTab : "runtime";
  let additionalNotice = "";

  const current = () => !disposed && ctx.isCurrent();
  const groupDraft = (id: string): TwinGroupDraft => draft.snapshot().groups.find(group => group.id === id) ?? (() => { throw Error("unknown twin group"); })();

  function dispose(): void { if (disposed) return; disposed = true; draft.dispose(owner, twinId); scrub(node); }
  async function read(): Promise<void> {
    const [rawAgents, rawConfig, rawGroups, rawDrafts, rawStatus] = await Promise.all([
      ctx.request("/api/auth/v1/agents"), ctx.request(base + "/config"), ctx.request(base + "/groups"),
      ctx.request(base + "/drafts"), ctx.request(base + "/status"),
    ]);
    if (!current()) return;
    if (!Array.isArray(rawAgents) || rawAgents.length > 200) throw Error("invalid agents");
    const nextAgents = rawAgents.flatMap(value => {
      const row = record(value);
      return row.ownerAccountId === owner && row.kind === "local" ? [{ id: text(row.agentId, 128), name: text(row.name, 120) }] : [];
    });
    const nextConfig = instanceView(rawConfig, twinId), nextGroups = groupsOf(rawGroups, twinId);
    agents = nextAgents; config = nextConfig; groups = nextGroups; drafts = draftsOf(rawDrafts); listener = statusOf(rawStatus);
    const inputState = {
      owner, twinId, name: nextConfig.name, agentId: nextConfig.agentId,
      additionalInstructions: nextConfig.additionalInstructions, enabled: nextConfig.enabled,
      revision: nextConfig.revision, defaultAliases: nextConfig.defaultAliases,
      groups: nextGroups.map(group => groupDraftOf(group, nextConfig.defaultAliases)),
    };
    if (!draft.isOpenFor(owner, twinId)) draft.open(inputState);
    else draft.loadServer(inputState);
    if (!selectedGroupId || !nextGroups.some(group => group.id === selectedGroupId)) selectedGroupId = nextGroups[0]?.id ?? null;
    loaded = true;
  }
  async function refresh(): Promise<void> {
    if (!current() || busy) return;
    busy = true;
    try {
      await read();
      if (tab === "telemetry") telemetry = telemetryOf(await ctx.request(base + "/telemetry"));
      if (resumed) { additionalNotice = twinCopy.draftPreserved; resumed = false; }
      message.textContent = "";
    }
    catch (error) { if (current()) message.textContent = failureText(error); }
    finally { busy = false; if (current()) render(); }
  }
  function persistSnapshot(next: { name?: string; agentId?: string; enabled?: boolean; defaultAliases?: string[]; additionalInstructions?: string }): void {
    if (next.name !== undefined) draft.editName(next.name);
    if (next.agentId !== undefined) draft.editAgent(next.agentId);
    if (next.enabled !== undefined) draft.editEnabled(next.enabled);
    if (next.defaultAliases !== undefined) draft.editDefaultAliases(next.defaultAliases);
    if (next.additionalInstructions !== undefined) draft.editAdditionalInstructions(next.additionalInstructions);
    render();
  }
  function goToAgent(create: boolean): void {
    if (create) { draft.suspendForAgentNavigation(); resumed = true; ctx.navigate("#agents/new"); return; }
    if (!draft.snapshot().config.agentId) return;
    resumed = true;
    ctx.navigate(draft.suspendForAgentNavigation());
  }
  async function saveAll(): Promise<void> {
    if (!current() || saving) return;
    const snapshot = draft.snapshot(), dirty = draft.dirtyItems(), dirtyGroups = draft.dirtyGroups();
    if (dirty.length === 0) return;
    if (snapshot.config.name.trim() === "") { message.textContent = twinCopy.nameRequired; return; }
    if (snapshot.config.additionalInstructions.length > 4000) { message.textContent = twinCopy.additionalTooLong; return; }
    if (!snapshot.config.agentId || !agents.some(agent => agent.id === snapshot.config.agentId)) { message.textContent = twinCopy.agentRequired; return; }
    for (const group of draft.snapshot().groups) if (group.monitorEnabled && group.instructions.trim() === "") { message.textContent = twinCopy.monitorRequired(group.name); return; }
    saving = true; render();
    try {
      const saved = record(await ctx.request(base + "/configuration", { method: "PUT", body: {
        expectedRevision: snapshot.config.revision, name: snapshot.config.name.trim(), agentId: snapshot.config.agentId,
        enabled: snapshot.config.enabled, defaultAliases: snapshot.config.defaultAliases,
        additionalInstructions: snapshot.config.additionalInstructions,
        groups: dirtyGroups.map(group => ({
          id: group.id, expectedRevision: group.revision, enabled: group.enabled, replyMode: group.replyMode,
          hostExecutionAuthorized: group.hostExecutionAuthorized, selfTriggerEnabled: group.selfTriggerEnabled,
          aliasOverride: group.aliasOverride, defaultReceiver: roleOf(group) !== "observe", instructions: group.instructions,
          monitorEnabled: group.monitorEnabled, monitorAction: group.monitorAction,
        })),
      } }));
      const savedInstance = instanceView(record(saved).instance, twinId);
      const savedGroups = groupsOf(record(saved).groups, twinId);
      draft.applyAuthoritativeSave({ instance: { ...savedInstance, ownerAccountId: owner }, groups: savedGroups.map(group => groupDraftOf(group, savedInstance.defaultAliases)) });
      config = savedInstance; groups = savedGroups;
      message.textContent = twinCopy.saved(dirty.length);
      try { await read(); }
      catch { message.textContent = twinCopy.refreshFailed; }
    } catch (error) { if (current()) message.textContent = failureText(error); }
    finally { saving = false; if (current()) render(); }
  }

  function render(): void {
    scrub(body); body.replaceChildren();
    if (!current() || !loaded) return;
    const snapshot = draft.snapshot(), cfg = snapshot.config;
    const header = el("header", "twin-toolbar");
    header.append(el("h1", "", (cfg.name || "数字分身") + " · 数字分身"), button(twinCopy.back, () => { if (!busy) ctx.navigate("#digital-twins"); }));
    body.append(header);
    if (additionalNotice) { body.append(note(additionalNotice)); additionalNotice = ""; }
    if (config && config.archivedAt !== null) body.append(note(twinCopy.archived));

    const workbench = el("div", "twin-workbench"), sidebar = el("aside", "twin-sidebar"), editor = el("main", "twin-editor");
    workbench.append(sidebar, editor); body.append(workbench);

    const basic = el("section", "twin-basic-settings");
    const name = input("twin-instance-name", cfg.name);
    name.addEventListener("input", () => persistSnapshot({ name: name.value }));
    const aliases = input("twin-instance-aliases", cfg.defaultAliases.join(", "));
    aliases.addEventListener("input", () => persistSnapshot({ defaultAliases: aliases.value.split(/[,\s]+/u).filter(Boolean) }));
    const additional = el("textarea") as HTMLTextAreaElement;
    additional.id = "twin-additional-instructions";
    additional.maxLength = 4000;
    additional.value = cfg.additionalInstructions;
    additional.placeholder = twinCopy.additionalPlaceholder;
    additional.addEventListener("input", () => persistSnapshot({ additionalInstructions: additional.value }));
    const picker = select("twin-agent", [["", twinCopy.agentRequired], ...agents.map(agent => [agent.id, agent.name] as const)], cfg.agentId);
    picker.addEventListener("change", () => persistSnapshot({ agentId: picker.value }));
    const enabled = check("twin-enabled", twinCopy.enabled, cfg.enabled, value => persistSnapshot({ enabled: value }));
    const agentRow = el("div", "twin-agent-row");
    agentRow.append(field(twinCopy.agent, picker), button(twinCopy.editAgent, () => { if (cfg.agentId) goToAgent(false); }), button(twinCopy.createAgent, () => goToAgent(true)));
    basic.append(
      el("h2", "", twinCopy.basicSettings), field(twinCopy.twinName, name), agentRow, enabled, note(twinCopy.enabledHelp),
      field(twinCopy.aliases, aliases), note(twinCopy.aliasesHelp),
      el("h3", "", twinCopy.additionalInstructions), additional, note(twinCopy.additionalHelp),
    );
    if (cfg.agentId && loaded && !agents.some(agent => agent.id === cfg.agentId)) basic.append(note(twinCopy.agentMissing));
    if (agents.length === 0) basic.append(note(twinCopy.noAgents));
    editor.append(basic);

    sidebar.append(el("h2", "", "会话群"));
    const groupList = el("nav", "twin-group-list");
    for (const group of snapshot.groups) {
      const choice = button("", () => { selectedGroupId = group.id; render(); }, "twin-group-choice");
      choice.id = `twin-select-${group.id}`;
      choice.setAttribute("aria-pressed", String(selectedGroupId === group.id));
      choice.append(el("strong", "", group.name), el("span", "", (group.enabled ? "已接收" : "未接收") + (draft.dirtyGroups().some(item => item.id === group.id) ? " · 未保存" : "")));
      groupList.append(choice);
    }
    sidebar.append(groupList);
    const tabs = el("nav", "twin-tabs");
    for (const [id, label] of [["runtime", "运行配置"], ["telemetry", "遥测"], ["sharing", "共享能力"], ["history", "日志与诊断"]] as const) {
      const control = button(label, () => void openTab(id), "twin-tab");
      control.id = `twin-tab-${id}`;
      control.setAttribute("aria-selected", String(tab === id));
      tabs.append(control);
    }
    editor.append(tabs);
    if (snapshot.groups.length === 0) editor.append(note(twinCopy.noGroups));
    const selected = selectedGroupId === null ? undefined : snapshot.groups.find(group => group.id === selectedGroupId);
    if (tab === "runtime") {
      if (selected) editor.append(renderGroup(selected));
      else if (snapshot.groups.length > 0) editor.append(note("请选择一个会话群。"));
    } else if (tab === "telemetry") editor.append(renderTelemetry());
    else if (tab === "sharing") editor.append(renderSharing(selected));
    else editor.append(renderHistory());

    const savebar = el("footer", "twin-savebar");
    const summary = note(draft.dirtyText()); summary.id = "twin-save-summary";
    savebar.append(summary, note(twinCopy.saveScope));
    const save = button(saving ? twinCopy.saving : twinCopy.saveAll, () => void saveAll(), "button primary");
    save.id = "twin-save-button";
    save.disabled = saving || draft.dirtyItems().length === 0;
    savebar.append(save);
    body.append(savebar);
    if (config && config.archivedAt !== null) for (const control of body.querySelectorAll("input,select,textarea")) (control as HTMLInputElement).disabled = true;
    if (busy) for (const control of body.querySelectorAll("button,input,select,textarea")) (control as HTMLInputElement).disabled = true;
  }

  function syncSaveBar(): void {
    const summary = body.querySelector("#twin-save-summary") as HTMLElement | null;
    const save = body.querySelector("#twin-save-button") as HTMLButtonElement | null;
    if (summary) summary.textContent = draft.dirtyText();
    if (save) save.disabled = saving || draft.dirtyItems().length === 0;
  }

  async function openTab(next: "runtime" | "telemetry" | "sharing" | "history"): Promise<void> {
    if (!current() || busy) return;
    tab = next;
    if (next === "telemetry") {
      busy = true;
      try { telemetry = telemetryOf(await ctx.request(base + "/telemetry")); }
      catch (error) { if (current()) message.textContent = failureText(error); }
      finally { busy = false; }
    }
    if (current()) render();
  }

  function renderTelemetry(): HTMLElement {
    const section = el("section", "twin-telemetry");
    section.append(el("h2", "", "遥测"), note("统计来自持久化回执；消息流只显示每个群保留窗口内的最近消息。"));
    if (!telemetry) { section.append(note("尚未读取遥测。"), button("读取遥测", () => void openTab("telemetry"))); return section; }
    const cards = el("div", "twin-telemetry-cards");
    const card = (label: string, value: string, hint?: string) => { const item = el("div", "twin-telemetry-card"); item.append(el("span", "", label), el("strong", "", value)); if (hint) item.append(note(hint)); cards.append(item); };
    card("保留消息", String(telemetry.totals.messages), `每群最多 ${telemetry.retention.perGroup} 条`);
    card("24 小时消息", String(telemetry.totals.messages24h));
    card("触发（已路由）", String(telemetry.totals.triggers), "已进入此分身队列或已执行的消息");
    card("待处理触发", String(telemetry.totals.pending));
    card("执行中", String(telemetry.totals.active));
    section.append(cards);
    if (telemetry.groups.length) {
      const table = el("table", "twin-telemetry-table"), head = el("tr");
      for (const label of ["群", "状态", "保留消息", "24 小时", "触发", "待处理", "最近消息"]) head.append(el("th", "", label));
      table.append(head);
      for (const group of telemetry.groups) {
        const line = el("tr");
        line.append(el("td", "", group.name), el("td", "", group.enabled ? "已启用" : "未启用"), el("td", "", String(group.messages)), el("td", "", String(group.messages24h)), el("td", "", String(group.triggers)), el("td", "", String(group.pending)), el("td", "", group.lastMessageAt === null ? "—" : new Date(group.lastMessageAt).toLocaleString()));
        table.append(line);
      }
      section.append(tableScroll(table));
    }
    section.append(el("h3", "", "最近消息"), note(`仅显示最近 ${telemetry.retention.recent} 条；超出保留窗口的消息不会出现在这里。`));
    const stream = el("div", "twin-message-stream");
    for (const message of telemetry.messages) {
      const row = el("article", "twin-message");
      const meta = el("div", "twin-message-meta");
      meta.append(el("strong", "", message.groupName), el("span", "", (message.senderName ?? message.senderId) + " · " + (message.at === null ? "时间未记录" : new Date(message.at).toLocaleString())));
      row.append(meta, el("p", "", message.text));
      if (message.outcome) row.append(el("span", "twin-chip twin-chip-accent", message.outcome + (message.reason ? ":" + message.reason : "")));
      else if (message.triggered) row.append(el("span", "twin-chip twin-chip-accent", "已触发"));
      if (message.monitorState) {
        row.append(el("span", "twin-chip", "监测:" + message.monitorState));
        if (message.monitorReason) row.append(note(message.monitorReason));
        if (message.evaluationId && (message.monitorState === "failed" || message.monitorState === "overflow")) {
          row.append(button("重试监测", () => void (async () => {
            try {
              await ctx.request(`${base}/monitor-evaluations/${message.evaluationId}/retry`, { method: "POST", body: {} });
              telemetry = telemetryOf(await ctx.request(base + "/telemetry"));
              render();
            } catch (error) { messageText(failureText(error)); }
          })()));
        }
      }
      stream.append(row);
    }
    section.append(stream);
    return section;
  }

  function messageText(value: string): void { message.textContent = value; }

  function renderSharing(group: TwinGroupDraft | undefined): HTMLElement {
    const section = el("section", "twin-sharing");
    section.append(el("h2", "", "共享能力"));
    if (!group) section.append(note("请先选择一个会话群。"));
    else {
      const current = groups.find(item => item.id === group.id);
      section.append(note(current ? `已共享 ${current.share.skills.length} 个技能、${current.share.plugins.length} 个插件、${current.share.mcp.length} 个 MCP 服务` : "共享能力状态未读取。"), note(twinCopy.shareScope));
    }
    return section;
  }

  function renderHistory(): HTMLElement {
    const section = el("section", "twin-history");
    section.append(el("h2", "", "日志与诊断"), note("监听状态属于帐号共享连接，历史事件属于当前分身的全部绑定群。"));
    if (listener) {
      const reasons: Record<string, string> = { cleanup_pending: "监听清理未完成，请联系管理员检查后恢复。", self_identity_unverified: "无法确认本人身份，请检查钉钉联系人查询权限。", no_enabled_groups: "请先启用所选群。", listener_error: "监听失败，请检查钉钉授权与群支持情况。" };
      section.append(note("监听状态：" + ({ stopped: "已停止", connecting: "正在连接", ready: "本地订阅就绪", degraded: "监听不可用", held: "监听等待恢复" }[listener.state] ?? "监听状态不可用")));
      if (listener.coverage) section.append(note("覆盖范围不确定，断线期间可能遗漏消息。"));
      if (listener.reason) section.append(note(reasons[listener.reason] ?? "监听暂不可用，请检查钉钉授权与群支持情况。"));
      for (const issue of listener.resourceIssues) section.append(note(issue.groupName + (issue.reason === "changed" ? "：共享资源已变化，请重新选择并确认。" : "：暂时无法验证共享资源，请检查连接及权限后重试。")));
    }
    section.append(note("当前分身诊断 · 全部绑定群"));
    if (!drafts.length) section.append(note("当前没有回复记录。"));
    for (const draft of drafts) {
      const row = el("article", "twin-draft");
      row.append(el("strong", "", draft.groupName), el("span", "", draft.kind === "resource_notice" ? "共享权限提示" : "任务回复"), el("span", "", draft.status));
      const detail = el("details", "twin-draft-detail");
      detail.append(el("summary", "", "详情"), el("p", "", draft.text));
      row.append(detail);
      if (draft.taskId) row.append(button("查看执行轨迹", () => ctx.navigate(`#tasks/${draft.taskId}/telemetry`)));
      if (draft.status === "awaiting_approval") for (const [label, decision] of [["批准发送", "approve"], ["拒绝发送", "reject"]] as const) row.append(button(label, () => void (async () => {
        try { await ctx.request(`${base}/drafts/${draft.id}/decision`, { method: "POST", body: { revision: draft.revision, digest: draft.digest, decision } }); await refresh(); }
        catch (error) { message.textContent = failureText(error); }
      })()));
      section.append(row);
    }
    return section;
  }

  function renderGroup(group: TwinGroupDraft): HTMLElement {
    const panel = el("section", "twin-group-editor");
    panel.append(el("h2", "", group.name), note(twinCopy.groupEnabledHelp));
    const receive = check(`twin-group-${group.id}`, twinCopy.groupEnabled, group.enabled, value => { draft.editGroup(group.id, { enabled: value }); syncSaveBar(); });
    const role = select(`twin-role-${group.id}`, [["observe", twinCopy.replyObserve], ["mention", twinCopy.replyMention], ["keyword", twinCopy.replyKeyword]], roleOf(group));
    role.addEventListener("change", () => {
      const next = role.value as "observe" | "mention" | "keyword";
      draft.editGroup(group.id, { role: next, defaultReceiver: next !== "observe", aliasOverride: next === "keyword" ? (group.aliasOverride ?? []) : [] });
      render();
    });
    const mode = select(`twin-mode-${group.id}`, [["approval", twinCopy.sendApproval], ["automatic", twinCopy.sendAutomatic]], group.replyMode);
    mode.addEventListener("change", () => { draft.editGroup(group.id, { replyMode: mode.value as TwinGroupDraft["replyMode"] }); render(); });
    const inherited = group.aliasOverride === null;
    const aliases = input(`twin-aliases-${group.id}`, (group.aliasOverride ?? draft.snapshot().config.defaultAliases).join(", "));
    aliases.disabled = inherited;
    aliases.addEventListener("input", () => { draft.editGroup(group.id, { aliasOverride: aliases.value.split(/[,\s]+/u).filter(Boolean) }); syncSaveBar(); });
    const common = el("div", "twin-config-grid");
    common.append(field(twinCopy.groupEnabled, receive.querySelector("input") as HTMLInputElement), field(twinCopy.replyMode, role), field(twinCopy.sendMode, mode));
    if (roleOf(group) === "keyword") {
      common.append(field(twinCopy.triggerNames, aliases));
      const inherit = check(`twin-alias-inherit-${group.id}`, "继承默认触发名", inherited, value => {
        const current = draft.snapshot().groups.find(item => item.id === group.id)!;
        draft.editGroup(group.id, { aliasOverride: value ? null : (current.aliasOverride ?? draft.snapshot().config.defaultAliases) });
        render();
      });
      common.append(field("触发名来源", inherit.querySelector("input") as HTMLInputElement));
    }
    panel.append(common);
    panel.append(note(twinCopy.shareScope));
    const advanced = el("details", "twin-advanced");
    advanced.append(el("summary", "", twinCopy.advanced), note(twinCopy.advancedHelp));
    const selfTrigger = check(`twin-self-trigger-${group.id}`, twinCopy.selfTrigger, group.selfTriggerEnabled, value => { draft.editGroup(group.id, { selfTriggerEnabled: value }); syncSaveBar(); });
    const hostAccess = check(`twin-host-access-${group.id}`, twinCopy.hostAccess, group.hostExecutionAuthorized, value => { draft.editGroup(group.id, { hostExecutionAuthorized: value }); syncSaveBar(); });
    advanced.append(field(twinCopy.selfTrigger, selfTrigger.querySelector("input") as HTMLInputElement), note(twinCopy.selfTriggerHelp), field(twinCopy.hostAccess, hostAccess.querySelector("input") as HTMLInputElement), note(twinCopy.hostAccessHelp));
    panel.append(advanced);
    const monitor = el("section", "twin-monitor-section");
    const monitorEnabled = check(`twin-monitor-enabled-${group.id}`, twinCopy.monitorEnabled, group.monitorEnabled, value => { draft.editGroup(group.id, { monitorEnabled: value }); render(); });
    const monitorAction = select(`twin-monitor-action-${group.id}`, [["owner", twinCopy.monitorOwner], ["group", twinCopy.monitorGroup], ["prompt", twinCopy.monitorPrompt]], group.monitorAction);
    monitorAction.addEventListener("change", () => { draft.editGroup(group.id, { monitorAction: monitorAction.value as TwinGroupDraft["monitorAction"] }); syncSaveBar(); });
    const instructions = el("textarea") as HTMLTextAreaElement;
    instructions.id = `twin-monitor-instructions-${group.id}`;
    instructions.maxLength = 4000; instructions.value = group.instructions;
    instructions.addEventListener("input", () => { draft.editGroup(group.id, { instructions: instructions.value }); syncSaveBar(); });
    monitor.append(el("h3", "", twinCopy.monitoring), note(twinCopy.monitorEnabledHelp), field(twinCopy.monitorEnabled, monitorEnabled.querySelector("input") as HTMLInputElement), field(twinCopy.monitorAction, monitorAction), field(twinCopy.monitorInstructions, instructions), note(twinCopy.monitorInstructionsHelp));
    panel.append(monitor);
    return panel;
  }

  if (!draft.hasSuspended()) draft.clear(owner, twinId);
  draft.restoreSuspended();
  if (draft.dirtyItems().length > 0) resumed = true;
  return {
    node,
    refresh,
    dispose,
    isBusy: () => busy || saving,
    isDirty: () => draft.dirtyItems().length > 0,
    beforeLeave: async () => {
      if (!current()) return true;
      if (busy || saving) return false;
      if (draft.dirtyItems().length === 0) return true;
      return await ctx.dialogs.ask(twinCopy.leaveTitle, draft.leaveDescription(), [[ "stay", twinCopy.leaveStay ], ["leave", twinCopy.leaveDiscard]] as const, "stay") === "leave";
    },
  };
}
