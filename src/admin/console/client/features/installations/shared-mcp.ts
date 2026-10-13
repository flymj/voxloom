import { button, check, el, field, note, select, status } from "../../ui/dom.ts";
import { parseSharedMcp, SHARED_MCP_STATUS_LABELS, type Conversation, type Installation, type SharedMcpEntry } from "./model.ts";

interface Failure { status: number; code: string; message: string; extra?: Record<string, unknown> }
/** Structural view of a rejected request (the Console's ApiError, or any object carrying the same fields). */
const failure = (error: unknown): Failure | null => {
  const r = error as Partial<Failure> | null;
  return r && typeof r === "object" && typeof r.status === "number" && typeof r.code === "string" ? { status: r.status, code: r.code, message: String(r.message ?? ""), ...(r.extra ? { extra: r.extra } : {}) } : null;
};
interface ServerChoice { serverId: string; label: string }
interface ToolChoice { name: string; description: string }
export interface SharedMcpSectionOptions {
  item: Installation; conversation?: Conversation | undefined;
  request: (path: string, init?: { method: string; body: unknown }) => Promise<unknown>;
  writable: () => boolean; isCurrent: () => boolean;
  /** Called after a confirmed save; the host reloads and closes. */
  onSaved: (item: Installation) => void | Promise<void>;
}

/** Group chats only: a direct conversation (or a non-DingTalk one) cannot share tools. Unknown kind still shows; the server decides. */
export function sharedMcpApplies(item: Installation, conversation?: Conversation): boolean {
  return item.provider === "dingtalk" && item.state !== "unbound_retained" && conversation?.conversationKind !== "direct";
}
export function sharedMcpPreview(entries: Array<{ label: string; tools: string[] }>): string {
  return entries.map(e => `本群任何成员（含外部成员，无需绑定）@机器人时，可以用你在「${e.label}」的凭据调用以下只读工具，结果会公开在本群；这些对话将不能联网；范围由该服务凭据的可读范围决定。\n工具：${e.tools.join("、")}`).join("\n");
}
type Access = "read" | "write";
/** serverId -> tool name -> access. The Console only adds read tools for now; existing write entries are carried through unchanged. */
const clone = (entries: SharedMcpEntry[]) => new Map(entries.map(e => [e.serverId, new Map(e.tools.map(t => [t.name, t.access] as const))] as const));

