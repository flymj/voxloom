import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";
import { knowledgeSource, requireKnowledgeRevision, type KnowledgeSource } from "../knowledge/provision-editor.ts";

type User = { userId: string; username: string; displayName: string; enabled: boolean };
type Group = { groupId: string; name: string; description: string; memberCount: number };

export function createGroupsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), list = el("div"), editor = el("div"), message = status();
  node.dataset.design = "v2";
  let disposed = false, loading = false, acting = false, switching = false, locked = false, loaded = false;
  let loadEpoch = 0, actionEpoch = 0, editorEpoch = 0;
  let groups: Group[] = [], form: ReturnType<typeof createFeatureForm> | undefined;
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  function dispose() { disposed = true; loadEpoch++; actionEpoch++; clearForm(); groups = []; node.replaceChildren(); }
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || operator !== ctx.session.operator || identity !== ctx.session.user?.userId) { dispose(); return false; }
    return operator;
  }
  const busy = () => loading || acting || switching || !!form?.isBusy();
  function clearForm() { editorEpoch++; form?.dispose(); form = undefined; editor.replaceChildren(); }
  function assertCurrent(epoch?: number) { ctx.guard(); if (!current() || (epoch !== undefined && epoch !== editorEpoch)) throw new DOMException("页面已失效", "AbortError"); }
  async function transition(next: () => void | Promise<void>) {
    if (!current() || busy()) return;
    const ticket = ++actionEpoch; switching = true;
    try { if (form && !await form.beforeLeave()) return; if (!current() || ticket !== actionEpoch) return; clearForm(); await next(); }
    finally { switching = false; }
  }
  async function load() {
    if (!current()) return;
    const ticket = ++loadEpoch; loading = true;
    try {
      const value = await ctx.request("/groups");
      if (!current() || ticket !== loadEpoch) return;
      if (!Array.isArray(value)) throw new Error("Invalid response");
      groups = value.map((g: Group) => ({ groupId: g.groupId, name: g.name, description: g.description ?? "", memberCount: g.memberCount ?? 0 }));
      loaded = true; locked = false; message.textContent = ""; render();
    } catch { if (current() && ticket === loadEpoch) { locked = true; message.textContent = "用户组读取失败，请重新读取。"; } throw new Error("读取失败"); }
    finally { if (ticket === loadEpoch) loading = false; }
  }
  async function write(method: "POST" | "PATCH" | "PUT" | "DELETE", path: string, body?: object) {
    assertCurrent(); if (locked) throw new ApiError(0, "reload_required", "上次操作结果未确认，请先重新读取；不会自动重发。");
    try { return await ctx.request(path, body === undefined ? { method } : { method, body }); }
    catch (error) {
      // A definite server refusal (409/400/404) is shown as is; anything else is unconfirmed.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) throw error;
      if (current()) { locked = true; message.textContent = "操作结果未确认，请重新读取后核对；不会自动重发。"; } throw new Error("操作未确认");
    }
  }
  async function confirm(text: string) { return await ctx.dialogs.ask("确认用户组操作", text, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel") === "yes"; }
  function open(definition: FeatureFormDefinition) {
    const epoch = editorEpoch; let completed = false;
    form = createFeatureForm({ ...ctx, isCurrent: () => current() && (completed || epoch === editorEpoch), guard: () => assertCurrent(epoch) }, {
      ...definition,
      async onSaved() { await load(); if (!current() || epoch !== editorEpoch) return; completed = true; clearForm(); },
    }); editor.append(form.node);
  }
  function groupForm(g?: Group) {
    const epoch = editorEpoch;
    open({ id: "group", title: g ? "编辑用户组 · " + g.name : "新建用户组", fields: [
      { key: "name", label: "名称", required: true, hint: "名称在平台内唯一。" },
      { key: "description", label: "说明", kind: "textarea" },
    ], initial: { name: g?.name ?? "", description: g?.description ?? "" }, validate(v) {
      const name = String(v.name).trim();
      return name.length < 1 || name.length > 80 || String(v.description).length > 500 ? "名称须为 1–80 个字符，说明不超过 500 个字符。" : null;
    }, async submit(v) {
      assertCurrent(epoch);
      const body = { name: String(v.name).trim(), description: String(v.description).trim() };
      if (g) await write("PATCH", "/groups/" + encodeURIComponent(g.groupId), body); else await write("POST", "/groups", body);
    } });
  }
  async function membersForm(g: Group) {
    const epoch = editorEpoch;
    let users: unknown, detail: unknown;
    try { [users, detail] = await Promise.all([ctx.request("/users"), ctx.request("/groups/" + encodeURIComponent(g.groupId))]); }
    catch { if (current() && epoch === editorEpoch) message.textContent = "成员读取失败，请重新读取。"; return; }
    if (!current() || epoch !== editorEpoch) return;
    const members = new Set((detail as { memberIds?: string[] } | null)?.memberIds ?? []);
    const all = (Array.isArray(users) ? users : []) as User[];
    open({ id: "group-members", title: "成员 · " + g.name, sections: { members: { title: "成员", hint: "只授予服务使用权，不赋予 Agent 管理权限。", filterable: true } },
      fields: all.map(u => ({ key: "u:" + u.userId, label: (u.displayName || u.username), kind: "checkbox" as const, section: "members", meta: u.username, ...(u.enabled ? {} : { tag: "已停用" }) })),
      initial: Object.fromEntries(all.map(u => ["u:" + u.userId, members.has(u.userId)])),
      async submit(v) {
        assertCurrent(epoch);
        const userIds = all.filter(u => v["u:" + u.userId] === true).map(u => u.userId);
        await write("PUT", "/groups/" + encodeURIComponent(g.groupId) + "/members", { userIds });
      } });
    if (!all.length) editor.append(note("尚无帐号。"));
  }
  type AgentRef = { ownerAccountId: string; agentId: string };
  type CatalogAgent = AgentRef & { name?: string; ownerDisplayName?: string; enabled?: boolean; missing?: true };
  /** The group's Agent grants: current grants first (flagged when disabled or gone), then the catalog to add from. */
  async function agentsForm(g: Group) {
    const epoch = editorEpoch;
    let detail: unknown, catalog: unknown;
    try { [detail, catalog] = await Promise.all([ctx.request("/groups/" + encodeURIComponent(g.groupId)), ctx.request("/agent-catalog")]); }
    catch { if (current() && epoch === editorEpoch) message.textContent = "Agent 授权读取失败，请重新读取。"; return; }
    if (!current() || epoch !== editorEpoch) return;
    const granted = ((detail as { agents?: CatalogAgent[] } | null)?.agents ?? []).filter(item => item && typeof item.agentId === "string");
    const offered = ((catalog as { agents?: CatalogAgent[] } | null)?.agents ?? []).filter(item => item && typeof item.agentId === "string");
    const keyOf = (ref: AgentRef) => "a:" + ref.ownerAccountId + ":" + ref.agentId;
    const rows = new Map<string, CatalogAgent>();
    for (const item of granted) rows.set(keyOf(item), item);
    for (const item of offered) if (!rows.has(keyOf(item))) rows.set(keyOf(item), item);
    const grantedKeys = new Set(granted.map(keyOf));
    const ordered = [...rows.entries()].sort(([a], [b]) => Number(grantedKeys.has(b)) - Number(grantedKeys.has(a)));
    const fields = ordered.map(([key, item]) => ({ key, label: item.missing ? item.agentId : item.name ?? item.agentId, kind: "checkbox" as const, section: "agents",
      meta: item.missing ? "所有者 " + item.ownerAccountId : "所有者 " + (item.ownerDisplayName ?? item.ownerAccountId),
      ...(item.missing ? { tag: "已不存在" } : item.enabled === false ? { tag: "已停用" } : {}) }));
    open({ id: "group-agents", title: "Agent 授权 · " + g.name, sections: { agents: { title: "Agent", hint: "成员可使用被授权的 Agent，始终使用所有者的当前版本；PZone 设置与此无关。可按名称或所有者筛选。", filterable: true } },
      fields, initial: Object.fromEntries(ordered.map(([key]) => [key, grantedKeys.has(key)])),
      async submit(v) {
        assertCurrent(epoch);
        const agents = ordered.filter(([key]) => v[key] === true).map(([, item]) => ({ ownerAccountId: item.ownerAccountId, agentId: item.agentId }));
        await write("PUT", "/groups/" + encodeURIComponent(g.groupId) + "/agents", { agents });
      } });
    if (!fields.length) editor.append(note("目录中还没有 Agent。"));
  }
  type KnowledgeEntry = { knowledgeId: string; label: string; source?: KnowledgeSource; sourceAccountId?: string; kbIds: string[]; groupIds: string[] };
  /** Knowledge provisions that include this group, edited from the group side through the existing provisions endpoint. */
  async function knowledgeForm(g: Group) {
    const epoch = editorEpoch;
    let value: unknown;
    try { value = await ctx.request("/provisions"); }
    catch { if (current() && epoch === editorEpoch) message.textContent = "知识库供给读取失败，请重新读取。"; return; }
    if (!current() || epoch !== editorEpoch) return;
    try { requireKnowledgeRevision((value as { revision?: unknown } | null)?.revision); }
    catch (error) {
      if (current() && epoch === editorEpoch) {
        locked = true;
        message.textContent = error instanceof ApiError ? error.message : "知识库供给缺少有效修订，请重新读取。";
      }
      return;
    }
    let entries = ((value as { knowledge?: KnowledgeEntry[] } | null)?.knowledge ?? []).filter(item => item && typeof item.knowledgeId === "string");
    const attempted = new Set<string>(), confirmed = new Map<string, boolean>();
    let requested = new Map<string, boolean>();
    const progressCount = () => [...attempted].filter(id => confirmed.get(id) !== undefined && confirmed.get(id) === requested.get(id)).length;
    const progress = () => {
      const count = progressCount();
      return count > 0 ? `已确认完成 ${count} 项，知识库授权可能部分完成；` : "尚无已确认的批量写入；";
    };
    const recovery = el("div");
    const showRecovery = (text: string) => {
      const read = button("读取最新状态", () => { void readLatest(read); }, "button small");
      recovery.replaceChildren(note(text), read);
    };
    const readLatest = async (read: HTMLButtonElement) => {
      if (read.disabled) return;
      read.disabled = true; acting = true;
      try {
        const latest = await ctx.request("/provisions");
        assertCurrent(epoch);
        const latestRevision = requireKnowledgeRevision((latest as { revision?: unknown } | null)?.revision);
        const latestEntries = ((latest as { knowledge?: KnowledgeEntry[] } | null)?.knowledge ?? []).filter(item => item && typeof item.knowledgeId === "string");
        entries = entries.map(item => latestEntries.find(entry => entry.knowledgeId === item.knowledgeId) ?? { ...item, groupIds: [] });
        for (const id of attempted) {
          const item = latestEntries.find(entry => entry.knowledgeId === id);
          if (item) confirmed.set(id, item.groupIds.includes(g.groupId)); else confirmed.delete(id);
        }
        locked = false;
        const count = progressCount(), prefix = count > 0 ? `已确认完成 ${count} 项；` : "";
        const text = `${prefix}已读取最新状态（修订 ${latestRevision}）；草稿已保留，请审阅后决定是否继续保存。`;
        recovery.replaceChildren(note(text)); message.textContent = text;
      } catch {
        try { assertCurrent(epoch); } catch { return; }
        locked = true;
        const text = progress() + "最新状态读取失败；草稿已保留并锁定写入，请重试读取。";
        message.textContent = text; showRecovery(text);
      } finally { acting = false; }
    };
    open({ id: "group-knowledge", title: "知识库授权 · " + g.name, extra: recovery, sections: { kb: { title: "知识库供给", hint: "勾选后，该组成员可使用此供给下发的知识库。供给本身在“供给”中维护。", filterable: true } },
      fields: entries.map(item => ({ key: "k:" + item.knowledgeId, label: item.label || item.knowledgeId, kind: "checkbox" as const, section: "kb", meta: item.knowledgeId + " · " + item.kbIds.length + " 个知识库" })),
      initial: Object.fromEntries(entries.map(item => ["k:" + item.knowledgeId, item.groupIds.includes(g.groupId)])),
      async submit(v) {
        assertCurrent(epoch);
        if (locked) throw new ApiError(0, "reload_required", "知识库授权可能已部分完成；草稿已保留，请重新读取并核对后再继续，不会自动重试。");
        requested = new Map(entries.map(item => [item.knowledgeId, v["k:" + item.knowledgeId] === true]));
        const changed = entries.filter(item => (v["k:" + item.knowledgeId] === true) !== item.groupIds.includes(g.groupId));
        if (!changed.length) return;
        if (!await confirm(`保存 ${changed.length} 个知识库供给的下发范围？移出的成员会失去访问，加入的成员会收到受限令牌。`)) throw new ApiError(0, "cancelled", "已取消。");
        assertCurrent(epoch);
        try {
          for (const selected of changed) {
            attempted.add(selected.knowledgeId);
            const latestValue = await ctx.request("/provisions");
            assertCurrent(epoch);
            const latestRevision = requireKnowledgeRevision((latestValue as { revision?: unknown } | null)?.revision);
            const latestEntries = ((latestValue as { knowledge?: KnowledgeEntry[] } | null)?.knowledge ?? []).filter(item => item && typeof item.knowledgeId === "string");
            const item = latestEntries.find(entry => entry.knowledgeId === selected.knowledgeId);
            if (!item) { confirmed.delete(selected.knowledgeId); throw new ApiError(409, "revision_conflict", "知识库供给已变化或不存在，请重新读取并核对。"); }
            const wanted = v["k:" + item.knowledgeId] === true;
            confirmed.set(item.knowledgeId, item.groupIds.includes(g.groupId));
            if (item.groupIds.includes(g.groupId) === wanted) continue;
            const groupIds = wanted ? [...new Set([...item.groupIds, g.groupId])] : item.groupIds.filter(id => id !== g.groupId);
            await write("PUT", "/provisions/knowledge/" + encodeURIComponent(item.knowledgeId), { expectedRevision: latestRevision, label: item.label, source: knowledgeSource(item), kbIds: item.kbIds, groupIds });
            confirmed.set(item.knowledgeId, wanted);
          }
        } catch (error) {
          if (current()) {
            locked = true;
            const detail = error instanceof ApiError && (error.code === "reload_required" || error.code === "invalid_revision") ? error.message + "；" : "";
            message.textContent = progress() + detail + "后续写入已锁定，草稿已保留，请重新读取并核对后再继续，不会自动重发。";
            showRecovery(message.textContent);
          }
          throw error;
        }
      } });
    if (!entries.length) editor.append(note("尚无知识库供给。"));
  }
  async function remove(g: Group) {
    await transition(async () => {
      if (locked) { message.textContent = "请先重新读取，核对上次操作结果。"; return; }
      const ticket = actionEpoch; acting = true;
      try {
        if (!await confirm(`删除用户组 ${g.name}？组内 ${g.memberCount} 个成员将失去通过该组获得的服务授权，成员帐号本身不受影响。`) || !current() || ticket !== actionEpoch) return;
        await write("DELETE", "/groups/" + encodeURIComponent(g.groupId)); if (current() && ticket === actionEpoch) await load();
      } catch (error) { if (current()) message.textContent = error instanceof ApiError ? error.message : "操作未完成，请重新读取并核对状态。"; }
      finally { acting = false; }
    });
  }
  function render() {
    list.replaceChildren();
    const panel = el("section", "panel"), title = el("div", "panel-title");
    title.append(el("h2", "", "用户组"), el("span", "", "用用户组开放服务，不把使用者变成 Agent 管理员。")); panel.append(title);
    const table = el("table", "agents-table fluid"), head = el("tr"); for (const label of ["用户组", "说明", "成员", "操作"]) head.append(el("th", "", label)); table.append(head);
    for (const g of groups) {
      const row = el("tr"), actions = el("td");
      actions.append(button("编辑用户组 " + g.name, () => { void transition(() => groupForm(g)); }), button("管理成员 " + g.name, () => { void transition(() => membersForm(g)); }), button("Agent 授权 " + g.name, () => { void transition(() => agentsForm(g)); }), button("知识库授权 " + g.name, () => { void transition(() => knowledgeForm(g)); }), button("删除用户组 " + g.name, () => { void remove(g); }));
      row.append(el("td", "", g.name), el("td", "", g.description), el("td", "", g.memberCount + " 人"), actions); table.append(row);
    }
    panel.append(tableScroll(table)); if (!groups.length) panel.append(note("尚无用户组。"));
    list.append(panel);
  }
  async function refresh() { if (!current()) return; await transition(async () => { try { await load(); } catch { /* The local message owns read failures. */ } }); }
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "用户组"));
  titleWrap.append(titleLine, note("群绑定决定消息交给谁；用户组授权决定这个人能不能用。两者独立"));
  header.append(titleWrap);
  if (ctx.session.operator) {
    const headActions = el("div", "buttons");
    headActions.append(button("重新读取", () => { void refresh(); }), button("新建用户组", () => { if (loaded) void transition(() => groupForm()); }, "button primary"));
    header.append(headActions);
    node.append(header, message, list, editor);
  } else node.append(header, note("仅平台操作者可管理用户组。"));
  return { node, isDirty: () => !!form?.isDirty(), isBusy: busy, refresh,
    async beforeLeave() { if (!ctx.isCurrent() || disposed) return true; if (busy()) return false; if (form && !await form.beforeLeave()) return false; actionEpoch++; clearForm(); return true; },
    dispose,
  };
}
