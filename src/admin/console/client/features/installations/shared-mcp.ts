import { button, check, el, field, input, note, select, status } from "../../ui/dom.ts";
import { parseSharedMcp, SHARED_MCP_STATUS_LABELS, SHARING_STATUS_LABELS, type GroupShareMode, type Conversation, type Installation, type SharedMcpEntry } from "./model.ts";

interface Failure { status: number; code: string; message: string; extra?: Record<string, unknown> }
/** Structural view of a rejected request (the Console's ApiError, or any object carrying the same fields). */
const failure = (error: unknown): Failure | null => {
  const r = error as Partial<Failure> | null;
  return r && typeof r === "object" && typeof r.status === "number" && typeof r.code === "string" ? { status: r.status, code: r.code, message: String(r.message ?? ""), ...(r.extra ? { extra: r.extra } : {}) } : null;
};
interface ServerChoice { serverId: string; label: string }
interface ToolChoice { name: string; description: string; share: Access }
interface Candidate { accountId: string; displayName: string; plugins: Array<{ id: string; label: string }>; mcpServers: ServerChoice[] }
interface WriteRecord { createdAt: number; senderId?: string; serverId: string; tool: string; outcome: string }
export interface SharedMcpSectionOptions {
  item: Installation; conversation?: Conversation | undefined;
  request: (path: string, init?: { method: string; body: unknown }) => Promise<unknown>;
  writable: () => boolean; isCurrent: () => boolean;
  /** Called after a confirmed save; the host reloads and closes. `mode` saves ask the host to reopen the editor so the tool list can be chosen next. */
  onSaved: (item: Installation, kind?: "mode" | "tools") => void | Promise<void>;
}

/** Group chats only: a direct conversation (or a non-DingTalk one) cannot share tools. Unknown kind still shows; the server decides. */
export function sharedMcpApplies(item: Installation, conversation?: Conversation): boolean {
  return item.provider === "dingtalk" && item.state !== "unbound_retained" && conversation?.conversationKind !== "direct";
}
export function sharedMcpPreview(entries: Array<{ label: string; tools: string[]; writeTools?: string[] }>): string {
  return entries.map(e => [
    e.tools.length ? `本群任何成员（含外部成员，无需绑定）@机器人时，可以用你在「${e.label}」的凭据调用以下只读工具，结果会公开在本群；这些对话将不能联网；范围由该服务凭据的可读范围决定。\n工具：${e.tools.join("、")}` : "",
    e.writeTools?.length ? `本群任何成员@机器人时，可以请求用「${e.label}」的凭据执行以下写工具；每次执行前需发起人在群里回复确认，并受每小时次数限制。\n写工具：${e.writeTools.join("、")}` : "",
  ].filter(Boolean).join("\n")).join("\n");
}
type Access = "read" | "write";
const accessTag = (access: Access) => el("span", "tag", access === "write" ? "写" : "读");
const OUTCOMES: Record<string, string> = { requested: "待确认", approved: "已确认", rejected: "被拒绝", expired: "已过期", ok: "成功", upstream_error: "上游失败", hourly_limit: "超每小时限额", budget_exceeded: "超额度" };
/** serverId -> tool name -> access. */
const clone = (entries: SharedMcpEntry[]) => new Map(entries.map(e => [e.serverId, new Map(e.tools.map(t => [t.name, t.access] as const))] as const));
const MODES: Array<[GroupShareMode, string]> = [["none", "不共享"], ["mcp", "选定 MCP 能力"], ["mcp_shared_only", "选定 MCP 能力（群内一律共享）"], ["account", "账号能力"]];
/** Both MCP modes share the same tool list; mcp_shared_only additionally never routes a group message to a private task. */
const isMcpMode = (m: GroupShareMode) => m === "mcp" || m === "mcp_shared_only";

