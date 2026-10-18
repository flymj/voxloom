import type { FeatureContext } from "../types.ts";
import { button, el, note } from "../../ui/dom.ts";
import { createFeatureForm, type FormValues } from "../../ui/feature-form.ts";
import { featureOn } from "../../core/features.ts";
import { drawer, emptyState, type Drawer } from "../../ui/index.ts";
import { createKbPicker, parseVisibleKbs, type KbPicker, type VisibleKb } from "../../ui/kb-picker.ts";
import { installationEditorDefinition } from "./editor.ts";
import { isRevisionConflict, isStale } from "./messages.ts";
import { parseAgentKnowledgePatch, parseKbCatalog, type Agent, type Conversation, type Installation, type KbCatalogEntry, type Workspace } from "./model.ts";

/** Everything the binding form needs, read once per page load. */
export interface BindingData {
  rows: Installation[]; conversations: Conversation[]; agents: Agent[]; workspaces: Workspace[];
  kbs: KbCatalogEntry[]; visibleKbs: VisibleKb[] | null; connections: Map<string, string>;
}
export const sessionKey = (item: { connectionId: string; conversationId: string }) => JSON.stringify([item.connectionId, item.conversationId]);

export async function loadBindingData(ctx: FeatureContext): Promise<BindingData> {
  ctx.guard();
  const [installations, discovered, agents, workspaces] = await Promise.all([ctx.request("/installations"), ctx.request("/conversations/discovered"), ctx.request("/agents"), featureOn("coding-pipeline") ? ctx.request("/coding-workspaces") : Promise.resolve([])]);
  // Connection names and the visible-KB listing only enrich the form; a failure of either must not blank it.
  const channels = await ctx.request("/channels").catch(() => null);
  const visibleKbs = parseVisibleKbs(await ctx.request("/knowledge/visible").catch(() => null));
  const kbs = visibleKbs ? [] : parseKbCatalog(await ctx.request("/knowloom/kbs").catch(() => null));
  ctx.guard();
  const connections = new Map<string, string>();
  if (Array.isArray(channels)) for (const c of channels as Array<{ connectionId?: unknown; displayName?: unknown }>) if (typeof c?.connectionId === "string" && typeof c.displayName === "string") connections.set(c.connectionId, c.displayName);
  return {
    rows: (installations as Installation[]).filter(i => i.provider !== "chat"),
    conversations: (discovered as Conversation[]).filter(c => c.provider !== "chat"),
    agents: (agents as Agent[]).map(a => ({ ...a, knowloomKbs: Array.isArray(a.knowloomKbs) ? a.knowloomKbs.filter((kb): kb is string => typeof kb === "string") : [] })),
    workspaces: workspaces as Workspace[], kbs, visibleKbs, connections,
  };
}

export interface BindingFormOptions {
  ctx: FeatureContext; data: () => BindingData; alive: () => boolean; writable: () => boolean;
  item?: Installation | undefined; preselect?: Conversation | undefined;
  /** A save was rejected because the binding changed elsewhere (HTTP 409). */
  onConflict: () => void;
  /** Called once the binding write is confirmed; `values` names the saved session. */
  onSaved: (saved: { connectionId: string; conversationId: string }) => void | Promise<void>;
  /** The Agent knowledge write landed but the binding write did not. */
  onPartial: (text: string) => void;
}

/** The binding editor (Agent, revision policy, repositories, knowledge) for one session. Saved with CAS: the Agent
 * knowledge selection goes first as its own CAS write, then the binding. */
