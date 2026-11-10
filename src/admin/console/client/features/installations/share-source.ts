import { button, check, el, field, input, note, select, status } from "../../ui/dom.ts";
import { parseShareSource, SHARED_MCP_STATUS_LABELS, SHARING_STATUS_LABELS, parseSharedMcp, type Conversation, type Installation, type ShareLevel, type ShareSourceModel } from "./model.ts";

interface Failure { status: number; code: string; message: string; extra?: Record<string, unknown> }
/** Structural view of a rejected request (the Console's ApiError, or any object carrying the same fields). */
const failure = (error: unknown): Failure | null => {
  const r = error as Partial<Failure> | null;
  return r && typeof r === "object" && typeof r.status === "number" && typeof r.code === "string" ? { status: r.status, code: r.code, message: String(r.message ?? ""), ...(r.extra ? { extra: r.extra } : {}) } : null;
};
interface ServerChoice { serverId: string; label: string }
interface ToolChoice { name: string; description: string; share: "read" | "write"; level: ShareLevel }
interface Candidate { accountId: string; displayName: string; plugins: Array<{ id: string; label: string }>; mcpServers: ServerChoice[]; knowledgeBases: Array<{kbId: string; name: string}> }
interface Draft { level: ShareLevel; requested: ShareLevel }
export interface ShareSourceSectionOptions {
  item: Installation; conversation?: Conversation | undefined;
  request: (path: string, init?: { method: string; body: unknown }) => Promise<unknown>;
  writable: () => boolean; isCurrent: () => boolean;
  /** Called after a confirmed save; the host reloads and closes. */
  onSaved: (item: Installation) => void | Promise<void>;
}

/** Group chats only: a direct conversation (or a non-DingTalk one) cannot share. Unknown kind still shows; the server decides. */
export function shareSourceApplies(item: Installation, conversation?: Conversation): boolean {
  return item.provider === "dingtalk" && item.state !== "unbound_retained" && conversation?.conversationKind !== "direct";
}
/** The section 9.1 wording shown whenever a tool is raised to write or high. */
export const SHARE_WRITE_WORDING = "群里任何成员都能以该帐号身份执行这些写操作，不会再逐次询问";
const LEVEL_TEXT: Record<ShareLevel, string> = { read: "只读", write: "写", high: "高危" };
/** The levels a tool judged at `level` may be shared at (a write tool is never a read share; a high-risk tool only as high). */
export const allowedShareLevels = (judged: ShareLevel): ShareLevel[] => judged === "read" ? ["read"] : judged === "write" ? ["write", "high"] : ["high"];
const rank = { read: 0, write: 1, high: 2 } as const;
const when = (at: number) => new Date(at).toLocaleString("zh-CN", { hour12: false });