export function createSharedMcpSection(o: SharedMcpSectionOptions): HTMLElement | null {
  if (!sharedMcpApplies(o.item, o.conversation)) return null;
  const original = parseSharedMcp(o.item.sharedMcp);
  const savedMode: GroupShareMode = o.item.groupShareMode ?? (original.length ? "mcp" : "none");
  const savedSource = o.item.shareSourceAccountId ?? null, savedPlugins = [...(o.item.sharedPluginIds ?? [])];
  let mode: GroupShareMode = savedMode, source: string | null = savedSource;
  const plugins = new Set(savedPlugins);
  const draft = clone(original);
  const labels = new Map<string, string>();
  const section = el("div", "form-section"), modeBox = el("div"), modeDetail = el("div"), modeReview = el("div"), mcpBox = el("div"), list = el("div"), adder = el("div"), review = el("div"), auditBox = el("div"), msg = status(), statusLine = el("p", "hint");
  section.dataset.section = "shared-mcp";
  let candidates: Candidate[] | null = null, servers: ServerChoice[] | null = null, tools: ToolChoice[] | null = null, toolsReadOnly = true, picked = "";
  let ack = false, ackWrite = false, serverPreview = "", serverChanges: string[] = [], busy = false;
  let modePreview = "", modeAck = false, audit: WriteRecord[] | null = null;
  const label = (id: string) => labels.get(id) ?? id;
  const hosted = () => candidates !== null && candidates.length === 1 && candidates[0]!.displayName === "本人";
  const had = (id: string, name: string, access: Access) => original.find(e => e.serverId === id)?.tools.some(t => t.name === name && t.access === access) === true;
  const expands = () => [...draft].some(([id, map]) => [...map].some(([name, access]) => !(had(id, name, access) || (access === "read" && had(id, name, "write")))));
  const writeExpands = () => [...draft].some(([id, map]) => [...map].some(([name, access]) => access === "write" && !had(id, name, "write")));
  const canon = (rows: Array<[string, Array<[string, Access]>]>) => JSON.stringify(rows.map(([id, tools]) => [id, [...tools].sort()]));
  const changed = () => canon([...draft].map(([id, map]) => [id, [...map]])) !== canon(original.map(e => [e.serverId, e.tools.map(t => [t.name, t.access] as [string, Access])]));
  const needsWriteAck = () => writeExpands() || serverChanges.includes("group_share_write");
  const needsAck = () => expands() || serverPreview !== "";
  const alive = () => o.isCurrent();
  const fail = (error: unknown, fallback: string) => {
    const e = failure(error);
    msg.textContent = e && e.code !== "request_failed" ? e.message : fallback;
  };
  const samePlugins = () => plugins.size === savedPlugins.length && savedPlugins.every(p => plugins.has(p));
  const modeDirty = () => mode !== savedMode || (mode !== "none" && source !== savedSource) || (mode === "account" && !samePlugins());
  const modeValid = () => mode !== "account" || (source !== null && plugins.size > 0);
  const toolsEditable = () => isMcpMode(savedMode) && mode === savedMode && source === savedSource;
  let saveModeButton: HTMLButtonElement, saveButton: HTMLButtonElement;

  function renderStatus() {
    const st = o.item.sharingStatus ?? "none";
    const text = savedMode === "none" && st !== "withdrawn" ? SHARING_STATUS_LABELS.none : SHARING_STATUS_LABELS[st] ?? SHARING_STATUS_LABELS.none;
    statusLine.dataset.status = st;
    statusLine.textContent = "当前状态：" + text + (savedMode !== "none" ? "（" + (savedMode === "mcp_shared_only" ? "选定 MCP 能力（群内一律共享）" : savedMode === "mcp" ? "选定 MCP 能力" : "账号能力") + " · 来源：" + (o.item.shareSourceDisplayName ?? (savedSource === null ? "平台" : savedSource)) + "）" : "");
  }
  function renderMode() {
    modeBox.replaceChildren();
    const group = el("div", "check-row"); group.setAttribute("role", "radiogroup"); group.setAttribute("aria-label", "群共享方式");
    for (const [value, text] of MODES) {
      const row = el("label", "check-row"), radio = input("group-share-mode-" + value, value, "radio");
      radio.name = "group-share-mode"; radio.checked = mode === value;
      radio.addEventListener("change", () => {
        if (!radio.checked || busy || !o.writable()) return;
        mode = value; modePreview = ""; modeAck = false;
        if (value === "none") source = null;
        else if (value === "account") { source = savedMode === "account" ? savedSource : (hosted() ? candidates![0]!.accountId : null); }
        else source = isMcpMode(savedMode) ? savedSource : (hosted() ? candidates![0]!.accountId : null);
        renderAll();
      });
      row.append(radio, el("span", "", text)); group.append(row);
    }
    modeBox.append(group);
    modeDetail.replaceChildren();
    if (mode !== "none") {
      const list = candidates ?? [];
      const choices: Array<[string, string]> = hosted() && isMcpMode(mode) ? [] : [["", isMcpMode(mode) ? "平台" : "请选择来源账号"]];
      for (const c of list) choices.push([c.accountId, c.displayName]);
      const pick = select("group-share-source", choices, source ?? (hosted() && isMcpMode(mode) ? list[0]!.accountId : ""));
      pick.addEventListener("change", () => { if (busy || !o.writable()) return; source = pick.value === "" ? null : pick.value; plugins.clear(); modePreview = ""; modeAck = false; renderAll(); });
      modeDetail.append(field("来源账号", pick, isMcpMode(mode) ? "「平台」使用平台配置的 MCP 服务；选择账号则使用该账号自己的 MCP 服务与凭据。账号会在其 Console 看到这项共享，并可随时撤回。" + (mode === "mcp_shared_only" ? "「群内一律共享」下，群内消息永远不会创建个人任务：个人类请求会在群里得到如实说明（群内无个人账号能力，请私聊）。" : "") : "本群成员 @机器人 时将以该账号的身份运行并可使用所选插件；账号可随时撤回。"));
    }
    if (mode === "account" && source !== null) {
      const available = candidates?.find(c => c.accountId === source)?.plugins ?? [];
      if (available.length) for (const p of available) modeDetail.append(check("group-share-plugin-" + p.id, p.label + (p.label !== p.id ? "（" + p.id + "）" : ""), plugins.has(p.id), on => { if (busy || !o.writable()) return; if (on) plugins.add(p.id); else plugins.delete(p.id); modePreview = ""; modeAck = false; renderAll(); }));
      else {
        const text = input("group-share-plugin-ids", [...plugins].join(","), "text");
        text.addEventListener("change", () => { plugins.clear(); for (const id of text.value.split(/[,，\s]+/).filter(Boolean)) plugins.add(id); modePreview = ""; modeAck = false; renderAll(); });
        modeDetail.append(field("插件 ID（逗号分隔）", text, "此处无法读取来源账号的插件列表，请手动填写插件 ID。"));
      }
    }
    modeReview.replaceChildren();
    if (modePreview) {
      modeReview.append(el("pre", "hint", modePreview), check("group-share-ack", "我已了解", modeAck, v => { modeAck = v; sync(); }));
    }
    if (mode !== "none" && mode !== savedMode || (mode !== "none" && source !== savedSource)) modeReview.append(note("保存共享方式后，MCP 模式再回到此处选择要共享的服务与工具。"));
  }
  function renderMcp() {
    mcpBox.hidden = !isMcpMode(mode);
    if (!isMcpMode(mode)) return;
    if (!toolsEditable()) { list.replaceChildren(); adder.replaceChildren(); review.replaceChildren(); auditBox.replaceChildren(); list.append(note("请先保存共享方式，再选择要共享的服务与工具。")); saveButton.hidden = true; return; }
    saveButton.hidden = false;
    list.replaceChildren();
    if (draft.size === 0) list.append(note("尚未共享任何工具。"));
    for (const [id, map] of draft) {
      const row = el("div", "check-row"), orig = original.find(e => e.serverId === id);
      row.append(el("strong", "", label(id)), el("span", "tag", orig ? SHARED_MCP_STATUS_LABELS[orig.status] : "待保存"));
      row.append(button("移除服务", () => { if (!busy && o.writable()) { draft.delete(id); render(); } }, "button small"));
      list.append(row);
      for (const t of [...map.keys()].sort()) {
        const line = el("div", "check-row"), access = map.get(t) ?? "read"; line.append(el("span", "", t), accessTag(access));
        if (access === "write") line.append(el("span", "hint", "需发起人在群里确认"));
        line.append(button("移除", () => { if (busy || !o.writable()) return; map.delete(t); if (!map.size) draft.delete(id); render(); }, "button small")); list.append(line);
      }
    }
    review.replaceChildren();
    if (needsAck()) {
      const added = [...draft].flatMap(([id, map]) => {
        const fresh = [...map].filter(([name, access]) => !had(id, name, access));
        const reads = fresh.filter(([, a]) => a === "read").map(([n]) => n).sort(), writes = fresh.filter(([, a]) => a === "write").map(([n]) => n).sort();
        return fresh.length ? [{ label: label(id), tools: reads, writeTools: writes }] : [];
      });
      review.append(el("pre", "hint", serverPreview || sharedMcpPreview(added)));
      review.append(check("shared-mcp-ack", "我已了解", ack, v => { ack = v; sync(); }));
    }
    if (needsWriteAck()) review.append(check("shared-mcp-ack-write", "我已了解写操作风险：群内任何成员都可发起，每次需发起人在群里确认", ackWrite, v => { ackWrite = v; sync(); }));
    auditBox.replaceChildren();
    if (audit !== null && original.some(e => e.tools.some(t => t.access === "write"))) {
      auditBox.append(el("h4", "", "最近写调用记录"));
      if (!audit.length) auditBox.append(note("暂无写调用记录。"));
      for (const w of audit.slice(0, 20)) auditBox.append(el("div", "hint", `${new Date(w.createdAt).toLocaleString("zh-CN", { hour12: false })} · ${w.senderId ?? "未知发起人"} · ${label(w.serverId)}/${w.tool} · ${OUTCOMES[w.outcome] ?? w.outcome}`));
    }
  }
  function renderAll() { renderStatus(); renderMode(); renderMcp(); renderAdder(); sync(); }
  function render() { renderMcp(); renderAdder(); sync(); }
  function sync() {
    const disabled = busy || !o.writable();
    saveModeButton.hidden = !modeDirty() && !modePreview;
    saveModeButton.disabled = disabled || !modeDirty() || !modeValid() || (modePreview !== "" && !modeAck);
    saveButton.disabled = disabled || !toolsEditable() || !changed() || (needsAck() && !ack) || (needsWriteAck() && !ackWrite);
    for (const c of section.querySelectorAll<HTMLInputElement>("input,select,button")) if (c !== saveButton && c !== saveModeButton) c.disabled = disabled || c.dataset.locked === "1";
  }
  async function loadCandidates() {
    try {
      const value = await o.request("/installations/" + encodeURIComponent(o.item.installationId) + "/group-sharing/candidates"); if (!alive()) return;
      const raw = (value as { candidates?: unknown })?.candidates;
      candidates = (Array.isArray(raw) ? raw : []).flatMap((c: Record<string, unknown>): Candidate[] => c && typeof c.accountId === "string" ? [{
        accountId: c.accountId, displayName: typeof c.displayName === "string" && c.displayName ? c.displayName : c.accountId,
        plugins: (Array.isArray(c.plugins) ? c.plugins : []).flatMap((p: Record<string, unknown>) => p && typeof p.id === "string" ? [{ id: p.id, label: typeof p.label === "string" && p.label ? p.label : p.id }] : []),
        mcpServers: (Array.isArray(c.mcpServers) ? c.mcpServers : []).flatMap((s: Record<string, unknown>) => s && typeof s.serverId === "string" ? [{ serverId: s.serverId, label: typeof s.label === "string" && s.label ? s.label : s.serverId }] : []),
      }] : []);
    } catch { if (alive()) candidates = []; }
    if (alive()) renderAll();
  }
  async function loadAudit() {
    if (!isMcpMode(savedMode) || !original.some(e => e.tools.some(t => t.access === "write"))) return;
    try {
      const value = await o.request("/installations/" + encodeURIComponent(o.item.installationId) + "/shared-mcp/audit"); if (!alive()) return;
      const raw = (value as { writes?: unknown })?.writes;
      audit = (Array.isArray(raw) ? raw : []).flatMap((w: Record<string, unknown>): WriteRecord[] => w && typeof w.createdAt === "number" ? [{ createdAt: w.createdAt, ...(typeof w.senderId === "string" ? { senderId: w.senderId } : {}), serverId: String(w.serverId ?? ""), tool: String(w.tool ?? ""), outcome: String(w.outcome ?? "") }] : []);
      render();
    } catch { /* The audit list is auxiliary. */ }
  }
  async function loadServers() {
    if (busy) return; busy = true; sync();
    try {
      if (savedSource !== null && candidates?.some(c => c.accountId === savedSource)) servers = candidates.find(c => c.accountId === savedSource)!.mcpServers;
      else {
        const value = await o.request("/mcp/servers"); if (!alive()) return;
        const raw = (value as { servers?: unknown })?.servers;
        servers = (Array.isArray(raw) ? raw : []).flatMap((s: Record<string, unknown>) => s && typeof s.serverId === "string" && s.profile !== "knowloom" ? [{ serverId: s.serverId, label: typeof s.label === "string" && s.label ? s.label : s.serverId }] : []);
      }
      for (const s of servers) labels.set(s.serverId, s.label);
      msg.textContent = servers.length ? "" : "本范围内还没有可共享的 MCP 服务。";
    } catch (error) { if (alive()) fail(error, "读取 MCP 服务失败。"); }
    finally { busy = false; if (alive()) render(); }
  }
  async function loadTools() {
    if (!picked || busy) return; busy = true; sync();
    try {
      const value = await o.request("/mcp/servers/" + encodeURIComponent(picked) + "/tools" + (savedSource !== null ? "?source=" + encodeURIComponent(savedSource) : "")); if (!alive()) return;
      const raw = (value as { tools?: unknown })?.tools;
      toolsReadOnly = (value as { server?: { readOnly?: unknown } })?.server?.readOnly !== false;
      // Denied tools are never offered; the server re-checks every tool on save.
      tools = (Array.isArray(raw) ? raw : []).flatMap((t: Record<string, unknown>): ToolChoice[] => {
        if (!t || typeof t.name !== "string") return [];
        const share = t.share === "read" || t.share === "write" ? t.share : t.share === undefined && t.tier === "read" ? "read" : null;
        return share ? [{ name: t.name, description: typeof t.description === "string" ? t.description : "", share }] : [];
      });
      msg.textContent = tools.length ? "" : "该服务当前没有可共享的工具。";
    } catch (error) {
      if (!alive()) return; tools = null;
      const s = failure(error)?.status ?? 0;
      msg.textContent = s === 404 ? "所选 MCP 服务不存在，请刷新后重选。" : s === 409 ? "该服务尚未授权或授权已失效，请先在 MCP 页面完成授权。" : s === 502 ? "无法连接到该服务读取工具，请稍后重试。" : "读取工具失败。";
    } finally { busy = false; if (alive()) renderAdder(); sync(); }
  }
  function renderAdder() {
    adder.replaceChildren();
    if (!toolsEditable()) return;
    if (servers === null) { adder.append(button("添加服务", () => { void loadServers(); }, "button small")); return; }
    const choices: Array<[string, string]> = [["", "请选择 MCP 服务"], ...servers.map(s => [s.serverId, s.label] as [string, string])];
    const pick = select("shared-mcp-server", choices, picked);
    pick.addEventListener("change", () => { picked = pick.value; tools = null; renderAdder(); sync(); });
    adder.append(field("MCP 服务", pick), button("读取工具", () => { void loadTools(); }, "button small"));
    if (tools) {
      if (toolsReadOnly && tools.some(t => t.share === "write")) adder.append(note("该服务为只读，需先在「MCP 服务」中开启写入"));
      for (const t of tools) {
        const locked = t.share === "write" && toolsReadOnly;
        const row = check("shared-mcp-tool-" + t.name, t.name + (t.description ? " · " + t.description : ""), draft.get(picked)?.has(t.name) ?? false, on => {
          if (busy || !o.writable() || locked) return;
          const set = draft.get(picked) ?? new Map<string, Access>();
          if (on) set.set(t.name, t.share); else set.delete(t.name);
          if (set.size) draft.set(picked, set); else draft.delete(picked);
          render();
        });
        row.append(accessTag(t.share));
        if (locked) { row.append(el("span", "hint", "该服务为只读，需先在「MCP 服务」中开启写入")); const box = row.querySelector("input"); if (box) { box.disabled = true; box.dataset.locked = "1"; } }
        adder.append(row);
      }
    }
  }
  async function saveMode() {
    if (busy || !o.writable() || !modeDirty() || !modeValid() || (modePreview !== "" && !modeAck)) return;
    busy = true; sync(); msg.textContent = "";
    const body = { mode, ...(mode === "none" ? {} : { sourceAccountId: source }), ...(mode === "account" ? { pluginIds: [...plugins].sort() } : {}), expectedRevision: o.item.revision, ...(modePreview !== "" ? { acknowledged: ["account_share"] } : {}) };
    try {
      const value = await o.request("/installations/" + encodeURIComponent(o.item.installationId) + "/group-sharing", { method: "PUT", body }); if (!alive()) return;
      const r = value as Record<string, unknown>;
      if (!r || r.installationId !== o.item.installationId || typeof r.revision !== "number" || r.groupShareMode !== mode) throw new Error("bad receipt");
      await o.onSaved(value as Installation, "mode");
    } catch (error) {
      if (!alive()) return;
      const e = failure(error);
      if (e?.status === 409 && e.code === "confirmation_required" && typeof e.extra?.preview === "string") {
        modePreview = e.extra.preview; modeAck = false; msg.textContent = "保存前需要确认群共享的影响。";
      } else if (e?.code === "revision_conflict" || e?.code === "conflict") msg.textContent = "内容已变化，请关闭后重新读取最新版本再修改。";
      else fail(error, "保存失败，请重新读取后重试。");
    } finally { busy = false; if (alive()) renderAll(); }
  }
  async function save() {
    if (busy || !o.writable() || !toolsEditable() || !changed() || (needsAck() && !ack) || (needsWriteAck() && !ackWrite)) return;
    busy = true; sync(); msg.textContent = "";
    const acknowledged = needsWriteAck() ? ["group_share", "group_share_write"] : needsAck() ? ["group_share"] : null;
    const body = { servers: [...draft].map(([serverId, map]) => ({ serverId, tools: [...map].map(([name, access]) => ({ name, access })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) })), expectedRevision: o.item.revision, ...(acknowledged ? { acknowledged } : {}) };
    try {
      const value = await o.request("/installations/" + encodeURIComponent(o.item.installationId) + "/shared-mcp", { method: "PUT", body }); if (!alive()) return;
      const r = value as Record<string, unknown>;
      if (!r || r.installationId !== o.item.installationId || typeof r.revision !== "number" || !Array.isArray(r.sharedMcp)) throw new Error("bad receipt");
      await o.onSaved(value as Installation, "tools");
    } catch (error) {
      if (!alive()) return;
      const e = failure(error);
      if (e?.status === 409 && e.code === "confirmation_required" && typeof e.extra?.preview === "string") {
        serverPreview = e.extra.preview; serverChanges = Array.isArray(e.extra.changes) ? e.extra.changes.filter((c): c is string => typeof c === "string") : [];
        ack = false; ackWrite = false; msg.textContent = "保存前需要确认群共享的影响。";
      } else if (e?.code === "revision_conflict" || e?.code === "conflict") {
        msg.textContent = "内容已变化，请关闭后重新读取最新版本再修改。";
      } else fail(error, "保存失败，请重新读取后重试。");
    } finally { busy = false; if (alive()) render(); }
  }
  saveModeButton = button("保存共享方式", () => { void saveMode(); }, "button primary");
  saveButton = button("保存群共享工具", () => { void save(); }, "button primary");
  mcpBox.append(note("把选定服务中的工具共享给本群所有成员（含未绑定的外部成员）。范围由该服务凭据的可读范围决定；这些对话不能联网。读工具直接执行；写工具每次需发起人在群里确认。"), list, adder, review, saveButton, auditBox);
  section.append(el("h3", "", "群共享"),
    note("选择本群共享什么：不共享、选定的 MCP 能力（可选「群内一律共享」：群内消息永不创建个人任务，个人类请求得到如实说明），或某个账号的插件能力。共享的来源账号会在其 Console 看到并可随时撤回。"),
    statusLine, modeBox, modeDetail, modeReview, saveModeButton, mcpBox, msg);
  renderAll();
  void loadCandidates(); void loadAudit();
  return section;
}
