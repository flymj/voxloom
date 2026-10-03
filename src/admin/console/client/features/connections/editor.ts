import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition } from "../../ui/feature-form.ts";
import { connectionBody, connectionFields, parseConnectionMutation, providers, validateConnection, type Connection, type Provider } from "./model.ts";

type PersistConnection = (path: string, body: Record<string, unknown>, method: "POST" | "PATCH", parse: (value: unknown) => Connection) => Promise<unknown>;

/** Shared configuration only: each host retains its own write fence and completion.
 * The singleton predicate reads the host's current rows or accepted snapshot at validation. */
export function connectionEditorDefinition({ provider, item, name = "", hasWorkbench }: {
  provider: Provider; item?: Connection | undefined; name?: string; hasWorkbench: () => boolean;
}, persist: PersistConnection): FeatureFormDefinition {
  return {
    id: "connection", title: item ? "连接设置" : "接入连接", fields: connectionFields(provider, !!item),
    initial: item ? { ...item, defaultAgentId: item.defaultAgentId ?? "", streamingCardTemplateId: item.streamingCardTemplateId ?? "", codingCardTemplateId: item.codingCardTemplateId ?? "", reactionEmoji: item.reactionEmoji ?? "" } as unknown as Record<string, string | boolean> : { displayName: name }, saveLabel: "保存连接",
    validate: v => !item && provider === "workbench" && hasWorkbench() ? "工作台为单例，已有连接请使用设置。" : validateConnection(provider, v),
    submit: v => persist(item ? "/channels/" + encodeURIComponent(item.connectionId) : "/channels", connectionBody(provider, v, item), item ? "PATCH" : "POST", value => parseConnectionMutation(value, { provider, ...(item ? { connectionId: item.connectionId, revision: item.revision } : {}), fields: { displayName: String(v.displayName).trim() } })),
  };
}

export interface ContextualConnectionEditorOptions {
  provider: Provider;
  connectionId?: string;
  onSaved: (resource: { resourceId: string; revision: number }) => void;
}
interface ConnectionSnapshot { rows: Connection[]; item: Connection | undefined }
const UNKNOWN = "上一次操作结果未知，可能已在服务端完成；不会自动重发。草稿已保留，凭据已清空。请重新读取并接受最新状态后再操作。";

/** Local editor for a contextual host. The captured context, never an Agent or
 * a model owner, owns /channels. No navigation, binding or separate enable/test-send mutation. */
