import type { Provider } from "../connections/model.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { createWorkflowScope, type WorkflowResource } from "../../core/workflow.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { featureOn } from "../../core/features.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormField, type FormValues } from "../../ui/feature-form.ts";
import { bindingBody, parseInstallationMutation, pinVersions, repositories, type Agent, type Conversation, type Installation, type Workspace } from "./model.ts";

type PersistInstallation = (path: string, body: Record<string, unknown>, parse: (value: unknown) => Installation, values: FormValues) => Promise<unknown>;
interface BindingConnection { connectionId: string; provider: string; displayName: string; enabled: boolean }
interface FixedBindingTarget { agent: Agent; connection: BindingConnection; conversation: Conversation }
interface InstallationEditorOptions {
  agents: Agent[] | (() => Agent[]); workspaces: Workspace[]; item?: Installation | undefined; preselect?: Conversation | undefined;
  conversations: () => Conversation[]; installations: () => Installation[];
  /** Only a host-validated owned target may be fixed. DOM values cannot replace it. */
  fixed?: FixedBindingTarget;
}

/** Pure binding configuration, not Agent knowledge policy or a host lifecycle.
 * Picker helpers let Resources reseed dependent controls without another contract.
 * Discovery predicates use the host's live lists (or its accepted snapshot). */