/** 共享来源: one source account (or the host's own scope), its plugins, and per tool the level it may run at. */
export function createShareSourceSection(o: ShareSourceSectionOptions) {
  if (!shareSourceApplies(o.item, o.conversation)) return null;
  const saved: ShareSourceModel | null = parseShareSource(o.item.shareSource);
  const entryStatus = new Map(parseSharedMcp(o.item.sharedMcp).map(e => [e.serverId, e.status] as const));
  let sharedOnly = saved?.sharedOnly === true;
  let enabled = saved !== null, source: string | null = saved?.accountId ?? null;
  /** pluginId -> the level the plugin is asked to run at (the ceiling for every action of it: read-only actions, writes, high-risk). */
  const plugins = new Map<string, ShareLevel>(saved?.plugins.map(p => [p.pluginId, p.requestedLevel ?? p.confirmedLevel] as const) ?? []);
  /** serverId -> tool -> {level: judged, requested: chosen share level}. */
  const draft = new Map<string, Map<string, Draft>>();
  for (const m of saved?.mcp ?? []) draft.set(m.serverId, new Map(m.tools.map(t => [t.name, { level: t.level, requested: t.requestedLevel }] as const)));
  /**
   * K2: knowledge grants, one per owning account — saved ones carry their `shareId`, drafts (no `shareId`) are granted on save. A group
   * may read KBs of several accounts, so the grants never follow the plugin/MCP source account above.
   */
  interface KbGrant { accountId: string; kbIds: string[]; shareId?: string }
  const grants: KbGrant[] = (saved?.knowledge ?? []).map(k => ({ accountId: k.accountId, kbIds: [...k.kbIds], shareId: k.shareId }));
  /** The account whose offered KBs the picker lists. */
  let kbAccount: string | null = saved?.accountId ?? null;
  const labels = new Map<string, string>();
  const section = el("div", "form-section"), head = el("div"), sourceBox = el("div"), pluginBox = el("div"), knowledgeBox = el("div"), tableBox = el("div"), adder = el("div"), review = el("div"), msg = status(), statusLine = el("p", "hint");
  section.dataset.section = "share-source";
  let candidates: Candidate[] | null = null, servers: ServerChoice[] | null = null, tools: ToolChoice[] | null = null, toolsReadOnly = true, picked = "";
  let busy = false, preview = "", ack = false, candidateEpoch = 0;
  let persistedCanon: string | null = null;
  const alive = () => o.isCurrent();
  const label = (id: string) => labels.get(id) ?? id;
  const fail = (error: unknown, fallback: string) => { const e = failure(error); msg.textContent = e && e.code !== "request_failed" ? e.message : fallback; };
  const savedRequested = (id: string, name: string): ShareLevel | null => saved?.mcp.find(m => m.serverId === id)?.tools.find(t => t.name === name)?.requestedLevel ?? null;
  const savedPlugin = (id: string): ShareLevel | null => { const p = saved?.plugins.find(x => x.pluginId === id); return p === undefined ? null : p.requestedLevel ?? p.confirmedLevel; };
  const rows = () => [...draft].flatMap(([id, map]) => [...map].map(([name, d]) => ({ id, name, ...d })));
  /** Anything newer or stronger than what is saved needs the acknowledgement. */
  const draftKb = () => grants.filter(g => g.shareId === undefined);
  const newKb = () => draftKb().flatMap(g => g.kbIds.map(id => g.accountId + ":" + id));
  const expands = () => enabled && (saved === null || source !== saved.accountId || newKb().length > 0 || [...plugins].some(([id, lv]) => { const before = savedPlugin(id); return before === null || rank[lv] > rank[before]; })
    || rows().some(r => { const before = savedRequested(r.id, r.name); return before === null || rank[r.requested] > rank[before]; }));
  const raisesWrite = () => rows().some(r => { const before = savedRequested(r.id, r.name); return r.requested !== "read" && (before === null || rank[r.requested] > rank[before]); })
    || [...plugins].some(([id, lv]) => { const before = savedPlugin(id); return lv !== "read" && (before === null || rank[lv] > rank[before]); });
  const raisesHigh = () => rows().some(r => r.requested === "high" && savedRequested(r.id, r.name) !== "high") || [...plugins].some(([id, lv]) => lv === "high" && savedPlugin(id) !== "high");
  const canon = () => JSON.stringify([enabled, enabled && sharedOnly, enabled ? source : null, [...plugins].sort(), rows().map(r => [r.id, r.name, r.requested]).sort(),
    enabled ? grants.map(g => [g.accountId, [...g.kbIds].sort(), g.shareId ?? ""]).sort() : []]);
  const savedCanon = () => JSON.stringify([saved !== null, saved?.sharedOnly === true, saved?.accountId ?? null, (saved?.plugins.map(p => [p.pluginId, p.requestedLevel ?? p.confirmedLevel] as const) ?? []).sort(),
    (saved?.mcp.flatMap(m => m.tools.map(t => [m.serverId, t.name, t.requestedLevel])) ?? []).sort(),
    (saved?.knowledge ?? []).map(k => [k.accountId, [...k.kbIds].sort(), k.shareId]).sort()]);
  const unavailablePending = () => enabled && draftKb().some(g => g.kbIds.some(id => !offeredKbs(g.accountId).some(k => k.kbId === id)));
  const dirty = () => canon() !== (persistedCanon ?? savedCanon());
  let saveButton: HTMLButtonElement, stopButton: HTMLButtonElement;

  function renderStatus() {
    const st = o.item.sharingStatus ?? "none";
    statusLine.dataset.status = st;
    statusLine.textContent = "当前状态：" + (saved === null && st !== "withdrawn" ? SHARING_STATUS_LABELS.none : SHARING_STATUS_LABELS[st] ?? SHARING_STATUS_LABELS.none)
      + (saved !== null ? "（来源：" + (o.item.shareSourceDisplayName ?? (saved.accountId === null ? "仅主机范围" : saved.accountId)) + "）" : "");
  }
  function renderSource() {
    head.replaceChildren(check("share-source-enabled", "共享能力给本群", enabled, on => { if (busy || !o.writable()) return; enabled = on; preview = ""; ack = false; renderAll(); }));
    sourceBox.replaceChildren(); pluginBox.replaceChildren();
    sourceBox.hidden = pluginBox.hidden = !enabled;
    knowledgeBox.replaceChildren(); knowledgeBox.hidden = !enabled;
    if (!enabled) return;
    const list = candidates ?? [];
    const choices: Array<[string, string]> = [["", "仅主机范围"]];
    for (const c of list) choices.push([c.accountId, c.displayName]);
    const pick = select("share-source-account", choices, source ?? "");
    pick.addEventListener("change", () => {
      if (busy || !o.writable()) return;
      source = pick.value === "" ? null : pick.value; kbAccount = source; plugins.clear(); draft.clear(); tools = null; servers = null; picked = ""; preview = ""; ack = false; renderAll();
    });
    sourceBox.append(field("共享来源", pick, "「仅主机范围」使用平台配置的 MCP 服务；选择账号则使用该账号自己的 MCP 服务与凭据，写操作需该账号本人确认。账号会在其 Console 看到这项共享，并可随时撤回。"));
    const sharedOnlyPick = check("share-source-shared-only", "群消息仅使用共享 MCP 能力", sharedOnly, on => {
      if (busy || !o.writable()) return; sharedOnly = on; preview = ""; ack = false; renderAll();
    });
    sharedOnlyPick.querySelector("input")!.disabled = plugins.size > 0 && !sharedOnly;
    sourceBox.append(sharedOnlyPick, note("启用后，所有群成员（含共享人本人）的消息都在群里使用共享 MCP 工具处理，不创建个人任务、不切换个人帐号。超出范围时在原群说明。使用共享插件的群保留现有身份执行方式。"));
    if (source !== null && !sharedOnly) {
      for (const p of candidates?.find(c => c.accountId === source)?.plugins ?? []) labels.set(p.id, p.label);
      const available = candidates?.find(c => c.accountId === source)?.plugins ?? [];
      pluginBox.append(el("h4", "", "插件"));
      if (available.length) for (const p of available) {
        const row = check("share-source-plugin-" + p.id, p.label + (p.label !== p.id ? "（" + p.id + "）" : ""), plugins.has(p.id), on => {
          if (busy || !o.writable()) return; if (on) plugins.set(p.id, savedPlugin(p.id) ?? "read"); else plugins.delete(p.id); preview = ""; ack = false; renderAll();
        });
        if (plugins.has(p.id)) row.append(pluginLevel(p.id), pluginStatus(p.id));
        pluginBox.append(row);
      }
      else {
        const text = input("share-source-plugin-ids", [...plugins.keys()].join(","), "text");
        text.addEventListener("change", () => { const ids = text.value.split(/[,，\s]+/).filter(Boolean); const next = new Map(ids.map(id => [id, plugins.get(id) ?? savedPlugin(id) ?? "read"] as const)); plugins.clear(); for (const [id, lv] of next) plugins.set(id, lv); preview = ""; ack = false; renderAll(); });
        pluginBox.append(field("插件 ID（逗号分隔）", text, "此处无法读取来源账号的插件列表，请手动填写插件 ID。"));
        for (const id of plugins.keys()) { const row = el("div", "check-row"); row.append(el("span", "", id), pluginLevel(id), pluginStatus(id)); pluginBox.append(row); }
      }
    }
  }
  /**
   * K2: knowledge bases the group reads, grouped by owning account (several accounts, several KBs each). Saving grants them at once: the
   * server opens the share and its token, so nothing waits for the owner's confirmation. Read/search only, no MCP or credentials.
   */
  function renderKnowledge() {
    if (!enabled) return;
    knowledgeBox.append(el("h4", "", "知识库（只读检索）"));
    const accountName = (id: string) => candidates?.find(c => c.accountId === id)?.displayName ?? id;
    const dropKb = (grant: KbGrant, kbId: string) => {
      if (busy || !o.writable()) return;
      grant.kbIds = grant.kbIds.filter(id => id !== kbId);
      if (grant.kbIds.length === 0) grants.splice(grants.indexOf(grant), 1);
      preview = ""; ack = false; renderAll();
    };
    for (const grant of grants.filter(g => g.shareId !== undefined)) {
      for (const kbId of grant.kbIds) {
        const row = el("div", "check-row");
        row.dataset.knowledge = grant.shareId!;
        row.append(el("span", "", accountName(grant.accountId) + " · " + kbId), el("span", "tag", "已生效"),
          button("移除", () => dropKb(grant, kbId), "button small"));
        knowledgeBox.append(row);
      }
    }
    knowledgeBox.append(note("可添加多个来源帐号的知识库，每个帐号可选多份。保存后立即生效（只读检索），无需来源帐号确认；不含 MCP 或凭据。"));
    const list = candidates ?? [];
    const choices: Array<[string, string]> = list.map(c => [c.accountId, c.displayName] as [string, string]);
    const picked = kbAccount !== null && list.some(c => c.accountId === kbAccount) ? kbAccount : (list[0]?.accountId ?? null);
    if (choices.length > 0) {
      const pick = select("share-source-kb-account", [["", "选择来源帐号…"], ...choices], picked ?? "");
      pick.addEventListener("change", () => {
        if (busy || !o.writable()) return; kbAccount = pick.value === "" ? null : pick.value; preview = ""; ack = false; renderAll();
      });
      knowledgeBox.append(field("添加知识库", pick, "每次选择一位来源帐号，勾选其知识库后保存即生效；需要多个帐号时重复添加。"));
    }
    const available = picked === null ? [] : offeredKbs(picked);
    for (const grant of draftKb().filter(g => g.accountId === picked)) {
      const row = el("div", "check-row");
      row.dataset.knowledgePending = grant.kbIds.join(",");
      row.append(el("span", "", accountName(grant.accountId) + " · " + grant.kbIds.join("、")), el("span", "hint", "保存后立即生效"),
        button("取消", () => { if (busy || !o.writable()) return; grants.splice(grants.indexOf(grant), 1); preview = ""; ack = false; renderAll(); }, "button small"));
      knowledgeBox.append(row);
    }
    if (picked === null) knowledgeBox.append(note(candidates === null ? "正在读取愿意共享的知识库…" : "选择来源帐号后即可添加其知识库。"));
    else if (available.length === 0) knowledgeBox.append(note(candidates === null ? "正在读取愿意共享的知识库…" : "该帐号当前没有愿意共享的知识库，或暂时无法读取。"));
    for (const kb of available) {
      const grant = grants.find(g => g.accountId === picked && g.kbIds.includes(kb.kbId));
      const row = check("share-source-kb-" + picked + "-" + kb.kbId, kb.name + "（" + kb.kbId + "）", grant !== undefined, on => {
        if (!alive() || busy || !o.writable() || !row.isConnected) return;
        if (on) {
          const draftGrant = grants.find(g => g.accountId === picked && g.shareId === undefined);
          if (draftGrant === undefined) grants.push({ accountId: picked!, kbIds: [kb.kbId] });
          else if (!draftGrant.kbIds.includes(kb.kbId)) draftGrant.kbIds.push(kb.kbId);
        } else {
          const target = grants.find(g => g.accountId === picked && g.kbIds.includes(kb.kbId));
          if (target !== undefined) dropKb(target, kb.kbId);
          return;
        }
        preview = ""; ack = false; renderAll();
      });
      knowledgeBox.append(row);
    }
  }
  /** The KBs an account currently offers this platform (empty while its list is unknown). */
  function offeredKbs(accountId: string): Array<{ kbId: string; name: string }> {
    return candidates?.find(c => c.accountId === accountId)?.knowledgeBases ?? [];
  }
  /** The level a plugin is shared at: the ceiling for every action of it (read-only, writes, high-risk). Same confirmation flow as MCP tools. */
  function pluginLevel(id: string): HTMLSelectElement {
    const levelSelect = select(`share-level-plugin-${id}`, (["read", "write", "high"] as ShareLevel[]).map(l => [l, LEVEL_TEXT[l]] as [string, string]), plugins.get(id) ?? "read");
    levelSelect.addEventListener("change", () => { if (busy || !o.writable()) return; plugins.set(id, levelSelect.value as ShareLevel); preview = ""; ack = false; renderAll(); });
    return levelSelect;
  }
  function pluginStatus(id: string): HTMLElement {
    const cell = el("span", "hint"), want = plugins.get(id) ?? "read", before = saved?.plugins.find(p => p.pluginId === id);
    cell.dataset.plugin = id;
    if (!before || (before.requestedLevel ?? before.confirmedLevel) !== want) { cell.textContent = "待保存"; return cell; }
    if (want === "read") { cell.textContent = "只读"; return cell; }
    if (before.confirmedLevel === want) {
      const c = [...saved!.confirmations].reverse().find(x => x.item === `plugin:${id}`);
      cell.textContent = "已确认" + (c ? ` · ${c.by === "account" ? "来源帐号本人" : "管理员" + (c.byId ? " " + c.byId : "")} · ${when(c.at)}` : "");
      return cell;
    }
    cell.textContent = "待来源确认（当前仍为只读）"; cell.dataset.status = "pending"; return cell;
  }
  function statusCell(id: string, name: string, d: Draft): HTMLElement {
    const cell = el("span", "");
    const before = saved?.mcp.find(m => m.serverId === id)?.tools.find(t => t.name === name);
    if (!before || before.requestedLevel !== d.requested) { cell.textContent = "待保存"; return cell; }
    if (before.requestedLevel === "read") { cell.textContent = "只读"; return cell; }
    if (before.confirmedLevel === before.requestedLevel) {
      const c = [...saved!.confirmations].reverse().find(x => x.item === `mcp:${id}/${name}`);
      cell.textContent = "已确认" + (c ? ` · ${c.by === "account" ? "来源帐号本人" : "管理员" + (c.byId ? " " + c.byId : "")} · ${when(c.at)}` : "");
      return cell;
    }
    cell.textContent = "待来源确认（当前仍为只读）"; cell.dataset.status = "pending"; return cell;
  }
  function renderTable() {
    tableBox.replaceChildren(); tableBox.hidden = !enabled;
    if (!enabled) return;
    tableBox.append(el("h4", "", "MCP 服务与工具"));
    if (draft.size === 0) tableBox.append(note("尚未共享任何工具。"));
    for (const [id, map] of draft) {
      const bar = el("div", "check-row");
      bar.append(el("strong", "", label(id)), el("span", "tag", entryStatus.has(id) ? SHARED_MCP_STATUS_LABELS[entryStatus.get(id)!] : "待保存"));
      bar.append(button("移除服务", () => { if (!busy && o.writable()) { draft.delete(id); preview = ""; ack = false; renderAll(); } }, "button small"));
      tableBox.append(bar);
      const table = el("table", "table"), headRow = el("tr");
      for (const h of ["工具", "判定级别", "共享级别", "状态", ""]) headRow.append(el("th", "", h));
      const thead = el("thead"); thead.append(headRow); table.append(thead);
      const tbody = el("tbody");
      for (const name of [...map.keys()].sort()) {
        const d = map.get(name)!, tr = el("tr");
        tr.dataset.tool = `${id}/${name}`;
        const levelSelect = select(`share-level-${id}-${name}`, allowedShareLevels(d.level).map(l => [l, LEVEL_TEXT[l]] as [string, string]), d.requested);
        levelSelect.addEventListener("change", () => { if (busy || !o.writable()) return; d.requested = levelSelect.value as ShareLevel; preview = ""; ack = false; renderAll(); });
        const pick = el("td"); pick.append(levelSelect);
        const state = el("td"); state.append(statusCell(id, name, d));
        const remove = el("td"); remove.append(button("移除", () => { if (busy || !o.writable()) return; map.delete(name); if (!map.size) draft.delete(id); preview = ""; ack = false; renderAll(); }, "button small"));
        tr.append(el("td", "", name), el("td", "", LEVEL_TEXT[d.level]), pick, state, remove); tbody.append(tr);
      }
      table.append(tbody); tableBox.append(table);
    }
  }
  function renderReview() {
    review.replaceChildren();
    if (!enabled || !dirty() || !(expands() || preview !== "")) return;
    const lines = [
      source === null ? "本群成员 @机器人 时可以使用平台配置的所选 MCP 工具。" : `本群成员 @机器人 时可以使用「${candidates?.find(c => c.accountId === source)?.displayName ?? source}」的所选能力；结果公开在本群。`,
      ...(plugins.size > 0 ? ["成员本人没有连接所选插件时，其只读操作经「来源帐号」的连接执行；写操作默认只用成员本人的身份。"] : []),
      ...(draftKb().length > 0 ? [`新增知识库（只读检索，保存后立即生效，无需来源帐号确认）：${draftKb().map(g => `「${candidates?.find(c => c.accountId === g.accountId)?.displayName ?? g.accountId}」${g.kbIds.join("、")}`).join("；")}。`] : []),
      ...(raisesWrite() ? [SHARE_WRITE_WORDING + "。" + (source === null ? "" : "这些写操作在来源帐号本人确认之前仍为只读。")] : []),
    ];
    review.append(el("pre", "hint", preview || lines.join("\n")));
    review.append(check("share-source-ack", "我已了解", ack, v => { ack = v; sync(); }));
  }
  function renderAll() { renderStatus(); renderSource(); renderKnowledge(); renderTable(); renderAdder(); renderReview(); sync(); }
  function sync() {
    const disabled = busy || !o.writable();
    saveButton.disabled = disabled || unavailablePending() || !dirty() || (enabled && source === null && plugins.size > 0) || ((expands() || preview !== "") && enabled && !ack);
    stopButton.hidden = saved === null; stopButton.disabled = disabled;
    for (const c of section.querySelectorAll<HTMLInputElement>("input,select,button")) if (c !== saveButton && c !== stopButton) c.disabled = disabled || c.dataset.locked === "1";
  }
  async function loadCandidates() {
    const epoch = ++candidateEpoch;
    try {
      const value = await o.request("/installations/" + encodeURIComponent(o.item.installationId) + "/group-sharing/candidates"); if (!alive() || epoch !== candidateEpoch) return;
      const raw = (value as { candidates?: unknown })?.candidates;
      candidates = (Array.isArray(raw) ? raw : []).flatMap((c: Record<string, unknown>): Candidate[] => c && typeof c.accountId === "string" ? [{
        accountId: c.accountId, displayName: typeof c.displayName === "string" && c.displayName ? c.displayName : c.accountId,
        plugins: (Array.isArray(c.plugins) ? c.plugins : []).flatMap((p: Record<string, unknown>) => p && typeof p.id === "string" ? [{ id: p.id, label: typeof p.label === "string" && p.label ? p.label : p.id }] : []),
        knowledgeBases: (Array.isArray(c.knowledgeBases) ? c.knowledgeBases : []).flatMap((k: Record<string, unknown>) => k && typeof k.kbId === "string" && typeof k.name === "string" ? [{kbId: k.kbId, name: k.name}] : []),
        mcpServers: (Array.isArray(c.mcpServers) ? c.mcpServers : []).flatMap((s: Record<string, unknown>) => s && typeof s.serverId === "string" ? [{ serverId: s.serverId, label: typeof s.label === "string" && s.label ? s.label : s.serverId }] : []),
      }] : []);
    } catch { if (alive() && epoch === candidateEpoch) candidates = []; }
    if (alive() && epoch === candidateEpoch) renderAll();
  }
  async function loadServers() {
    if (busy) return; busy = true; sync();
    try {
      if (source !== null && candidates?.some(c => c.accountId === source)) servers = candidates.find(c => c.accountId === source)!.mcpServers;
      else {
        const value = await o.request("/mcp/servers"); if (!alive()) return;
        const raw = (value as { servers?: unknown })?.servers;
        servers = (Array.isArray(raw) ? raw : []).flatMap((s: Record<string, unknown>) => s && typeof s.serverId === "string" && s.profile !== "knowloom" ? [{ serverId: s.serverId, label: typeof s.label === "string" && s.label ? s.label : s.serverId }] : []);
      }
      for (const s of servers) labels.set(s.serverId, s.label);
      msg.textContent = servers.length ? "" : "本范围内还没有可共享的 MCP 服务。";
    } catch (error) { if (alive()) fail(error, "读取 MCP 服务失败。"); }
    finally { busy = false; if (alive()) renderAll(); }
  }
  async function loadTools() {
    if (!picked || busy) return; busy = true; sync();
    try {
      const value = await o.request("/mcp/servers/" + encodeURIComponent(picked) + "/tools" + (source !== null ? "?source=" + encodeURIComponent(source) : "")); if (!alive()) return;
      const raw = (value as { tools?: unknown })?.tools;
      toolsReadOnly = (value as { server?: { readOnly?: unknown } })?.server?.readOnly !== false;
      // Denied tools are never offered; the server re-checks every tool on save.
      tools = (Array.isArray(raw) ? raw : []).flatMap((t: Record<string, unknown>): ToolChoice[] => {
        if (!t || typeof t.name !== "string") return [];
        const share = t.share === "read" || t.share === "write" ? t.share : t.share === undefined && t.tier === "read" ? "read" : null;
        const judged: ShareLevel = t.level === "high" ? "high" : share === "write" ? "write" : "read";
        return share ? [{ name: t.name, description: typeof t.description === "string" ? t.description : "", share, level: judged }] : [];
      });
      msg.textContent = tools.length ? "" : "该服务当前没有可共享的工具。";
    } catch (error) {
      if (!alive()) return; tools = null;
      const s = failure(error)?.status ?? 0;
      msg.textContent = s === 404 ? "所选 MCP 服务不存在，请刷新后重选。" : s === 409 ? "该服务尚未授权或授权已失效，请先在 MCP 页面完成授权。" : s === 502 ? "无法连接到该服务读取工具，请稍后重试。" : "读取工具失败。";
    } finally { busy = false; if (alive()) renderAdder(); sync(); }
  }
  function renderAdder() {
    adder.replaceChildren(); adder.hidden = !enabled;
    if (!enabled) return;
    if (servers === null) { adder.append(button("添加服务", () => { void loadServers(); }, "button small")); return; }
    const choices: Array<[string, string]> = [["", "请选择 MCP 服务"], ...servers.map(s => [s.serverId, s.label] as [string, string])];
    const pick = select("share-source-server", choices, picked);
    pick.addEventListener("change", () => { picked = pick.value; tools = null; renderAdder(); sync(); });
    adder.append(field("MCP 服务", pick), button("读取工具", () => { void loadTools(); }, "button small"));
    if (tools) {
      if (toolsReadOnly && tools.some(t => t.share === "write")) adder.append(note("该服务为只读，需先在「MCP 服务」中开启写入"));
      for (const t of tools) {
        const locked = t.share === "write" && toolsReadOnly;
        const row = check("share-source-tool-" + t.name, t.name + (t.description ? " · " + t.description : ""), draft.get(picked)?.has(t.name) ?? false, on => {
          if (busy || !o.writable() || locked) return;
          const set = draft.get(picked) ?? new Map<string, Draft>();
          // A tool is added at its judged level; a write or high tool is confirmed by the right person, not by being added.
          if (on) set.set(t.name, { level: t.level, requested: t.level }); else set.delete(t.name);
          if (set.size) draft.set(picked, set); else draft.delete(picked);
          preview = ""; ack = false; renderAll();
        });
        row.append(el("span", "tag", LEVEL_TEXT[t.level]));
        if (locked) { row.append(el("span", "hint", "该服务为只读，需先在「MCP 服务」中开启写入")); const box = row.querySelector("input"); if (box) { box.disabled = true; box.dataset.locked = "1"; } }
        adder.append(row);
      }
    }
  }
  const body = () => enabled ? {
    accountId: source,
    ...(sharedOnly ? { sharedOnly: true } : {}),
    plugins: [...plugins].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([pluginId, requestedLevel]) => ({ pluginId, requestedLevel })),
    mcp: [...draft].map(([serverId, map]) => ({ serverId, tools: [...map].map(([name, d]) => ({ name, requestedLevel: d.requested })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) })),
    // A saved grant is echoed by shareId (leaving one out removes it); a draft names its owning account and is granted on save.
    // Omitted while the group has none and never had any, so older servers and saved bodies stay unchanged.
    ...(grants.length > 0 || (saved?.knowledge.length ?? 0) > 0
      ? { knowledge: grants.map(g => g.shareId === undefined ? { accountId: g.accountId, kbIds: [...g.kbIds] } : { accountId: g.accountId, shareId: g.shareId, kbIds: [...g.kbIds] }) } : {}),
  } : null;
  const receipt = (value: unknown) => {
    const r = value as Record<string, unknown>;
    if (!r || r.installationId !== o.item.installationId || typeof r.revision !== "number" || r.revision <= o.item.revision) throw new Error("bad receipt");
    return value as Installation;
  };
  async function save() {
    if (!alive() || busy || unavailablePending() || !o.writable() || !dirty() || ((expands() || preview !== "") && enabled && !ack)) return;
    busy = true; sync(); msg.textContent = "";
    const acknowledged = expands() ? ["account_share", "group_share", ...(raisesWrite() ? ["group_share_write"] : []), ...(raisesHigh() ? ["group_share_high"] : [])] : [];
    try {
      const value = await o.request("/installations/" + encodeURIComponent(o.item.installationId) + "/share-source", { method: "PUT", body: { shareSource: body(), expectedRevision: o.item.revision, ...(acknowledged.length ? { acknowledged } : {}) } }); if (!alive()) return;
      const item = receipt(value); persistedCanon = canon();
      await o.onSaved(item);
    } catch (error) {
      if (!alive()) return;
      const e = failure(error);
      if (e?.status === 409 && e.code === "confirmation_required" && typeof e.extra?.preview === "string") {
        preview = e.extra.preview; ack = false; msg.textContent = "保存前需要确认群共享的影响。";
      } else if (e?.code === "revision_conflict" || e?.code === "conflict") msg.textContent = "内容已变化，请关闭后重新读取最新版本再修改。";
      else if (e?.code === "group_share_knowledge_unavailable") msg.textContent = "所选知识库已不再由该帐号提供或暂时无法读取，请重新读取共享目录后选择。";
      else fail(error, "保存失败，请重新读取后重试。");
    } finally { busy = false; if (alive()) renderAll(); }
  }
  async function stop() {
    if (busy || !o.writable() || saved === null) return;
    busy = true; sync(); msg.textContent = "";
    try {
      const value = await o.request("/installations/" + encodeURIComponent(o.item.installationId) + "/share-source", { method: "PUT", body: { shareSource: null, expectedRevision: o.item.revision } }); if (!alive()) return;
      const item = receipt(value); persistedCanon = canon();
      await o.onSaved(item);
    } catch (error) { if (alive()) fail(error, "停止共享失败，请重新读取后重试。"); }
    finally { busy = false; if (alive()) renderAll(); }
  }
  saveButton = button("保存共享来源", () => { void save(); }, "button primary");
  stopButton = button("停止共享", () => { void stop(); }, "button");
  section.append(el("h3", "", "共享来源"),
    note("选择本群借用谁的能力：仅主机范围，或某个账号的插件与 MCP 工具。读工具直接可用；写 / 高危工具需要来源帐号本人确认一次，之后群里任何成员都能以该帐号身份执行。来源账号会在其 Console 看到并可随时撤回。"),
    statusLine, head, sourceBox, pluginBox, knowledgeBox, tableBox, adder, review, saveButton, stopButton, msg);
  renderAll();
  void loadCandidates();
  return { node: section, refresh: loadCandidates, isDirty: dirty, isBusy: () => busy };
}
