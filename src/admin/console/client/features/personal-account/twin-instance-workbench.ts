import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, select, status, tableScroll } from "../../ui/dom.ts";
import { boolean, integer, multilineText, oneOf, record, scrub, text, uuid } from "./metadata.ts";
import { instanceAliases, instanceView, twinInstancesBase, type TwinInstanceView } from "./twin-instance-contract.ts";
import { sharedTwinDraftStore, type TwinGroupDraft } from "./twin-draft-store.ts";
import { twinCopy } from "./twin-copy.ts";
import { ApiError } from "../../core/errors.ts";
import { createKbPicker, parseVisibleKbs, type VisibleKb } from "../../ui/kb-picker.ts";

type ShareLevel = "read" | "write" | "high";
interface ShareSelection { skills: string[]; plugins: Array<{ id: string; level: ShareLevel }>; mcp: Array<{ serverId: string; tools: Array<{ name: string; level: ShareLevel }> }>; knowledge: string[] }
interface ShareCatalog {
  skills: Array<{ name: string; level: ShareLevel }>;
  plugins: Array<{ id: string; name: string }>;
  mcp: Array<{ id: string; name: string; available: boolean; tools: Array<{ name: string; level: ShareLevel; share: "read" | "write"; readOnly: boolean }> }>;
  knowledge: string[];
  platformKnowledge: Array<{ id: string; name: string }>;
}
interface ShareEdit { groupId: string; revision: number; selection: ShareSelection; catalog: ShareCatalog; kbs: VisibleKb[]; plan: { token: string; preview: string[] } | null }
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
  share: ShareSelection;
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
      revision: integer(row.revision, 1), instructions: row.instructions === undefined ? "" : multilineText(row.instructions, 4000),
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
        knowledge: share.knowledge === undefined ? [] : Array.isArray(share.knowledge) ? share.knowledge.map(value => text(value, 512)) : (() => { throw Error("invalid knowledge"); })(),
      },
    };
  });
}