export function installationEditorDefinition({ agents, workspaces, item, preselect, conversations, installations, fixed }: InstallationEditorOptions, persist: PersistInstallation) {
  const prior = repositories(item);
  const spaces = workspaces.filter(w => w.enabled || prior.some(p => p.codingWorkspaceId === w.codingWorkspaceId));
  for (const p of prior) if (!spaces.some(w => w.codingWorkspaceId === p.codingWorkspaceId)) spaces.push({ codingWorkspaceId: p.codingWorkspaceId, displayName: "原仓库（不可用）", enabled: false });
  const readAgents = typeof agents === "function" ? agents : () => agents;
  const candidates = readAgents().filter(a => a.enabled && a.kind === "local");
  const pinChoices = (agentId: string): Array<[string, string]> => pinVersions(candidates.find(a => a.agentId === agentId), item).map(revision => [String(revision), `${revision}${revision === candidates.find(a => a.agentId === agentId)?.revision ? "（当前修订）" : "（原固定修订）"}`]);
  const pins = pinChoices(fixed?.agent.agentId ?? item?.agentId ?? "");
  const connectionIds = [...new Set(conversations().map(c => c.connectionId))];
  const unboundIn = (connectionId: string) => conversations().filter(c => c.connectionId === connectionId && !installations().some(i => i.connectionId === c.connectionId && i.conversationId === c.conversationId));
  const targetValues = (v: FormValues): FormValues => fixed ? { ...v, agentId: fixed.agent.agentId, connectionId: fixed.connection.connectionId, conversationId: fixed.conversation.conversationId } : v;
  const fields: FormField[] = [
    ...(!item ? [{ key: "connectionId", label: "连接", kind: "select" as const, required: true, options: [["", "请选择连接"], ...connectionIds.map(id => [id, id])] as Array<[string, string]> }, { key: "conversationId", label: "会话", kind: "select" as const, required: true, options: (preselect ? [["", "请选择会话"], ...unboundIn(preselect.connectionId).map(c => [c.conversationId, c.displayName] as [string, string])] : [["", "请先选择连接"]]) as Array<[string, string]> }] : []),
    { key: "agentId", label: "Agent", required: true, kind: "select", options: [["", "请选择 Agent"], ...candidates.map(a => [a.agentId, a.displayName] as [string, string])] },
    { key: "agentRevisionPolicy", label: "Agent 修订策略", fold: "advanced", kind: "select", options: [["follow_latest", "跟随最新"], ["pinned", "固定修订"]] },
    { key: "pinnedAgentRevision", label: "固定版本", fold: "advanced", kind: "select", options: pins, hint: "仅固定修订时生效；保留原版本，升级须显式选择当前修订。" },
    ...spaces.map(w => { const priorMode = prior.find(p => p.codingWorkspaceId === w.codingWorkspaceId)?.accessMode; return { key: "repository-" + w.codingWorkspaceId, label: w.displayName, kind: "select" as const, section: "repos", fold: "advanced", selectedValues: ["read_only", "controlled_write"], ...(w.enabled ? {} : { tag: "原授权不可用" + (priorMode ? " · " + priorMode : "") }), options: (w.enabled ? [["off", "不授权"], ["read_only", "只读"], ["controlled_write", "受控写入"]] : [["unavailable", "待处理：须收回"], ["off", "收回授权"]]) as Array<[string, string]> }; }),
    { key: "defaultRepositoryId", label: "默认仓库", fold: "advanced", kind: "select", options: [["", "单仓库自动默认；多仓库请显式选择"], ...spaces.map(w => [w.codingWorkspaceId, w.displayName] as [string, string])] },
    { key: "dreamTimeOverride", label: "梦境时刻覆盖", fold: "advanced", hint: "留空继承；none 关闭；HH:mm 覆盖。回复模式和网页访问另行设置。" },
  ];
  if (fixed) {
    fields.splice(0, item ? 1 : 3,
      { key: "connectionId", label: "连接", kind: "select", disabled: true, options: [[fixed.connection.connectionId, fixed.connection.displayName]] },
      { key: "conversationId", label: "会话", kind: "select", disabled: true, options: [[fixed.conversation.conversationId, fixed.conversation.displayName]] },
      { key: "agentId", label: "Agent", kind: "select", disabled: true, options: [[fixed.agent.agentId, fixed.agent.displayName]] });
  }
  const initial = targetValues({ connectionId: preselect?.connectionId ?? "", conversationId: preselect?.conversationId ?? "", agentId: item?.agentId ?? "", agentRevisionPolicy: item?.agentRevisionPolicy ?? "follow_latest", pinnedAgentRevision: pins[0]?.[0] ?? "", dreamTimeOverride: item?.dreamTimeOverride ?? "", defaultRepositoryId: prior.find(p => p.isDefault)?.codingWorkspaceId ?? "" });
  for (const w of spaces) initial["repository-" + w.codingWorkspaceId] = w.enabled ? prior.find(p => p.codingWorkspaceId === w.codingWorkspaceId)?.accessMode ?? "off" : "unavailable";
  const definition: FeatureFormDefinition = {
    id: "installation", title: item ? "更换绑定" : "绑定新会话", fields, initial, saveLabel: "保存绑定",
    // R9: revision policy, repository grants and the dream time are low-frequency operator settings; the agent stays at the top.
    folds: { advanced: { title: "高级", summary: v => {
      const repos = spaces.filter(w => ["read_only", "controlled_write"].includes(String(v["repository-" + w.codingWorkspaceId]))).length;
      return [v.agentRevisionPolicy === "pinned" ? "固定修订" : "跟随最新", repos ? repos + " 个仓库" : "无仓库授权", ...(String(v.dreamTimeOverride ?? "").trim() ? ["梦境 " + String(v.dreamTimeOverride).trim()] : [])].join(" · ");
    } } },
    sections: spaces.length ? { repos: { title: "代码仓库", hint: "每个仓库独立授权，可同时授予多个；未选择的仓库不获得任何访问。", countLabel: "已授权", wide: true } } : {},
    validate: values => {
      const v = targetValues(values);
      if (!item && (!conversations().some(c => c.connectionId === v.connectionId && c.conversationId === v.conversationId) || installations().some(i => i.connectionId === v.connectionId && i.conversationId === v.conversationId))) return "请选择尚未绑定的已发现会话；已有绑定请更换绑定。";
      try { bindingBody(v, spaces, readAgents(), item); return null; } catch (error) { return (error as Error).message; }
    },
    submit: values => {
      const v = targetValues(values), body = bindingBody(v, spaces, readAgents(), item), { expectedRevision: _revision, ...fields } = body;
      return persist(item ? "/installations/" + encodeURIComponent(item.installationId) + "/rebind" : "/installations/bind", body, value => parseInstallationMutation(value, { ...(item ? { installationId: item.installationId, revision: item.revision } : {}), connectionId: item?.connectionId ?? String(v.connectionId), conversationId: item?.conversationId ?? String(v.conversationId), fields: { ...fields, ...(fixed ? { provider: fixed.connection.provider, state: "active", enabled: true } : {}) } }), v);
    },
  };
  return { ...definition, spaces, pinChoices, unboundIn };
}

export interface ContextualInstallationEditorOptions {
  agentId: string; connectionId: string; conversationId: string; installationId?: string; provider?: Provider;
  onSaved: (resource: WorkflowResource) => void | Promise<void>;
}
interface BindingSnapshot extends FixedBindingTarget { item: Installation | undefined; workspaces: Workspace[] }
const UNKNOWN = "上一次操作结果未知，可能已在服务端完成；不会自动重发。草稿已保留，请重新读取并接受最新状态后再操作。";