export function createContextualConnectionEditor(ctx: FeatureContext, options: ContextualConnectionEditorOptions): FeaturePage {
  const { provider, connectionId, onSaved } = options;
  const node = el("section"), editor = el("div"), review = el("div"), message = status(), actions = el("div", "buttons");
  let form: ReturnType<typeof createFeatureForm> | undefined;
  let disposed = false, blocked = false, reading = false, reviewing = false, completing = false, callbackFailed = false;
  let epoch = 0, readEpoch = 0, navigation = 0;
  let saved: Readonly<{ resourceId: string; revision: number }> | undefined;
  const current = () => {
    if (disposed || !ctx.isCurrent()) return false;
    try { ctx.guard(); return true; } catch { return false; }
  };
  const writable = () => current() && ctx.session.status === "ready" && !ctx.session.busy && (ctx.session.operator || ctx.session.user?.enabled === true);
  const isBusy = () => current() && (reading || reviewing || completing || !!form?.isBusy());
  const isDirty = () => current() && (blocked || !!form?.isDirty());
  const guard = (e: number) => { if (!current() || e !== epoch) throw new Error("Stale connection editor"); };
  const reload = button("重新读取", () => { void refresh(); });
  const accept = button("重新读取并接受最新状态", () => { void reconcile(); });
  const recover = button("使用已保存连接", () => { if (current() && !isBusy() && callbackFailed) void complete(epoch); });
  recover.hidden = true;
  actions.append(reload, accept, recover);
  node.append(note("连接类型：" + (providers.find(p => p[0] === provider)?.[1] ?? "不支持")),
    note(connectionId === undefined ? "新建连接后后台会尝试连接；保存不会绑定 Agent 或自动发送测试。" : "保存会保留现有启用状态；不会绑定 Agent 或自动发送测试。"), message, editor, review, actions);

  function syncControls() {
    reload.disabled = accept.disabled = !current() || isBusy() || !!saved;
    recover.hidden = !callbackFailed;
    // onSaved finishes before the form drops its busy flag. Recovery owns only
    // callback work; its click guard still checks the whole editor dynamically.
    recover.disabled = !current() || completing;
    // The form owns its own busy fieldset. Individual controls also stay locked
    // after a receipt, even when that fieldset's finally block runs.
    const disabled = !writable() || reading || reviewing || !!saved;
    for (const control of form?.node.querySelectorAll<HTMLInputElement>("input,select,textarea,button") ?? []) control.disabled = disabled;
  }
  function closeForm() { epoch++; form?.dispose(); form?.node.replaceChildren(); form = undefined; editor.replaceChildren(); }
  async function complete(e: number) {
    if (!current() || e !== epoch || !saved || completing) return;
    completing = true; callbackFailed = false; message.textContent = "连接已保存。"; syncControls();
    try { await onSaved(saved); }
    catch {
      if (current() && e === epoch) {
        callbackFailed = true;
        message.textContent = "连接已保存，但返回上一步失败。可使用已保存连接或关闭编辑器；不会再次创建或保存连接。";
      }
    } finally { completing = false; if (current() && e === epoch) syncControls(); }
  }
  function mount(snapshot: ConnectionSnapshot) {
    closeForm(); const e = epoch;
    const definition = connectionEditorDefinition({ provider, item: snapshot.item, hasWorkbench: () => snapshot.rows.some(row => row.provider === "workbench") }, async (path, body, method, parse) => {
      guard(e);
      if (!writable() || blocked || reading || reviewing || saved) throw new Error("Connection write blocked");
      try {
        const value = await ctx.request(path, { method, body }); guard(e);
        if (!writable()) throw new Error("Read only");
        const result = parse(value);
        // Latch success BEFORE invoking the parent. A failed callback is not a
        // failed creation, and must never make a second POST possible.
        saved = Object.freeze({ resourceId: result.connectionId, revision: result.revision });
        syncControls(); return saved;
      } catch {
        if (current() && e === epoch) { blocked = true; readEpoch++; review.replaceChildren(); message.textContent = UNKNOWN; }
        throw new Error("重新读取并接受最新状态后再操作。");
      }
    });
    form = createFeatureForm({ ...ctx, isCurrent: () => current() && e === epoch, guard: () => guard(e) }, {
      ...definition, autoScroll: false,
      validate: values => !writable() ? "当前会话只读，无法保存连接。" : saved ? "连接已保存，不会重复保存。" : blocked || reading || reviewing ? "请重新读取并接受最新状态。" : definition.validate?.(values) ?? null,
      onSaved: () => complete(e),
    });
    editor.append(form.node); syncControls();
  }
  function describe(rows: Connection[]) {
    return rows.map(row => `${row.displayName} · ${row.connectionId} · 修订 ${row.revision} · 凭据版本 ${row.secretGeneration}`).join("\n") || "当前用户尚无此类型连接。";
  }
  async function read(): Promise<ConnectionSnapshot | undefined> {
    const r = ++readEpoch, e = epoch; reading = true; syncControls();
    try {
      guard(e);
      if (!providers.some(p => p[0] === provider)) throw new Error("Unsupported provider");
      const data = await ctx.request("/channels"); guard(e);
      if (r !== readEpoch) return;
      if (!Array.isArray(data)) throw new Error("Invalid owned list");
      const matches = connectionId === undefined ? [] : data.filter(row => row?.connectionId === connectionId);
      if (connectionId !== undefined && (matches.length !== 1 || matches[0].provider !== provider)) throw new Error("Unavailable connection");
      const rows = data.filter(row => row && providers.some(p => p[0] === row.provider))
        .map(row => parseConnectionMutation(row, { provider: row.provider }));
      const item = connectionId === undefined ? undefined : rows.find(row => row.connectionId === connectionId);
      review.replaceChildren(note("当前用户读取到的连接："), note(describe(item ? [item] : rows.filter(row => row.provider === provider))));
      return { rows, item };
    } catch {
      if (current() && e === epoch && r === readEpoch) {
        if (form) blocked = true;
        review.replaceChildren();
        message.textContent = connectionId === undefined ? "读取连接失败；请重新读取，尚未接受最新状态。" : "连接无法编辑或读取失败；请重新读取当前用户的连接，不会改为新建。";
      }
    } finally { reading = false; if (current()) syncControls(); }
  }
  async function refresh() {
    if (!current() || isBusy() || saved) return;
    const preserve = blocked || !!form?.isDirty();
    const snapshot = await read(); if (!snapshot || !current()) return;
    if (preserve) {
      message.textContent = blocked ? UNKNOWN + "已读取，尚未接受最新状态。" : "草稿已保留，尚未接受最新状态。需要替换草稿时，请选择重新读取并接受最新状态。";
    } else { mount(snapshot); message.textContent = ""; }
  }
  async function reconcile() {
    if (!current() || isBusy() || saved) return;
    const e = epoch; reviewing = true; syncControls();
    try {
      // This explicit action always reads anew. Refresh alone cannot unlock an
      // unknown write, nor can a pre-write read be reused as acceptance.
      const snapshot = await read(); if (!snapshot || !current()) return;
      const warning = blocked ? "上一次操作可能已在服务端完成，不会重发。" + (connectionId === undefined ? "请先核对已有连接，继续新建可能重复创建。" : "请先核对修订与凭据版本。") : "";
      const answer = await ctx.dialogs.ask("接受最新状态", warning + describe(snapshot.item ? [snapshot.item] : snapshot.rows.filter(row => row.provider === provider)) + "\n将放弃草稿并使用刚读取的版本；不会自动保存。", [["no", "继续编辑"], ["yes", "放弃草稿并接受"]] as const, "no");
      guard(e); if (answer !== "yes") return;
      blocked = false; mount(snapshot); message.textContent = "已接受最新状态。";
    } catch { /* Stale or cancelled local questions never authorize a write. */ }
    finally { reviewing = false; if (current()) syncControls(); }
  }
  async function beforeLeave(): Promise<boolean> {
    if (!current()) return true;
    if (isBusy()) return false;
    const e = epoch, n = ++navigation;
    try {
      const allowed = blocked
        ? await ctx.dialogs.ask("离开连接编辑器", "上一次操作结果未知，可能已在服务端完成。离开不会自动重发，也不会接受最新状态；请核对目标修订与凭据版本。", [["stay", "留在此处核对"], ["leave", "离开编辑器"]] as const, "stay") === "leave"
        : await form?.beforeLeave() ?? true;
      if (!current()) return true;
      return allowed && n === navigation && e === epoch && !isBusy();
    } catch { return !current(); }
  }
  syncControls();
  return { node, isBusy, isDirty, beforeLeave, refresh, dispose() {
    disposed = true; readEpoch++; navigation++; reading = reviewing = completing = blocked = callbackFailed = false; saved = undefined;
    closeForm();
    for (const child of Array.from(node.querySelectorAll("*")).reverse()) child.textContent = "";
    node.replaceChildren();
  } };
}