export function createSharedMcpSection(o: SharedMcpSectionOptions): HTMLElement | null {
  if (!sharedMcpApplies(o.item, o.conversation)) return null;
  const original = parseSharedMcp(o.item.sharedMcp);
  const draft = clone(original);
  const labels = new Map<string, string>();
  const section = el("div", "form-section"), list = el("div"), adder = el("div"), review = el("div"), msg = status();
  section.dataset.section = "shared-mcp";
  let servers: ServerChoice[] | null = null, tools: ToolChoice[] | null = null, picked = "", ack = false, serverPreview = "", busy = false;
  const label = (id: string) => labels.get(id) ?? id;
  const had = (id: string, name: string, access: Access) => original.find(e => e.serverId === id)?.tools.some(t => t.name === name && t.access === access) === true;
  const expands = () => [...draft].some(([id, map]) => [...map].some(([name, access]) => !(had(id, name, access) || (access === "read" && had(id, name, "write")))));
  const canon = (rows: Array<[string, Array<[string, Access]>]>) => JSON.stringify(rows.map(([id, tools]) => [id, [...tools].sort()]));
  const changed = () => canon([...draft].map(([id, map]) => [id, [...map]])) !== canon(original.map(e => [e.serverId, e.tools.map(t => [t.name, t.access] as [string, Access])]));
  const hasWrite = () => [...draft.values()].some(map => [...map.values()].includes("write"));
  const needsAck = () => expands() || serverPreview !== "";
  const alive = () => o.isCurrent();
  const fail = (error: unknown, fallback: string) => {
    const e = failure(error);
    msg.textContent = e && e.code !== "request_failed" ? e.message : fallback;
  };
  let saveButton: HTMLButtonElement;
  function render() {
    list.replaceChildren();
    if (draft.size === 0) list.append(note("尚未共享任何工具。"));
    for (const [id, map] of draft) {
      const row = el("div", "check-row"), orig = original.find(e => e.serverId === id);
      row.append(el("strong", "", label(id)), el("span", "tag", orig ? SHARED_MCP_STATUS_LABELS[orig.status] : "待保存"));
      row.append(button("移除服务", () => { if (!busy && o.writable()) { draft.delete(id); render(); } }, "button small"));
      list.append(row);
      for (const t of [...map.keys()].sort()) {
        const line = el("div", "check-row"); line.append(el("span", "", map.get(t) === "write" ? t + "（写，需发起人确认）" : t), button("移除", () => { if (busy || !o.writable()) return; map.delete(t); if (!map.size) draft.delete(id); render(); }, "button small")); list.append(line);
      }
    }
    review.replaceChildren();
    if (needsAck()) {
      const added = [...draft].flatMap(([id, map]) => { const fresh = [...map].filter(([name, access]) => !had(id, name, access)).map(([name]) => name); return fresh.length ? [{ label: label(id), tools: fresh.sort() }] : []; });
      review.append(el("pre", "hint", serverPreview || sharedMcpPreview(added)));
      const box = check("shared-mcp-ack", "我已了解", ack, v => { ack = v; sync(); });
      review.append(box);
    }
    sync();
  }
  function sync() {
    const disabled = busy || !o.writable();
    saveButton.disabled = disabled || !changed() || (needsAck() && !ack);
    for (const c of section.querySelectorAll<HTMLInputElement>("input,select,button")) if (c !== saveButton) c.disabled = disabled;
  }
  async function loadServers() {
    if (busy) return; busy = true; sync();
    try {
      const value = await o.request("/mcp/servers"); if (!alive()) return;
      const list = (value as { servers?: unknown })?.servers;
      servers = (Array.isArray(list) ? list : []).flatMap((s: Record<string, unknown>) => s && typeof s.serverId === "string" && s.profile !== "knowloom" ? [{ serverId: s.serverId, label: typeof s.label === "string" && s.label ? s.label : s.serverId }] : []);
      for (const s of servers) labels.set(s.serverId, s.label);
      msg.textContent = servers.length ? "" : "本范围内还没有可共享的 MCP 服务。";
    } catch (error) { if (alive()) fail(error, "读取 MCP 服务失败。"); }
    finally { busy = false; if (alive()) { renderAdder(); render(); } }
  }
  async function loadTools() {
    if (!picked || busy) return; busy = true; sync();
    try {
      const value = await o.request("/mcp/servers/" + encodeURIComponent(picked) + "/tools"); if (!alive()) return;
      const raw = (value as { tools?: unknown })?.tools;
      // Only read-tier tools are ever offered; the server re-checks on save.
      tools = (Array.isArray(raw) ? raw : []).flatMap((t: Record<string, unknown>) => t && typeof t.name === "string" && t.tier === "read" ? [{ name: t.name, description: typeof t.description === "string" ? t.description : "" }] : []);
      msg.textContent = tools.length ? "" : "该服务当前没有可共享的只读工具。";
    } catch (error) {
      if (!alive()) return; tools = null;
      const s = failure(error)?.status ?? 0;
      msg.textContent = s === 404 ? "所选 MCP 服务不存在，请刷新后重选。" : s === 409 ? "该服务尚未授权或授权已失效，请先在 MCP 页面完成授权。" : s === 502 ? "无法连接到该服务读取工具，请稍后重试。" : "读取工具失败。";
    } finally { busy = false; if (alive()) renderAdder(); sync(); }
  }
  function renderAdder() {
    adder.replaceChildren();
    if (servers === null) { adder.append(button("添加服务", () => { void loadServers(); }, "button small")); return; }
    const choices: Array<[string, string]> = [["", "请选择 MCP 服务"], ...servers.map(s => [s.serverId, s.label] as [string, string])];
    const pick = select("shared-mcp-server", choices, picked);
    pick.addEventListener("change", () => { picked = pick.value; tools = null; renderAdder(); sync(); });
    adder.append(field("MCP 服务", pick), button("读取工具", () => { void loadTools(); }, "button small"));
    if (tools) for (const t of tools) {
      const row = check("shared-mcp-tool-" + t.name, t.name + (t.description ? " · " + t.description : ""), draft.get(picked)?.has(t.name) ?? false, on => {
        if (busy || !o.writable()) return;
        const set = draft.get(picked) ?? new Map<string, Access>();
        if (on) set.set(t.name, set.get(t.name) ?? "read"); else set.delete(t.name);
        if (set.size) draft.set(picked, set); else draft.delete(picked);
        render();
      });
      adder.append(row);
    }
    sync();
  }
  async function save() {
    if (busy || !o.writable() || !changed() || (needsAck() && !ack)) return;
    busy = true; sync(); msg.textContent = "";
    const body = { servers: [...draft].map(([serverId, map]) => ({ serverId, tools: [...map].map(([name, access]) => ({ name, access })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) })), expectedRevision: o.item.revision, ...(needsAck() ? { acknowledged: hasWrite() ? ["group_share", "group_share_write"] : ["group_share"] } : {}) };
    try {
      const value = await o.request("/installations/" + encodeURIComponent(o.item.installationId) + "/shared-mcp", { method: "PUT", body }); if (!alive()) return;
      const r = value as Record<string, unknown>;
      if (!r || r.installationId !== o.item.installationId || typeof r.revision !== "number" || !Array.isArray(r.sharedMcp)) throw new Error("bad receipt");
      await o.onSaved(value as Installation);
    } catch (error) {
      if (!alive()) return;
      const e = failure(error);
      if (e?.status === 409 && e.code === "confirmation_required" && typeof e.extra?.preview === "string") {
        serverPreview = e.extra.preview; ack = false; msg.textContent = "保存前需要确认群共享的影响。";
      } else if (e?.code === "revision_conflict" || e?.code === "conflict") {
        msg.textContent = "内容已变化，请关闭后重新读取最新版本再修改。";
      } else fail(error, "保存失败，请重新读取后重试。");
    } finally { busy = false; if (alive()) render(); }
  }
  saveButton = button("保存群共享工具", () => { void save(); }, "button primary");
  section.append(el("h3", "", "群共享只读工具"),
    note("把你自己 MCP 服务中的只读工具共享给本群所有成员（含未绑定的外部成员）。范围由该服务凭据的可读范围决定；这些对话不能联网；写操作仍走成员自己的私有任务与确认。"),
    list, adder, review, saveButton, msg);
  renderAdder(); render();
  return section;
}