/** Destination-only editor, usable inline or in the caller's reviewed overlay.
 * Current-user lists are a client-side fence, not a substitute for service auth.
 * No Agent-wide policy, personal credentials, navigation, enable or test calls. */
export function createContextualInstallationEditor(ctx: FeatureContext, options: ContextualInstallationEditorOptions): FeaturePage {
  const { agentId, connectionId, conversationId, installationId, onSaved } = options;
  const scope = createWorkflowScope(ctx, "Installation binding"), local = scope.context;
  const node = el("section"), editor = el("div"), review = el("div"), message = status(), actions = el("div", "buttons");
  let form: ReturnType<typeof createFeatureForm> | undefined;
  let disposed = false, blocked = false, reading = false, reviewing = false, completing = false, callbackFailed = false;
  let epoch = 0, readEpoch = 0, navigation = 0;
  let saved: WorkflowResource | undefined;
  const current = () => !disposed && scope.isCurrent();
  const writable = () => current() && ctx.session.status === "ready" && !ctx.session.busy && (ctx.session.operator || ctx.session.user?.enabled === true);
  const isBusy = () => current() && (reading || reviewing || completing || !!form?.isBusy());
  const isDirty = () => current() && !saved && (blocked || !!form?.isDirty());
  const guard = (e: number) => { scope.guard(); if (!current() || e !== epoch) throw new Error("Stale binding editor"); };
  const reload = button("重新读取", () => { void refresh(); });
  const accept = button("重新读取并接受最新状态", () => { void reconcile(); });
  const recover = button("使用已保存绑定", () => { if (current() && !isBusy() && callbackFailed) void complete(epoch); });
  actions.append(reload, accept, recover);
  node.append(note("知识能力由 Agent 在其他设置中管理，对该 Agent 的所有会话生效；此处不更改知识权限。"),
    note("保存后会话绑定处于启用状态；不会启用连接、测试 Agent 或发送测试消息。仓库默认不授权，仅显式选择后生效；服务端仍会校验授权。"), message, editor, review, actions);

  function syncControls() {
    reload.disabled = accept.disabled = !current() || isBusy() || !!saved;
    recover.hidden = !callbackFailed; recover.disabled = !current() || completing;
    const disabled = !writable() || reading || reviewing || !!saved;
    for (const control of form?.node.querySelectorAll<HTMLInputElement>("input,select,textarea,button") ?? []) {
      control.disabled = disabled || ["agentId", "connectionId", "conversationId"].includes(control.name);
    }
  }
  function clearOwnedSubtree(root: HTMLElement) {
    // Capture descendants before clearing parents: detached options, labels and
    // text nodes can outlive the editor through retained DOM references.
    for (const element of [root, ...root.querySelectorAll<HTMLElement>("*")].reverse()) {
      for (const key of ["value", "defaultValue", "name"] as const) if (key in element) (element as HTMLInputElement)[key] = "";
      element.id = element.title = "";
      for (const name of element.getAttributeNames?.() ?? ["id", "name", "title", "value", "for", "aria-describedby"]) element.removeAttribute(name);
      if ("disabled" in element) (element as HTMLInputElement).disabled = true;
      for (const child of Array.from(element.childNodes ?? [])) child.textContent = "";
      element.textContent = "";
    }
  }
  function closeForm() {
    epoch++; form?.dispose(); if (form) clearOwnedSubtree(form.node);
    form = undefined; clearOwnedSubtree(editor);
  }
  async function complete(e: number) {
    if (!current() || e !== epoch || !saved || completing) return;
    completing = true; callbackFailed = false; message.textContent = "绑定已保存。"; syncControls();
    try { await onSaved(saved); }
    catch {
      if (current() && e === epoch) {
        callbackFailed = true;
        message.textContent = "绑定已保存，但返回上一步失败。可使用已保存绑定或关闭编辑器；不会再次创建或更换绑定。";
      }
    } finally { completing = false; if (current() && e === epoch) syncControls(); }
  }
  function mount(snapshot: BindingSnapshot) {
    closeForm(); const e = epoch;
    const definition = installationEditorDefinition({ agents: [snapshot.agent], workspaces: snapshot.workspaces, item: snapshot.item, fixed: snapshot,
      conversations: () => [snapshot.conversation], installations: () => snapshot.item ? [snapshot.item] : [] }, async (path, body, parse) => {
      guard(e);
      if (!writable() || blocked || reading || reviewing || saved) throw new Error("Binding write blocked");
      try {
        const value = await local.request(path, { method: "POST", body }); guard(e);
        if (!writable()) throw new Error("Read only");
        const result = parse(value);
        // Latch a bounded, public receipt before any parent callback. Callback
        // failure is not a failed write, and can never authorize a second POST.
        saved = scope.validateResource({ resourceId: result.installationId, revision: result.revision });
        syncControls(); return saved;
      } catch {
        // The form still owns its busy flag here. Do not freeze the recovery
        // buttons in that transient state; their actions check isBusy live.
        if (current() && e === epoch) { blocked = true; readEpoch++; clearOwnedSubtree(review); message.textContent = UNKNOWN; }
        throw new Error("重新读取并接受最新状态后再操作。");
      }
    });
    form = createFeatureForm({ ...local, isCurrent: () => current() && e === epoch, guard: () => guard(e) }, {
      ...definition, autoScroll: false,
      validate: v => !writable() ? "当前会话只读，无法保存绑定。" : saved ? "绑定已保存，不会重复保存。" : blocked || reading || reviewing ? "请重新读取并接受最新状态。" : definition.validate?.(v) ?? null,
      onSaved: () => complete(e),
    });
    if (!definition.spaces.length) editor.append(note("尚未登记代码仓库：本次绑定不含仓库授权。可稍后在编程工作区登记，再显式授权。"));
    editor.append(form.node); syncControls();
  }
  function describe(snapshot: BindingSnapshot) {
    return `${snapshot.agent.displayName} · ${snapshot.connection.displayName} · ${snapshot.conversation.displayName}\n${snapshot.item ? "绑定修订 " + snapshot.item.revision : "尚无绑定"} · ${snapshot.connection.enabled ? "连接已启用" : "连接未启用（本次不会启用）"}`;
  }
  async function read(): Promise<BindingSnapshot | undefined> {
    const r = ++readEpoch, e = epoch; reading = true; syncControls();
    let failure = "目标无法编辑或读取失败；请重新读取当前用户的 Agent、钉钉连接与已发现会话，不会自动替换目标。";
    try {
      guard(e);
      const data = await Promise.all([local.request("/agents"), local.request("/channels"), local.request("/conversations/discovered"), local.request("/installations"), featureOn("coding-pipeline") ? local.request("/coding-workspaces") : Promise.resolve([])]);
      guard(e); if (r !== readEpoch) return;
      // These are owned-list shape/identity checks, not a second binding or
      // mutation contract. Binding validation and receipts remain in model.ts.
      const list = <T>(value: unknown): T[] => {
        if (!Array.isArray(value) || value.some(row => !row || typeof row !== "object" || Array.isArray(row))) throw new Error("Invalid owned list");
        return value as T[];
      };
      const exactly = <T>(rows: T[], match: (row: T) => boolean): T => {
        const matches = rows.filter(match); if (matches.length !== 1) throw new Error("Unavailable owned target"); return matches[0]!;
      };
      const text = (value: unknown) => typeof value === "string" && value.trim().length > 0;
      const revision = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
      const agent = exactly(list<Agent>(data[0]), row => row.agentId === agentId);
      const connection = exactly(list<BindingConnection>(data[1]), row => row.connectionId === connectionId);
      const conversation = exactly(list<Conversation>(data[2]), row => row.connectionId === connectionId && row.conversationId === conversationId);
      if (!text(agentId) || !text(connectionId) || !text(conversationId) || agent.enabled !== true || agent.kind !== "local" || !revision(agent.revision) || !text(agent.displayName) ||
        connection.provider !== (options.provider ?? "dingtalk") || !text(connection.displayName) || typeof connection.enabled !== "boolean" || conversation.provider !== connection.provider || !text(conversation.displayName)) throw new Error("Unavailable binding context");
      const rows = list<Installation>(data[3]);
      if (rows.some(row => !text(row.installationId) || !text(row.connectionId) || !text(row.conversationId))) throw new Error("Invalid installation list");
      const bound = rows.filter(row => row.connectionId === connectionId && row.conversationId === conversationId);
      const item = installationId === undefined ? undefined : exactly(rows, row => row.installationId === installationId);
      if (!item && bound.length) {
        failure = "此会话已有绑定；请核对后明确选择编辑已有绑定，不会自动更换绑定。可重新读取核对。";
        throw new Error("Unexpected existing binding");
      }
      if (item && (bound.length !== 1 || bound[0] !== item || item.agentId !== agentId || item.provider !== connection.provider || !revision(item.revision))) throw new Error("Mismatched installation");
      if (item && list<{ codingWorkspaceId: string }>(repositories(item)).some(binding => !text(binding.codingWorkspaceId))) throw new Error("Invalid prior repositories");
      const workspaces = list<Workspace>(data[4]);
      if (workspaces.some(w => !text(w.codingWorkspaceId) || !text(w.displayName) || typeof w.enabled !== "boolean") || new Set(workspaces.map(w => w.codingWorkspaceId)).size !== workspaces.length) throw new Error("Invalid workspace list");
      // Retain only public fields needed here, never connection credentials or
      // Agent knowledge configuration from a wider response object.
      const snapshot: BindingSnapshot = {
        agent: { agentId, displayName: agent.displayName, revision: agent.revision, kind: agent.kind, enabled: agent.enabled, knowloomKbs: [] },
        connection: { connectionId, displayName: connection.displayName, provider: connection.provider, enabled: connection.enabled },
        conversation: { connectionId, conversationId, displayName: conversation.displayName, provider: conversation.provider },
        item, workspaces: workspaces.map(w => ({ codingWorkspaceId: w.codingWorkspaceId, displayName: w.displayName, enabled: w.enabled })),
      };
      clearOwnedSubtree(review); review.append(note("当前用户读取到的目标："), note(describe(snapshot)));
      return snapshot;
    } catch {
      if (current() && e === epoch && r === readEpoch) { if (form) blocked = true; clearOwnedSubtree(review); message.textContent = failure; }
    } finally { reading = false; if (current()) syncControls(); }
  }
  async function refresh() {
    if (!current() || isBusy() || saved) return;
    const preserve = blocked || !!form?.isDirty();
    const snapshot = await read(); if (!snapshot || !current()) return;
    if (preserve || blocked || form?.isDirty()) {
      message.textContent = blocked ? UNKNOWN + "已读取，尚未接受最新状态。" : "草稿已保留，尚未接受最新状态。需要替换草稿时，请选择重新读取并接受最新状态。";
    } else { mount(snapshot); message.textContent = ""; }
  }
  async function reconcile() {
    if (!current() || isBusy() || saved) return;
    const e = epoch; reviewing = true; syncControls();
    try {
      // Always read anew: a refresh, a failed read, or a pre-write snapshot is
      // never acceptance of an unknown write. New mode cannot become rebind.
      const snapshot = await read(); if (!snapshot || !current()) return;
      const answer = await local.dialogs.ask("接受最新状态", (blocked ? "上一次操作可能已在服务端完成，不会重发。请核对目标与修订。\n" : "") + describe(snapshot) + "\n将放弃草稿并使用刚读取的版本；不会自动保存。", [["no", "继续编辑"], ["yes", "放弃草稿并接受"]] as const, "no");
      guard(e); if (answer !== "yes") return;
      blocked = false; mount(snapshot); message.textContent = "已接受最新状态。";
    } catch { /* Stale questions never authorize writes. */ }
    finally { reviewing = false; if (current()) syncControls(); }
  }
  async function beforeLeave(): Promise<boolean> {
    if (!current()) return true;
    if (isBusy()) return false;
    const e = epoch, n = ++navigation;
    try {
      const allowed = blocked
        ? await local.dialogs.ask("离开绑定编辑器", "上一次操作结果未知，可能已在服务端完成。离开不会自动重发，也不会接受最新状态；请核对目标与修订。", [["stay", "留在此处核对"], ["leave", "离开编辑器"]] as const, "stay") === "leave"
        : saved ? true : await form?.beforeLeave() ?? true;
      if (!current()) return true;
      return allowed && n === navigation && e === epoch && !isBusy();
    } catch { return !current(); }
  }
  syncControls();
  return { node, isBusy, isDirty, beforeLeave, refresh, dispose() {
    disposed = true; scope.dispose(); readEpoch++; navigation++; reading = reviewing = completing = blocked = callbackFailed = false; saved = undefined;
    closeForm(); clearOwnedSubtree(node);
  } };
}