export function createBindingForm(o: BindingFormOptions) {
  let disposed = false;
  const alive = () => !disposed && o.alive();
  const guard = () => { o.ctx.guard(); if (!alive()) throw new DOMException("Stale binding form", "AbortError"); };
  async function write(path: string, body: unknown, parse: (value: unknown) => unknown, method: "POST" | "PATCH" = "POST") {
    guard(); if (!o.writable()) throw new Error("当前会话只读，无法保存。");
    try { const value = await o.ctx.request(path, { method, body }); guard(); return parse(value); }
    catch (error) { if (alive() && !isStale(error) && isRevisionConflict(error)) o.onConflict(); throw error; }
  }
  const data = o.data();
  const { item, preselect } = o;
  let kbPicker: KbPicker | null = null, kbBaseline: string[] = [];
  const definition = installationEditorDefinition({ agents: () => o.data().agents, workspaces: data.workspaces, item, preselect, conversations: () => o.data().conversations, installations: () => o.data().rows }, async (path, body, parse, v) => {
    const agent = o.data().agents.find(a => a.agentId === String(v.agentId));
    const wanted = kbPicker ? kbPicker.selected() : data.kbs.filter(kb => v["kb-" + kb.kbId] === true).map(kb => kb.kbId);
    let knowledgePatched = false;
    if (agent && JSON.stringify([...agent.knowloomKbs].sort()) !== JSON.stringify([...wanted].sort())) {
      await write("/agents/" + encodeURIComponent(agent.agentId), { expectedRevision: agent.revision, knowloomKbs: wanted }, value => parseAgentKnowledgePatch(value, agent, wanted), "PATCH");
      knowledgePatched = true; kbBaseline = [...wanted];
    }
    try { return await write(path, body, parse); }
    catch (error) {
      if (knowledgePatched && alive()) o.onPartial("知识库关联已保存，但会话绑定未完成；请重新读取核对两者状态，勿重复保存。");
      throw error;
    }
  });
  const { spaces, pinChoices, unboundIn } = definition;
  const initial: FormValues = { ...definition.initial };
  const seed = data.agents.find(a => a.agentId === (item?.agentId ?? ""));
  for (const kb of data.kbs) initial["kb-" + kb.kbId] = seed?.knowloomKbs.includes(kb.kbId) ?? false;
  if (data.visibleKbs) { kbBaseline = [...(seed?.knowloomKbs ?? [])]; kbPicker = createKbPicker(data.visibleKbs, kbBaseline, () => {}); }
  const pickerHost = kbPicker ? el("div", "form-section") : null;
  if (pickerHost && kbPicker) pickerHost.append(el("h3", "", "知识库"), note("勾选即写入所选 Agent 的知识作用域；对该 Agent 绑定的每个会话都生效。"), kbPicker.node);
  const form = createFeatureForm({ ...o.ctx, isCurrent: () => alive() && o.writable(), guard }, {
    ...definition, initial, title: item ? "绑定设置" : "绑定新会话",
    autoScroll: false,
    ...(pickerHost && kbPicker ? { extra: pickerHost, extraDirty: () => JSON.stringify([...kbPicker!.selected()].sort()) !== JSON.stringify([...kbBaseline].sort()), onDiscard: () => kbPicker!.setSelected(kbBaseline) } : {}),
    fields: [...definition.fields, ...data.kbs.map(kb => ({ key: "kb-" + kb.kbId, label: kb.name, meta: kb.kbId, kind: "checkbox" as const, section: "kbs", ...(kb.queryable ? {} : { tag: "不可查询" }) }))],
    sections: { ...definition.sections, ...(data.kbs.length ? { kbs: { title: "知识库", hint: "勾选即写入所选 Agent 的知识作用域；对该 Agent 绑定的每个会话都生效。", filterable: true } } : {}) },
    submit: (values, context) => {
      // The identity of the saved session comes from the validated values, not from the DOM afterwards.
      saved = { connectionId: item?.connectionId ?? String(values.connectionId), conversationId: item?.conversationId ?? String(values.conversationId) };
      return definition.submit(values, context);
    },
    onSaved: () => o.onSaved(saved!),
  });
  let saved: { connectionId: string; conversationId: string } | undefined;

  const root = el("div", "vc-bind-form");
  if (!spaces.length) {
    const hint = el("div", "vc-inline-hint");
    hint.append(note("尚未登记代码仓库：本次绑定不含仓库授权。"), button("前往代码仓库", () => o.ctx.navigate("#workspaces"), "button small"));
    root.append(hint);
  }
  root.append(form.node);

  const get = (key: string) => form.node.querySelector('[name="' + key + '"]') as HTMLSelectElement;
  const clearRepositories = () => { for (const w of spaces) if (w.enabled) get("repository-" + w.codingWorkspaceId).value = "off"; get("defaultRepositoryId").value = ""; form.syncSections(); };
  const updatePin = () => {
    const control = get("pinnedAgentRevision"), choices = pinChoices(get("agentId").value); control.replaceChildren();
    for (const [value, label] of choices) { const option = el("option", "", label); option.value = value; control.append(option); } control.value = choices[0]?.[0] ?? "";
  };
  const live = () => alive() && !form.isBusy();
  const reseedKnowledge = () => {
    const next = o.data().agents.find(a => a.agentId === get("agentId").value);
    if (kbPicker) { kbBaseline = [...(next?.knowloomKbs ?? [])]; kbPicker.setSelected(kbBaseline); return; }
    for (const kb of data.kbs) (get("kb-" + kb.kbId) as unknown as HTMLInputElement).checked = next?.knowloomKbs.includes(kb.kbId) ?? false;
    form.syncSections();
  };
  get("agentId").addEventListener("change", () => { if (live()) { clearRepositories(); updatePin(); reseedKnowledge(); } });
  if (!item) {
    get("connectionId").addEventListener("change", () => {
      if (!live()) return;
      const select = get("conversationId"); select.replaceChildren();
      const choices = [["", "请选择会话"], ...unboundIn(get("connectionId").value).map(c => [c.conversationId, c.displayName] as [string, string])];
      for (const [id, label] of choices) { const option = el("option", "", label); option.value = id!; select.append(option); }
      select.value = ""; get("agentId").value = ""; clearRepositories(); updatePin();
    });
    get("conversationId").addEventListener("change", () => { if (live()) { get("agentId").value = ""; clearRepositories(); updatePin(); } });
  }
  return { node: root, form, spaces, dispose() { disposed = true; form.dispose(); root.replaceChildren(); } };
}

