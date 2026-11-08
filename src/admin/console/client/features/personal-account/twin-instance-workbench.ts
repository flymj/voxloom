import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, select, status } from "../../ui/dom.ts";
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

function groupDraftOf(group: GroupView): TwinGroupDraft {
  return {
    id: group.id, name: group.name, revision: group.revision, enabled: group.enabled,
    replyMode: group.replyMode, hostExecutionAuthorized: group.hostExecutionAuthorized,
    selfTriggerEnabled: group.selfTriggerEnabled, aliasOverride: group.aliasOverride,
    defaultReceiver: group.defaultReceiver, instructions: group.instructions,
    monitorEnabled: group.monitorEnabled, monitorAction: group.monitorAction,
  };
}

function roleOf(group: TwinGroupDraft): "observe" | "mention" | "keyword" {
  if (group.aliasOverride !== null && group.aliasOverride.length > 0) return "keyword";
  return group.defaultReceiver ? "mention" : "observe";
}

function failureText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "twin_group_limit") return error.message;
    if (error.status === 401) return twinCopy.identityChanged;
    if (error.code === "not_found") return twinCopy.agentUnavailable;
    if (error.code === "conflict") return twinCopy.twinConflict;
    if (error.status === 0) return twinCopy.saveUnknown;
  }
  return twinCopy.genericFailure;
}