function catalogOf(value: unknown): ShareCatalog {
  const row = record(value);
  if (!Array.isArray(row.skills) || row.skills.length > 512 || !Array.isArray(row.plugins) || row.plugins.length > 512 || !Array.isArray(row.mcp) || row.mcp.length > 64) throw Error("invalid catalog");
  return {
    skills: row.skills.map(item => { const skill = record(item); return { name: text(skill.name, 128), level: oneOf(skill.level, ["read", "write", "high"] as const) }; }),
    plugins: row.plugins.map(item => { const plugin = record(item); return { id: text(plugin.id, 128), name: text(plugin.name, 256) }; }),
    knowledge: row.knowledge === undefined ? [] : Array.isArray(row.knowledge) ? row.knowledge.map(item => text(item, 512)) : (() => { throw Error("invalid knowledge"); })(),
    platformKnowledge: row.platformKnowledge === undefined ? [] : Array.isArray(row.platformKnowledge) ? row.platformKnowledge.map(item => { const kb = record(item); return { id: text(kb.id, 512), name: text(kb.name, 512) }; }) : (() => { throw Error("invalid platform knowledge"); })(),
    mcp: row.mcp.map(item => {
      const server = record(item);
      if (!Array.isArray(server.tools) || server.tools.length > 256) throw Error("invalid tools");
      return {
        id: text(server.id, 128), name: text(server.name, 256), available: boolean(server.available),
        tools: server.tools.map(tool => {
          const entry = record(tool);
          return { name: text(entry.name, 256), level: oneOf(entry.level, ["read", "write", "high"] as const), share: oneOf(entry.share, ["read", "write"] as const), readOnly: boolean(entry.readOnly) };
        }),
      };
    }),
  };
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

function failureCode(error: unknown): string {
  const value = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof value === "string" ? value.toLowerCase() : "";
}
function failureStatus(error: unknown): number | null {
  const value = error !== null && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  return typeof value === "number" ? value : null;
}
function failureText(error: unknown): string {
  const code = failureCode(error), status = failureStatus(error);
  if (status === 0) return twinCopy.saveUnknown;
  if (status === 401) return twinCopy.identityChanged;
  if (code.startsWith("twin_")) return (error as Error).message || twinCopy.genericFailure;
  if (code === "conflict") return twinCopy.twinConflict;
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
  let fieldError: { key: string; text: string } | null = null;
  let shareEdit: ShareEdit | null = null;
  let agentListWarning = "";
  let agentNavigation = false, navigationToken = 0;
  let candidates: Array<{ id: string; name: string; hint: string }> = [];
  let addGroupOpen = false, addGroupQuery = "";

  const current = () => !disposed && ctx.isCurrent();
  const groupDraft = (id: string): TwinGroupDraft => draft.snapshot().groups.find(group => group.id === id) ?? (() => { throw Error("unknown twin group"); })();

  function dispose(): void { if (disposed) return; disposed = true; draft.dispose(owner, twinId); scrub(node); }
  async function read(): Promise<void> {
    const [agentsRead, configRead, groupsRead, draftsRead, statusRead] = await Promise.allSettled([
      ctx.request("/api/auth/v1/agents"), ctx.request(base + "/config"), ctx.request(base + "/groups"),
      ctx.request(base + "/drafts"), ctx.request(base + "/status"),
    ]);
    if (!current()) return;
    if (configRead.status === "rejected") throw configRead.reason;
    if (groupsRead.status === "rejected") throw groupsRead.reason;
    if (draftsRead.status === "rejected") throw draftsRead.reason;
    if (statusRead.status === "rejected") throw statusRead.reason;
    if (agentsRead.status === "fulfilled") {
      const rawAgents = agentsRead.value;
      if (!Array.isArray(rawAgents) || rawAgents.length > 200) throw Error("invalid agents");
      agents = rawAgents.flatMap(value => {
        const row = record(value);
        return row.ownerAccountId === owner && row.kind === "local" ? [{ id: text(row.agentId, 128), name: text(row.name, 120) }] : [];
      });
      agentListWarning = "";
    } else agentListWarning = twinCopy.agentListFailed;
    const nextConfig = instanceView(configRead.value, twinId), nextGroups = groupsOf(groupsRead.value, twinId);
    config = nextConfig; groups = nextGroups; drafts = draftsOf(draftsRead.value); listener = statusOf(statusRead.value);
    const inputState = {
      owner, twinId, name: nextConfig.name, agentId: nextConfig.agentId,
      additionalInstructions: nextConfig.additionalInstructions, enabled: nextConfig.enabled,
      revision: nextConfig.revision, defaultAliases: nextConfig.defaultAliases,
      groups: nextGroups.map(group => groupDraftOf(group, nextConfig.defaultAliases)),
    };
    if (!draft.isOpenFor(owner, twinId)) draft.open(inputState);
    else draft.loadServer(inputState);
    const remembered = selectedGroupId ?? draft.snapshot().selectedGroupId;
    selectedGroupId = remembered && nextGroups.some(group => group.id === remembered) ? remembered : nextGroups[0]?.id ?? null;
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
  function persistSnapshot(next: { name?: string; agentId?: string; enabled?: boolean; defaultAliases?: string[]; additionalInstructions?: string }, rerender = false): void {
    agentNavigation = false;
    if (next.name !== undefined) draft.editName(next.name);
    if (next.agentId !== undefined) draft.editAgent(next.agentId);
    if (next.enabled !== undefined) draft.editEnabled(next.enabled);
    if (next.defaultAliases !== undefined) draft.editDefaultAliases(next.defaultAliases);
    if (next.additionalInstructions !== undefined) draft.editAdditionalInstructions(next.additionalInstructions);
    if (rerender) render();
    else { syncSaveBar(); syncDirtyMarkers(); }
  }
  function goToAgent(create: boolean): void {
    if (!current() || busy || saving) return;
    if (!create && !draft.snapshot().config.agentId) return;
    agentNavigation = true;
    const token = ++navigationToken;
    // A refused navigation never reaches beforeLeave; do not let the bypass
    // outlive the attempt and silently skip a later leave prompt.
    setTimeout(() => { if (navigationToken === token) agentNavigation = false; }, 1500);
    resumed = true;
    const editHash = draft.suspendForAgentNavigation();
    ctx.navigate(create ? "#agents/new" : editHash);
  }
  const appendFieldError = (parent: HTMLElement, key: string, control?: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): void => {
    if (fieldError?.key !== key) return;
    const error = note(fieldError.text, "hint twin-field-error");
    error.id = "twin-error-" + key.replace(":", "-");
    if (control) { control.setAttribute("aria-invalid", "true"); control.setAttribute("aria-describedby", error.id); }
    parent.append(error);
  };
  async function discardGroup(group: TwinGroupDraft): Promise<void> {
    if (!current() || busy || saving) return;
    const answer = await ctx.dialogs.ask(twinCopy.discardGroup(group.name), twinCopy.discardGroupMessage, [["stay", twinCopy.discardGroupStay], ["discard", twinCopy.discardGroupConfirm]] as const, "stay");
    if (!current() || busy || answer !== "discard") return;
    draft.revertGroup(group.id);
    fieldError = null;
    render();
  }
  function setFieldError(key: string, text: string): void {
    fieldError = { key, text };
    message.textContent = twinCopy.saveFailed + " " + text;
    const groupId = key.startsWith("monitor:") || key.startsWith("triggers:") ? key.slice(key.indexOf(":") + 1) : null;
    if (groupId !== null && draft.snapshot().groups.some(group => group.id === groupId)) { tab = "runtime"; selectedGroupId = groupId; }
    render();
  }
  /** Read-only diagnosis after an ambiguous conflict; it never retries the write. */
  async function diagnose(dirtyBefore: readonly TwinGroupDraft[]): Promise<string | null> {
    try { await read(); } catch { return null; }
    if (!current()) return null;
    if (config !== null && config.archivedAt !== null) return twinCopy.archived;
    const fresh = new Map(groups.map(group => [group.id, group]));
    const before = draft.snapshot();
    // Keep the user's values; advance only the CAS base so a deliberate retry
    // after this read can actually reapply instead of conflicting again.
    draft.rebase({ ...(config === null ? {} : { revision: config.revision }), groups: groups.map(group => ({ id: group.id, revision: group.revision })) });
    const removed = dirtyBefore.find(group => !fresh.has(group.id));
    if (removed) return twinCopy.groupConflict(removed.name);
    const changed = dirtyBefore.filter(group => fresh.get(group.id)!.revision !== group.revision);
    if (changed.length > 0) return twinCopy.groupConflict(changed[0]!.name);
    if (config !== null && config.revision !== before.config.revision) return twinCopy.twinConflict;
    if (!agents.some(agent => agent.id === before.config.agentId)) return twinCopy.agentUnavailable;
    const issue = before.groups.find(group => (listener?.resourceIssues ?? []).some(item => item.groupName === group.name));
    if (issue) return twinCopy.resourceChanged(issue.name);
    return twinCopy.conflictUnattributed;
  }
  async function applySaveFailure(error: unknown, dirtyBefore: readonly TwinGroupDraft[]): Promise<void> {
    const code = failureCode(error), status = failureStatus(error);
    if (status === 0) { message.textContent = twinCopy.saveUnknown; return; }
    if (status === 401) { message.textContent = twinCopy.identityChanged; return; }
    if (code === "twin_configuration_committed_unrefreshed") { message.textContent = twinCopy.runtimeRefreshFailed; return; }
    if (code.startsWith("twin_")) { message.textContent = (error as Error).message || twinCopy.genericFailure; return; }
    if (status === 400) { message.textContent = twinCopy.saveFailed; return; }
    if (code === "conflict" || code === "not_found") {
      const diagnosis = await diagnose(dirtyBefore);
      message.textContent = diagnosis ?? (code === "conflict" ? twinCopy.twinConflict : twinCopy.genericFailure);
      return;
    }
    message.textContent = twinCopy.genericFailure;
  }
  async function saveAll(): Promise<void> {
    if (!current() || saving) return;
    agentNavigation = false;
    fieldError = null;
    const snapshot = draft.snapshot(), dirty = draft.dirtyItems(), dirtyGroups = draft.dirtyGroups();
    if (dirty.length === 0) return;
    if (snapshot.config.name.trim() === "") { setFieldError("name", twinCopy.nameRequired); return; }
    if (snapshot.config.name.trim().length > 120) { setFieldError("name", twinCopy.nameTooLong); return; }
    if (!snapshot.config.agentId || (agentListWarning === "" && !agents.some(agent => agent.id === snapshot.config.agentId))) { setFieldError("agent", twinCopy.agentRequired); return; }
    try { instanceAliases(snapshot.config.defaultAliases); } catch { setFieldError("aliases", twinCopy.aliasesInvalid); return; }
    if (snapshot.config.additionalInstructions.length > 4000) { setFieldError("additional", twinCopy.additionalTooLong); return; }
    for (const group of snapshot.groups) {
      if (group.role === "keyword" && (group.aliasOverride ?? snapshot.config.defaultAliases).length === 0) { setFieldError("triggers:" + group.id, twinCopy.triggerRequired); return; }
      if (group.role === "keyword" && group.aliasOverride !== null) { try { instanceAliases(group.aliasOverride); } catch { setFieldError("triggers:" + group.id, twinCopy.aliasesInvalid); return; } }
      if (group.monitorEnabled && group.instructions.trim() === "") { setFieldError("monitor:" + group.id, twinCopy.monitorRequired(group.name)); return; }
    }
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
      const savedById = new Map(savedGroups.map(group => [group.id, group]));
      const merged = groups.map(group => savedById.get(group.id) ?? group);
      for (const group of savedGroups) if (!merged.some(item => item.id === group.id)) merged.push(group);
      config = savedInstance; groups = merged; shareEdit = null;
      message.textContent = twinCopy.saved(dirty.length);
      try { await read(); }
      catch { message.textContent = twinCopy.refreshFailed; }
    } catch (error) { if (current()) await applySaveFailure(error, dirtyGroups); }
    finally { saving = false; if (current()) render(); }
  }

  function render(): void {
    agentNavigation = false;
    scrub(body); body.replaceChildren();
    if (!current() || !loaded) return;
    const snapshot = draft.snapshot(), cfg = snapshot.config;
    const header = el("header", "twin-toolbar");
    const title = el("h1", "", (cfg.name || "数字分身") + " · 数字分身");
    title.id = "twin-title";
    header.append(title, button(twinCopy.back, () => { agentNavigation = false; if (!busy) ctx.navigate("#digital-twins"); }));
    body.append(header);
    if (additionalNotice) { body.append(note(additionalNotice)); additionalNotice = ""; }
    if (config && config.archivedAt !== null) body.append(note(twinCopy.archived));

    const workbench = el("div", "twin-workbench"), sidebar = el("aside", "twin-sidebar"), editor = el("main", "twin-editor");
    workbench.append(sidebar, editor); body.append(workbench);

    const basic = el("section", "twin-basic-settings");
    const name = input("twin-instance-name", cfg.name);
    name.maxLength = 120;
    name.addEventListener("input", () => persistSnapshot({ name: name.value }));
    const aliases = input("twin-instance-aliases", cfg.defaultAliases.join(", "));
    aliases.maxLength = 264;
    aliases.addEventListener("input", () => persistSnapshot({ defaultAliases: aliases.value.split(/[,\s]+/u).filter(Boolean) }));
    const additional = el("textarea") as HTMLTextAreaElement;
    additional.id = "twin-additional-instructions";
    additional.maxLength = 4000;
    additional.value = cfg.additionalInstructions;
    additional.placeholder = twinCopy.additionalPlaceholder;
    additional.setAttribute("aria-label", twinCopy.additionalInstructions);
    additional.addEventListener("input", () => persistSnapshot({ additionalInstructions: additional.value }));
    const picker = select("twin-agent", [["", twinCopy.agentRequired], ...agents.map(agent => [agent.id, agent.name] as const)], cfg.agentId);
    picker.addEventListener("change", () => persistSnapshot({ agentId: picker.value }, true));
    const enabled = check("twin-enabled", twinCopy.enabled, cfg.enabled, value => persistSnapshot({ enabled: value }));
    const agentRow = el("div", "twin-agent-row");
    agentRow.append(field(twinCopy.agent, picker), button(twinCopy.editAgent, () => goToAgent(false)), button(twinCopy.createAgent, () => goToAgent(true)));
    basic.append(el("h2", "", twinCopy.basicSettings), field(twinCopy.twinName, name));
    appendFieldError(basic, "name", name);
    basic.append(agentRow);
    appendFieldError(basic, "agent", picker);
    basic.append(enabled, note(twinCopy.enabledHelp), field(twinCopy.aliases, aliases));
    appendFieldError(basic, "aliases", aliases);
    basic.append(note(twinCopy.aliasesHelp), el("h3", "", twinCopy.additionalInstructions), additional);
    appendFieldError(basic, "additional", additional);
    basic.append(note(twinCopy.additionalHelp));
    if (agentListWarning) basic.append(note(agentListWarning));
    if (cfg.agentId && loaded && !agents.some(agent => agent.id === cfg.agentId)) basic.append(note(twinCopy.agentMissing));
    if (agents.length === 0) basic.append(note(twinCopy.noAgents));
    editor.append(basic);

    sidebar.append(el("h2", "", "会话群"));
    const groupList = el("nav", "twin-group-list");
    for (const group of snapshot.groups) {
      const choice = button("", () => { selectedGroupId = group.id; draft.selectGroup(group.id); render(); }, "twin-group-choice");
      choice.id = `twin-select-${group.id}`;
      choice.setAttribute("aria-pressed", String(selectedGroupId === group.id));
      choice.append(el("strong", "", group.name), el("span", "", (group.enabled ? "已接收" : "未接收") + (draft.dirtyGroups().some(item => item.id === group.id) ? " · 未保存" : "")));
      groupList.append(choice);
    }
    sidebar.append(groupList);
    const addGroupSection = el("details", "twin-add-group");
    addGroupSection.open = addGroupOpen;
    addGroupSection.addEventListener("toggle", () => { addGroupOpen = addGroupSection.open; });
    const query = input("twin-add-group-query", addGroupQuery);
    query.maxLength = 128;
    query.addEventListener("input", () => { addGroupQuery = query.value; });
    const search = button(twinCopy.addGroupSearch, () => { addGroupOpen = true; addGroupQuery = query.value; void searchGroups(query.value); });
    search.id = "twin-add-group-search";
    search.disabled = busy || saving;
    addGroupSection.append(el("summary", "", twinCopy.addGroup), field(twinCopy.addGroupQuery, query), search);
    const results = el("div", "twin-add-group-results");
    for (const candidate of candidates) {
      const row = el("div", "twin-add-group-row");
      row.append(el("span", "", candidate.name), button(twinCopy.addGroupAdd, () => void addGroup(candidate)));
      results.append(row);
    }
    if (candidates.length > 0) addGroupSection.append(results);
    sidebar.append(addGroupSection);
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
    const summary = note(saving ? twinCopy.savingSummary : draft.dirtyText()); summary.id = "twin-save-summary";
    savebar.append(summary, note(twinCopy.saveScope));
    const save = button(saving ? twinCopy.saving : twinCopy.saveAll, () => void saveAll(), "button primary");
    save.id = "twin-save-button";
    save.disabled = saving || draft.dirtyItems().length === 0;
    savebar.append(save);
    body.append(savebar);
    if (config && config.archivedAt !== null) for (const control of body.querySelectorAll("input,select,textarea")) (control as HTMLInputElement).disabled = true;
    if (busy || saving) for (const control of body.querySelectorAll("button,input,select,textarea")) (control as HTMLInputElement).disabled = true;
  }

  function clearFieldFeedback(): void {
    if (!fieldError) return;
    body.querySelector("#twin-error-" + fieldError.key.replace(":", "-"))?.remove();
    for (const control of body.querySelectorAll("[aria-invalid=true]")) { control.removeAttribute("aria-invalid"); control.removeAttribute("aria-describedby"); }
    fieldError = null;
    if ((message.textContent ?? "").startsWith(twinCopy.saveFailed)) message.textContent = "";
  }
  function syncSaveBar(): void {
    agentNavigation = false;
    clearFieldFeedback();
    const title = body.querySelector("#twin-title");
    if (title) title.textContent = (draft.snapshot().config.name || "数字分身") + " · 数字分身";
    const summary = body.querySelector("#twin-save-summary") as HTMLElement | null;
    const save = body.querySelector("#twin-save-button") as HTMLButtonElement | null;
    if (summary) summary.textContent = saving ? twinCopy.savingSummary : draft.dirtyText();
    if (save) save.disabled = saving || draft.dirtyItems().length === 0;
  }
  function syncDirtyMarkers(): void {
    for (const group of draft.snapshot().groups) {
      const choice = body.querySelector(`#twin-select-${group.id}`);
      const label = choice?.querySelector("span") as HTMLElement | null;
      if (label) label.textContent = (group.enabled ? "已接收" : "未接收") + (draft.dirtyGroups().some(item => item.id === group.id) ? " · 未保存" : "");
    }
    if (selectedGroupId !== null) {
      const discard = body.querySelector(`#twin-discard-${selectedGroupId}`) as HTMLButtonElement | null;
      if (discard) discard.disabled = !draft.dirtyGroups().some(item => item.id === selectedGroupId);
    }
  }

  async function openTab(next: "runtime" | "telemetry" | "sharing" | "history"): Promise<void> {
    if (!current() || busy) return;
    tab = next;
    draft.selectTab(next);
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

  function shareFailure(error: unknown, group: TwinGroupDraft | undefined): string {
    return failureCode(error) === "conflict" && group ? twinCopy.groupConflict(group.name) : failureText(error);
  }
  async function searchGroups(query: string): Promise<void> {
    if (!current() || busy || saving) return;
    const value = query.trim();
    addGroupOpen = true; addGroupQuery = query;
    if (!value) { message.textContent = twinCopy.addGroupEmpty; return; }
    busy = true; render();
    try {
      const raw = record(await ctx.request(base + "/group-search", { method: "POST", body: { query: value } }));
      if (!Array.isArray(raw.candidates) || raw.candidates.length > 500) throw Error("invalid candidates");
      candidates = raw.candidates.map(item => { const row = record(item); return { id: uuid(row.id), name: text(row.name, 512), hint: text(row.hint, 16) }; });
      message.textContent = raw.complete === false ? twinCopy.addGroupIncomplete : candidates.length === 0 ? twinCopy.noSearch : "";
    } catch (error) { if (current()) message.textContent = failureText(error); }
    finally { busy = false; if (current()) render(); }
  }
  async function addGroup(candidate: { id: string; name: string }): Promise<void> {
    if (!current() || busy || saving) return;
    busy = true; render();
    try {
      const saved = groupsOf(await ctx.request(base + "/groups", { method: "POST", body: { candidateIds: [candidate.id] } }), twinId);
      candidates = [];
      for (const group of saved) draft.mergeServerGroup(groupDraftOf(group, draft.snapshot().config.defaultAliases));
      await read();
      const added = saved[0]?.id;
      if (added && groups.some(group => group.id === added)) { selectedGroupId = added; draft.selectGroup(added); }
      message.textContent = twinCopy.addGroupAdded(candidate.name);
    } catch (error) { if (current()) message.textContent = failureText(error); }
    finally { busy = false; if (current()) render(); }
  }
  async function openSharing(group: TwinGroupDraft): Promise<void> {
    if (!current() || busy) return;
    busy = true; render();
    try {
      const catalog = catalogOf(await ctx.request(base + "/resources"));
      let visible: VisibleKb[] = [];
      try { visible = parseVisibleKbs(await ctx.request("/knowledge/visible")) ?? []; } catch { /* knowledge catalogs are optional */ }
      const platform = catalog.platformKnowledge.map(kb => ({ ref: `p:platform/${kb.id}`, source: "provisioned" as const, sourceId: "p:platform", label: "平台", kbId: kb.id, name: kb.name, queryable: true, docs: 0 }));
      const allowed = new Set(catalog.knowledge);
      const platformAllowed = platform.filter(kb => allowed.has(kb.ref));
      const kbs = [...platformAllowed, ...visible.filter(kb => allowed.has(kb.ref) && !platformAllowed.some(item => item.ref === kb.ref))];
      const currentGroup = groups.find(item => item.id === group.id);
      if (!current() || !currentGroup) throw Error("missing group");
      shareEdit = { groupId: group.id, revision: currentGroup.revision, selection: structuredClone(currentGroup.share), catalog, kbs, plan: null };
    } catch (error) { if (current()) message.textContent = shareFailure(error, group); }
    finally { busy = false; if (current()) render(); }
  }
  async function previewSharing(edit: ShareEdit): Promise<void> {
    if (!current() || busy) return;
    busy = true; render();
    try {
      const raw = record(await ctx.request(`${base}/groups/${edit.groupId}/share-plan`, { method: "POST", body: { expectedRevision: edit.revision, ...edit.selection } }));
      if (!Array.isArray(raw.preview) || raw.preview.length > 512) throw Error("invalid preview");
      edit.plan = { token: uuid(raw.token), preview: raw.preview.map(item => text(item, 512)) };
    } catch (error) { if (current()) message.textContent = shareFailure(error, draft.snapshot().groups.find(item => item.id === edit.groupId)); }
    finally { busy = false; if (current()) render(); }
  }
  async function confirmSharing(edit: ShareEdit): Promise<void> {
    if (!current() || busy || edit.plan === null) return;
    busy = true; render();
    try {
      const saved = groupsOf([await ctx.request(`${base}/groups/${edit.groupId}/share-confirm`, { method: "POST", body: { token: edit.plan.token, expectedRevision: edit.revision } })], twinId)[0];
      if (!saved || saved.id !== edit.groupId) throw Error("invalid group");
      shareEdit = null;
      try { await read(); draft.rebase({ groups: groups.map(group => ({ id: group.id, revision: group.revision })) }); message.textContent = twinCopy.shareConfirmed; }
      catch { message.textContent = twinCopy.refreshFailed; }
    } catch (error) { if (current()) message.textContent = shareFailure(error, draft.snapshot().groups.find(item => item.id === edit.groupId)); }
    finally { busy = false; if (current()) render(); }
  }
  function renderSharing(group: TwinGroupDraft | undefined): HTMLElement {
    const section = el("section", "twin-sharing");
    section.append(el("h2", "", "共享能力"));
    if (!group) { section.append(note("请先选择一个会话群。")); return section; }
    const currentGroup = groups.find(item => item.id === group.id);
    section.append(note(currentGroup ? `已共享 ${currentGroup.share.skills.length} 个技能、${currentGroup.share.plugins.length} 个插件、${currentGroup.share.mcp.length} 个 MCP 服务、${currentGroup.share.knowledge.length} 个知识库` : "共享能力状态未读取。"), note(twinCopy.shareScope));
    const configure = button("配置共享资源", () => void openSharing(group));
    configure.disabled = busy;
    section.append(configure);
    if (!shareEdit || shareEdit.groupId !== group.id) return section;
    const edit = shareEdit, stale = currentGroup === undefined || edit.revision !== currentGroup.revision;
    if (stale) section.append(note("群配置已变化；请重新打开共享资源并确认最新选择。"));
    section.append(note("共享后群成员可使用所选能力；MCP 写工具仍需独立审批。"));
    const skills = el("div", "twin-share-skills"), plugins = el("div", "twin-share-plugins");
    section.append(skills, plugins);
    for (const skill of edit.catalog.skills) {
      skills.append(check(`twin-share-skill-${skill.name}`, `技能 ${skill.name} · ${skill.level}`, edit.selection.skills.includes(skill.name), yes => {
        edit.selection.skills = edit.selection.skills.filter(name => name !== skill.name);
        if (yes) edit.selection.skills.push(skill.name);
        edit.plan = null; render();
      }));
    }
    for (const plugin of edit.catalog.plugins) {
      const levels = select(`twin-share-plugin-${plugin.id}`, [["", "不共享"], ["read", "读"], ["write", "写"], ["high", "高风险"]], edit.selection.plugins.find(item => item.id === plugin.id)?.level ?? "");
      levels.addEventListener("change", () => {
        edit.selection.plugins = edit.selection.plugins.filter(item => item.id !== plugin.id);
        if (levels.value) edit.selection.plugins.push({ id: plugin.id, level: levels.value as ShareLevel });
        edit.plan = null; render();
      });
      plugins.append(field(`插件 ${plugin.name}`, levels));
    }
    const knowledgeSection = el("div", "twin-share-knowledge");
    section.append(knowledgeSection);
    if (edit.catalog.knowledge.length === 0) knowledgeSection.append(note("该 Agent 尚未绑定知识库；请先在 Agent 配置中添加，再回到这里选择。"));
    else {
      knowledgeSection.append(note("本群可用的 Agent 知识库（只读）。启用后，群成员可以通过分身看到这些知识库的回答。"));
      knowledgeSection.append(createKbPicker(edit.kbs, edit.selection.knowledge, refs => { edit.selection.knowledge = refs; edit.plan = null; render(); }).node);
      if (edit.kbs.length < edit.catalog.knowledge.length) knowledgeSection.append(note(`有 ${edit.catalog.knowledge.length - edit.kbs.length} 个绑定知识库当前列不出来（可能已撤销或未授权），不会自动扩大。`));
    }
    edit.catalog.mcp.forEach((server, serverIndex) => {
      const box = el("section", "twin-share-server"); box.append(el("h4", "", server.name)); section.append(box);
      if (!server.available) { box.append(note(`${server.name}：无法读取工具，请检查连接与权限。`)); return; }
      server.tools.forEach((tool, toolIndex) => {
        const choices: Array<readonly [string, string]> = [["", "不共享"]];
        if (tool.share === "read") choices.push(["read", "读"]);
        if (tool.share === "write" && !tool.readOnly) { if (tool.level !== "high") choices.push(["write", "写"]); choices.push(["high", "高风险"]); }
        const control = select(`twin-share-mcp-${serverIndex}-${toolIndex}`, choices, edit.selection.mcp.find(item => item.serverId === server.id)?.tools.find(item => item.name === tool.name)?.level ?? "");
        control.addEventListener("change", () => {
          let item = edit.selection.mcp.find(value => value.serverId === server.id);
          if (!item) { item = { serverId: server.id, tools: [] }; edit.selection.mcp.push(item); }
          item.tools = item.tools.filter(value => value.name !== tool.name);
          if (control.value) item.tools.push({ name: tool.name, level: control.value as ShareLevel });
          edit.selection.mcp = edit.selection.mcp.filter(value => value.tools.length);
          edit.plan = null; render();
        });
        box.append(field(tool.name, control));
      });
    });
    const preview = button("预览共享", () => void previewSharing(edit));
    preview.disabled = busy || stale;
    section.append(preview);
    if (edit.plan) {
      section.append(note("确认后以下能力可在本群使用："));
      for (const line of edit.plan.preview) section.append(note(line));
      const confirm = button("确认共享", () => void confirmSharing(edit));
      confirm.disabled = busy || stale;
      section.append(confirm);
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
    const receive = check(`twin-group-${group.id}`, twinCopy.groupEnabled, group.enabled, value => { draft.editGroup(group.id, { enabled: value }); syncSaveBar(); syncDirtyMarkers(); });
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
    aliases.addEventListener("input", () => { draft.editGroup(group.id, { aliasOverride: aliases.value.split(/[,\s]+/u).filter(Boolean) }); syncSaveBar(); syncDirtyMarkers(); });
    const common = el("div", "twin-config-grid");
    common.append(field(twinCopy.groupEnabled, receive.querySelector("input") as HTMLInputElement), field(twinCopy.replyMode, role), field(twinCopy.sendMode, mode));
    if (roleOf(group) === "keyword") {
      common.append(field(twinCopy.triggerNames, aliases, twinCopy.triggerNamesHelp));
      const inherit = check(`twin-alias-inherit-${group.id}`, "继承默认触发名", inherited, value => {
        const current = draft.snapshot().groups.find(item => item.id === group.id)!;
        draft.editGroup(group.id, { aliasOverride: value ? null : (current.aliasOverride ?? draft.snapshot().config.defaultAliases) });
        render();
      });
      common.append(field("触发名来源", inherit.querySelector("input") as HTMLInputElement));
    }
    panel.append(common);
    appendFieldError(panel, "triggers:" + group.id, aliases);
    panel.append(note(twinCopy.shareScope));
    const advanced = el("details", "twin-advanced");
    advanced.append(el("summary", "", twinCopy.advanced), note(twinCopy.advancedHelp));
    const selfTrigger = check(`twin-self-trigger-${group.id}`, twinCopy.selfTrigger, group.selfTriggerEnabled, value => { draft.editGroup(group.id, { selfTriggerEnabled: value }); syncSaveBar(); syncDirtyMarkers(); });
    const hostAccess = check(`twin-host-access-${group.id}`, twinCopy.hostAccess, group.hostExecutionAuthorized, value => { draft.editGroup(group.id, { hostExecutionAuthorized: value }); syncSaveBar(); syncDirtyMarkers(); });
    advanced.append(field(twinCopy.selfTrigger, selfTrigger.querySelector("input") as HTMLInputElement), note(twinCopy.selfTriggerHelp), field(twinCopy.hostAccess, hostAccess.querySelector("input") as HTMLInputElement), note(twinCopy.hostAccessHelp));
    panel.append(advanced);
    const monitor = el("section", "twin-monitor-section");
    const monitorEnabled = check(`twin-monitor-enabled-${group.id}`, twinCopy.monitorEnabled, group.monitorEnabled, value => { draft.editGroup(group.id, { monitorEnabled: value }); render(); });
    const monitorAction = select(`twin-monitor-action-${group.id}`, [["owner", twinCopy.monitorOwner], ["group", twinCopy.monitorGroup], ["prompt", twinCopy.monitorPrompt]], group.monitorAction);
    monitorAction.addEventListener("change", () => { draft.editGroup(group.id, { monitorAction: monitorAction.value as TwinGroupDraft["monitorAction"] }); syncSaveBar(); render(); });
    const instructions = el("textarea") as HTMLTextAreaElement;
    instructions.id = `twin-monitor-instructions-${group.id}`;
    instructions.maxLength = 4000; instructions.value = group.instructions;
    instructions.setAttribute("aria-label", twinCopy.monitorInstructions);
    const count = el("span", "twin-instructions-count", `${group.instructions.length}/4000`);
    instructions.addEventListener("input", () => { draft.editGroup(group.id, { instructions: instructions.value }); count.textContent = `${instructions.value.length}/4000`; syncSaveBar(); syncDirtyMarkers(); });
    const fill = button("插入提醒模板", () => { instructions.value = twinCopy.groupInstructionsTemplate; draft.editGroup(group.id, { instructions: instructions.value }); count.textContent = `${instructions.value.length}/4000`; syncSaveBar(); syncDirtyMarkers(); });
    const meta = el("div", "twin-instructions-meta"); meta.append(count, fill);
    const actionHelp = { owner: twinCopy.monitorOwnerHelp, group: twinCopy.monitorGroupHelp, prompt: twinCopy.monitorPromptHelp }[group.monitorAction];
    monitor.append(el("h3", "", twinCopy.monitoring), note(twinCopy.monitorEnabledHelp), field(twinCopy.monitorEnabled, monitorEnabled.querySelector("input") as HTMLInputElement), field(twinCopy.monitorAction, monitorAction), note(actionHelp), field(twinCopy.monitorInstructions, instructions), meta, note(twinCopy.monitorInstructionsHelp));
    appendFieldError(monitor, "monitor:" + group.id, instructions);
    panel.append(monitor);
    const dirty = draft.dirtyGroups().some(item => item.id === group.id);
    const discard = button(twinCopy.discardGroupAction, () => void discardGroup(group));
    discard.id = `twin-discard-${group.id}`;
    discard.disabled = !dirty;
    panel.append(discard);
    return panel;
  }

  if (!draft.hasSuspended()) draft.clear(owner, twinId);
  draft.restoreSuspended();
  if (initialTab === undefined) tab = draft.snapshot().activeTab;
  if (selectedGroupId === null) selectedGroupId = draft.snapshot().selectedGroupId;
  if (draft.dirtyItems().length > 0) resumed = true;
  return {
    node,
    refresh,
    dispose,
    isBusy: () => busy || saving,
    isDirty: () => draft.dirtyItems().length > 0,
    beforeLeave: async () => {
      if (!current()) return true;
      if (agentNavigation) { agentNavigation = false; navigationToken++; return true; }
      if (busy || saving) return false;
      if (draft.dirtyItems().length === 0) return true;
      return await ctx.dialogs.ask(twinCopy.leaveTitle, draft.leaveDescription(), [[ "stay", twinCopy.leaveStay ], ["leave", twinCopy.leaveDiscard]] as const, "stay") === "leave";
    },
  };
}