/** 绑定新会话 drawer (spec 6.8). Shared by the 会话 page and the 入站连接 detail. */
export function openBindingDrawer(o: {
  ctx: FeatureContext; data: BindingData; alive: () => boolean; writable: () => boolean; preselect?: Conversation | undefined;
  onSaved: (saved: { connectionId: string; conversationId: string }) => void | Promise<void>; onPartial: (text: string) => void;
}): Drawer & { isDirty(): boolean; isBusy(): boolean } {
  let built: ReturnType<typeof createBindingForm> | null = null;
  const base = drawer({ title: "绑定新会话", onClose: () => { built?.dispose(); built = null; } });
  const panel = Object.assign(base, { isDirty: () => !!built?.form.isDirty(), isBusy: () => !!built?.form.isBusy() });
  const unbound = o.data.conversations.filter(c => !o.data.rows.some(i => i.connectionId === c.connectionId && i.conversationId === c.conversationId));
  if (!unbound.length) {
    panel.body.append(emptyState({ message: "还没有可绑定的会话。先接入连接，并在群里给机器人发一条消息，会话就会出现在这里。", action: { label: "前往入站连接", onClick: () => { panel.close(); o.ctx.navigate("#channels/connections"); } } }));
    panel.footer.append(button("关闭", () => panel.close(), "button"));
    return panel;
  }
  panel.body.append(note("每个会话独立保存历史、知识与任务；仓库权限默认不授权，仅显式选择后生效。"));
  built = createBindingForm({
    ctx: o.ctx, data: () => o.data, alive: () => o.alive() && panel.root.isConnected, writable: o.writable, preselect: o.preselect, onConflict: () => {}, onPartial: o.onPartial,
    onSaved: async saved => { panel.close(); await o.onSaved(saved); },
  });
  panel.body.append(built.node);
  panel.footer.append(button("取消", () => panel.close(), "button"));
  return panel;
}