export function createTwinInstanceWorkbench(ctx: FeatureContext, twinId: string, initialTab?: string): FeaturePage {
  const base = `${twinInstancesBase}/${uuid(twinId)}`;
  const node = el("section", "page twin-instance-workbench"), message = status(), body = el("div");
  node.append(message, body);
  const owner = ctx.session.user?.userId ?? "";
  const draft = sharedTwinDraftStore(owner, twinId);
  let disposed = false, busy = false, saving = false, loaded = false, resumed = false;
  let config: TwinInstanceView | null = null, groups: GroupView[] = [], agents: Array<{ id: string; name: string }> = [];
  let selectedGroupId: string | null = null, tab: "runtime" | "telemetry" | "sharing" | "history" =
    initialTab === "telemetry" || initialTab === "sharing" || initialTab === "history" ? initialTab : "runtime";
  let additionalNotice = "";

  const current = () => !disposed && ctx.isCurrent();
  const groupDraft = (id: string): TwinGroupDraft => draft.snapshot().groups.find(group => group.id === id) ?? (() => { throw Error("unknown twin group"); })();

  function dispose(): void { if (disposed) return; disposed = true; scrub(node); }
  async function read(): Promise<void> {
    const [rawAgents, rawConfig, rawGroups] = await Promise.all([
      ctx.request("/api/auth/v1/agents"), ctx.request(base + "/config"), ctx.request(base + "/groups"),
    ]);
    if (!current()) return;
    if (!Array.isArray(rawAgents) || rawAgents.length > 200) throw Error("invalid agents");
    const nextAgents = rawAgents.flatMap(value => {
      const row = record(value);
      return row.ownerAccountId === owner && row.kind === "local" ? [{ id: text(row.agentId, 128), name: text(row.name, 120) }] : [];
    });
    const nextConfig = instanceView(rawConfig, twinId), nextGroups = groupsOf(rawGroups, twinId);
    agents = nextAgents; config = nextConfig; groups = nextGroups;
    const inputState = {
      owner, twinId, name: nextConfig.name, agentId: nextConfig.agentId,
      additionalInstructions: nextConfig.additionalInstructions,
      groups: nextGroups.map(groupDraftOf),
    };
    if (!draft.isOpenFor(owner, twinId)) draft.open(inputState);
    else draft.loadServer(inputState);
    if (!selectedGroupId || !nextGroups.some(group => group.id === selectedGroupId)) selectedGroupId = nextGroups[0]?.id ?? null;
    loaded = true;
  }
  async function refresh(): Promise<void> {
    if (!current() || busy) return;
    busy = true;
    try { await read(); if (resumed) { additionalNotice = twinCopy.draftPreserved; resumed = false; } message.textContent = ""; }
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
          aliasOverride: group.aliasOverride, defaultReceiver: group.defaultReceiver, instructions: group.instructions,
          monitorEnabled: group.monitorEnabled, monitorAction: group.monitorAction,
        })),
      } }));
      const savedInstance = instanceView(record(saved).instance, twinId);
      const savedGroups = groupsOf(record(saved).groups, twinId);
      draft.applyAuthoritativeSave({ instance: { ...savedInstance, ownerAccountId: owner }, groups: savedGroups.map(groupDraftOf) });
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
    basic.append(
      el("h2", "", twinCopy.basicSettings), field(twinCopy.twinName, name), field(twinCopy.agent, picker),
      button(twinCopy.editAgent, () => { if (cfg.agentId) goToAgent(false); }), button(twinCopy.createAgent, () => goToAgent(true)),
      note(twinCopy.enabledHelp), enabled, field(twinCopy.aliases, aliases), note(twinCopy.aliasesHelp),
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
    if (snapshot.groups.length === 0) editor.append(note(twinCopy.noGroups));
    const selected = selectedGroupId === null ? undefined : snapshot.groups.find(group => group.id === selectedGroupId);
    if (selected) editor.append(renderGroup(selected));
    else if (snapshot.groups.length > 0) editor.append(note("请选择一个会话群。"));

    const savebar = el("footer", "twin-savebar");
    savebar.append(note(snapshot.groups.length ? draft.dirtyText() : twinCopy.noDirty), note(twinCopy.saveScope));
    const save = button(saving ? twinCopy.saving : twinCopy.saveAll, () => void saveAll(), "button primary");
    save.disabled = saving || draft.dirtyItems().length === 0;
    savebar.append(save);
    body.append(savebar);
    if (busy) for (const control of body.querySelectorAll("button,input,select,textarea")) (control as HTMLInputElement).disabled = true;
  }

  function renderGroup(group: TwinGroupDraft): HTMLElement {
    const panel = el("section", "twin-group-editor");
    panel.append(el("h2", "", group.name), note(twinCopy.groupEnabledHelp));
    const receive = check(`twin-group-${group.id}`, twinCopy.groupEnabled, group.enabled, value => { draft.editGroup(group.id, { enabled: value }); render(); });
    const role = select(`twin-role-${group.id}`, [["observe", twinCopy.replyObserve], ["mention", twinCopy.replyMention], ["keyword", twinCopy.replyKeyword]], roleOf(group));
    role.addEventListener("change", () => {
      const next = role.value as "observe" | "mention" | "keyword";
      draft.editGroup(group.id, { defaultReceiver: next !== "observe", aliasOverride: next === "keyword" ? (group.aliasOverride ?? []) : [] });
      render();
    });
    const mode = select(`twin-mode-${group.id}`, [["approval", twinCopy.sendApproval], ["automatic", twinCopy.sendAutomatic]], group.replyMode);
    mode.addEventListener("change", () => { draft.editGroup(group.id, { replyMode: mode.value as TwinGroupDraft["replyMode"] }); render(); });
    const aliases = input(`twin-aliases-${group.id}`, (group.aliasOverride ?? []).join(", "));
    aliases.addEventListener("input", () => draft.editGroup(group.id, { aliasOverride: aliases.value.split(/[,\s]+/u).filter(Boolean) }));
    const common = el("div", "twin-config-grid");
    common.append(field(twinCopy.groupEnabled, receive.querySelector("input") as HTMLInputElement), field(twinCopy.replyMode, role), field(twinCopy.sendMode, mode));
    if (roleOf(group) === "keyword") common.append(field(twinCopy.triggerNames, aliases));
    panel.append(common);
    panel.append(note(twinCopy.shareScope));
    const advanced = el("details", "twin-advanced");
    advanced.append(el("summary", "", twinCopy.advanced), note(twinCopy.advancedHelp));
    const selfTrigger = check(`twin-self-trigger-${group.id}`, twinCopy.selfTrigger, group.selfTriggerEnabled, value => draft.editGroup(group.id, { selfTriggerEnabled: value }));
    const hostAccess = check(`twin-host-access-${group.id}`, twinCopy.hostAccess, group.hostExecutionAuthorized, value => draft.editGroup(group.id, { hostExecutionAuthorized: value }));
    advanced.append(field(twinCopy.selfTrigger, selfTrigger.querySelector("input") as HTMLInputElement), note(twinCopy.selfTriggerHelp), field(twinCopy.hostAccess, hostAccess.querySelector("input") as HTMLInputElement), note(twinCopy.hostAccessHelp));
    panel.append(advanced);
    const monitor = el("section", "twin-monitor-section");
    const monitorEnabled = check(`twin-monitor-enabled-${group.id}`, twinCopy.monitorEnabled, group.monitorEnabled, value => { draft.editGroup(group.id, { monitorEnabled: value }); render(); });
    const monitorAction = select(`twin-monitor-action-${group.id}`, [["owner", twinCopy.monitorOwner], ["group", twinCopy.monitorGroup], ["prompt", twinCopy.monitorPrompt]], group.monitorAction);
    monitorAction.addEventListener("change", () => draft.editGroup(group.id, { monitorAction: monitorAction.value as TwinGroupDraft["monitorAction"] }));
    const instructions = el("textarea") as HTMLTextAreaElement;
    instructions.id = `twin-monitor-instructions-${group.id}`;
    instructions.maxLength = 4000; instructions.value = group.instructions;
    instructions.addEventListener("input", () => draft.editGroup(group.id, { instructions: instructions.value }));
    monitor.append(el("h3", "", twinCopy.monitoring), note(twinCopy.monitorEnabledHelp), field(twinCopy.monitorEnabled, monitorEnabled.querySelector("input") as HTMLInputElement), field(twinCopy.monitorAction, monitorAction), field(twinCopy.monitorInstructions, instructions), note(twinCopy.monitorInstructionsHelp));
    panel.append(monitor);
    return panel;
  }

  draft.restoreSuspended();
  if (draft.dirtyItems().length > 0) resumed = true;
  void refresh();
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
