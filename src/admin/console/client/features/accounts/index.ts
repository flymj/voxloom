import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, field, input, note, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";

type User = { userId: string; username: string; displayName?: string; enabled: boolean; channelTaskPermission?: { mode: "allowlist" | "bound_users"; enabled: boolean } };
type Invitation = { invitationId: string; maxUses: number; uses: number; expiresAt: number; revoked: boolean };

export function createAccountsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), list = el("div"), editor = el("div"), result = el("div"), message = status();
  node.dataset.design = "v2";
  let disposed = false, loading = false, acting = false, switching = false, locked = false, loaded = false;
  let loadEpoch = 0, actionEpoch = 0, editorEpoch = 0;
  let users: User[] = [], invitations: Invitation[] = [];
  let form: ReturnType<typeof createFeatureForm> | undefined, codeInput: HTMLInputElement | undefined;
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  function dispose() { disposed = true; loadEpoch++; actionEpoch++; clearForm(); clearCode(); users = []; invitations = []; node.replaceChildren(); }
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || operator !== ctx.session.operator || identity !== ctx.session.user?.userId) { dispose(); return false; }
    return operator;
  }
  const busy = () => loading || acting || switching || !!form?.isBusy();
  function clearCode() { if (codeInput) codeInput.value = ""; codeInput = undefined; result.replaceChildren(); }
  function clearForm() { editorEpoch++; form?.dispose(); form = undefined; editor.replaceChildren(); }
  function assertCurrent(epoch?: number) { ctx.guard(); if (!current() || (epoch !== undefined && epoch !== editorEpoch)) throw new DOMException("页面已失效", "AbortError"); }
  async function transition(next: () => void | Promise<void>) {
    if (!current() || busy()) return;
    const ticket = ++actionEpoch; switching = true;
    try { if (form && !await form.beforeLeave()) return; if (!current() || ticket !== actionEpoch) return; clearForm(); clearCode(); await next(); }
    finally { switching = false; }
  }
  async function load() {
    if (!current()) return;
    const ticket = ++loadEpoch; loading = true;
    try {
      const [u, i] = await Promise.all([ctx.request("/users"), ctx.request("/invitations")]);
      if (!current() || ticket !== loadEpoch) return;
      if (!Array.isArray(u) || !Array.isArray(i)) throw new Error("Invalid response");
      users = u.map((v: User) => ({ userId: v.userId, username: v.username, displayName: v.displayName ?? "", enabled: v.enabled, ...(v.channelTaskPermission === undefined ? {} : { channelTaskPermission: v.channelTaskPermission }) }));
      invitations = i.map((v: Invitation) => ({ invitationId: v.invitationId, maxUses: v.maxUses, uses: v.uses, expiresAt: v.expiresAt, revoked: v.revoked }));
      loaded = true; locked = false; message.textContent = ""; render();
    } catch { if (current() && ticket === loadEpoch) { locked = true; message.textContent = "帐号与邀请读取失败，请重新读取。"; } throw new Error("读取失败"); }
    finally { if (ticket === loadEpoch) loading = false; }
  }
  async function write(path: string, body: object) {
    assertCurrent(); if (locked) throw new ApiError(0, "reload_required", "上次操作结果未确认，请先重新读取；不会自动重发。");
    try { return await ctx.request(path, { method: "POST", body }); }
    catch { if (current()) { locked = true; message.textContent = "操作结果未确认，请重新读取后核对；不会自动重发。"; } throw new Error("操作未确认"); }
  }
  async function confirm(text: string) { return await ctx.dialogs.ask("确认帐号操作", text, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel") === "yes"; }
  function open(definition: FeatureFormDefinition) {
    const epoch = editorEpoch; let completed = false;
    // A successfully disposed form must still resolve save-and-leave as true.
    form = createFeatureForm({ ...ctx, isCurrent: () => current() && (completed || epoch === editorEpoch), guard: () => assertCurrent(epoch) }, {
      ...definition,
      async onSaved() { await load(); if (!current() || epoch !== editorEpoch) return; completed = true; clearForm(); },
    }); editor.append(form.node);
  }
  function showCode(code: string) {
    clearCode(); const value = input("invitation-code", code); value.readOnly = true; value.setAttribute("autocomplete", "off"); codeInput = value;
    result.append(el("h2", "", "邀请码仅显示一次"), note("请现在复制，通过可信渠道交给受邀用户。关闭或离页后无法再次查看。"), field("邀请码", value), button("复制邀请码", () => { void copy(); }), button("关闭邀请码", clearCode));
    async function copy() {
      if (!current() || codeInput !== value || !value.value) return;
      try { await navigator.clipboard.writeText(value.value); if (current() && codeInput === value) ctx.notify("邀请码已复制。"); }
      catch { if (current() && codeInput === value) { value.focus(); value.select(); ctx.notify("请手动复制选中的邀请码。"); } }
    }
  }
  function invitationForm() {
    const expiry = new Date(Date.now() + 7 * 86400000);
    const local = new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    open({ id: "invitation", title: "创建邀请码", fields: [
      { key: "maxUses", label: "可使用次数", kind: "number", required: true, min: "1", max: "1000" },
      { key: "expiresAt", label: "到期时间（本地时间）", kind: "datetime-local", required: true, hint: "邀请码仅显示一次，不保存可读取的明文。" },
    ], initial: { maxUses: "1", expiresAt: local }, validate(values) {
      const n = Number(values.maxUses), time = new Date(String(values.expiresAt)).getTime();
      return !Number.isInteger(n) || n < 1 || n > 1000 || !Number.isSafeInteger(time) || time <= Date.now() ? "请填写 1–1000 的整数次数和未来的到期时间。" : null;
    }, async submit(values) {
      const epoch = editorEpoch;
      const response = await write("/invitations", { maxUses: Number(values.maxUses), expiresAt: new Date(String(values.expiresAt)).getTime() });
      assertCurrent(epoch);
      if (typeof response !== "object" || response === null || !("code" in response) || typeof response.code !== "string") throw new Error("邀请码未返回，请核对邀请记录");
      showCode(response.code);
    } });
  }
  /** Read-only: the Agents this account gets through its groups, derived by the server from memberships. */
  async function effectiveAgents(user: User) {
    const epoch = editorEpoch;
    let value: unknown;
    try { value = await ctx.request("/users/" + encodeURIComponent(user.userId)); }
    catch { if (current() && epoch === editorEpoch) message.textContent = "有效 Agent 读取失败，请重新读取。"; return; }
    if (!current() || epoch !== editorEpoch) return;
    const rows = ((value as { effectiveAgents?: Array<{ name?: string; ownerDisplayName?: string; enabled?: boolean; groups?: Array<{ name: string }> }> } | null)?.effectiveAgents ?? []);
    const panel = el("section", "panel"), title = el("div", "panel-title");
    title.append(el("h2", "", "有效 Agent · " + (user.displayName || user.username)), el("span", "", "由用户组授权得出；该帐号自己的 Agent 不在此列。"));
    panel.append(title);
    if (!rows.length) panel.append(note("没有通过用户组获得 Agent。"));
    else {
      const table = el("table", "agents-table fluid"), head = el("tr"); for (const label of ["Agent", "所有者", "状态", "来自用户组"]) head.append(el("th", "", label)); table.append(head);
      for (const item of rows) table.append((() => { const row = el("tr"); row.append(el("td", "", item.name ?? ""), el("td", "", item.ownerDisplayName ?? ""), el("td", "", item.enabled === false ? "已停用" : "可用"), el("td", "", (item.groups ?? []).map(group => group.name).join("、"))); return row; })());
      panel.append(tableScroll(table));
    }
    editor.append(panel);
  }
  function resetForm(user: User) {
    const epoch = editorEpoch;
    open({ id: "reset", title: "重置密码 · " + user.username, fields: [{ key: "password", label: "新密码", kind: "password", required: true, hint: "10–256 个字符；保存会使原登录会话失效。" }], validate(values) {
      const length = String(values.password).length; return length < 10 || length > 256 ? "密码须为 10–256 个字符。" : null;
    }, async submit(values) {
      if (locked) throw new ApiError(0, "reload_required", "请先重新读取，核对上次操作结果。");
      if (!await confirm("确认重置 " + user.username + " 的密码并使现有会话失效？")) throw new ApiError(0, "cancelled", "已取消，密码已清空。");
      assertCurrent(epoch); await write("/users/" + encodeURIComponent(user.userId) + "/reset-password", { password: String(values.password) });
    } });
  }
  async function action(path: string, text: string, body: object = {}) {
    await transition(async () => {
      if (locked) { message.textContent = "请先重新读取，核对上次操作结果。"; return; }
      const ticket = actionEpoch; acting = true;
      try { if (!await confirm(text) || !current() || ticket !== actionEpoch) return; await write(path, body); if (current() && ticket === actionEpoch) await load(); }
      catch { if (current()) message.textContent = "操作未完成，请重新读取并核对状态。"; }
      finally { acting = false; }
    });
  }
  function render() {
    list.replaceChildren();
    const accountsPanel = el("section", "panel"), accountsTitle = el("div", "panel-title");
    accountsTitle.append(el("h2", "", "帐号")); accountsPanel.append(accountsTitle);
    const table = el("table", "agents-table fluid"), head = el("tr");
    for (const title of ["帐号", "标识", "状态", "钉钉任务", "操作"]) head.append(el("th", "", title)); table.append(head);
    for (const user of users) {
      const row = el("tr"), actions = el("td"), permission = el("td");
      const access = user.channelTaskPermission;
      permission.append(el("span", "", access?.mode === "bound_users" ? "按绑定规则" : access ? (access.enabled ? "已开通" : "未开通") : "不可用"));
      if (access?.mode === "allowlist") {
        const toggle = button((access.enabled ? "撤销任务 " : "开通任务 ") + user.username, () => {
          void action("/users/" + encodeURIComponent(user.userId) + "/channel-task-permission",
            access.enabled ? "撤销 " + user.username + " 发起新钉钉任务的权限？知识问答和共享代码读取仍可继续；已开始的任务不会因此取消。"
              : "允许 " + user.username + " 在绑定钉钉身份后发起任务？个人插件和具体操作仍受现有权限与确认规则约束。",
            { enabled: !access.enabled });
        });
        toggle.disabled = !user.enabled && !access.enabled;
        permission.append(toggle);
      }
      actions.append(button("有效 Agent " + user.username, () => { void transition(() => effectiveAgents(user)); }), button("重置密码 " + user.username, () => { void transition(() => resetForm(user)); }), button((user.enabled ? "停用 " : "启用 ") + user.username, () => { void action("/users/" + encodeURIComponent(user.userId) + (user.enabled ? "/disable" : "/enable"), (user.enabled ? "停用帐号并使其会话失效：" : "启用帐号：") + user.username + "？"); }));
      row.append(el("td", "", (user.displayName || user.username) + " · " + user.username), el("td", "mono", user.userId), el("td", "", user.enabled ? "已启用" : "已停用"), permission, actions); table.append(row);
    }
    accountsPanel.append(note("钉钉任务权限控制需要执行的操作；知识问答和读取会话已绑定的共享代码无需注册或开通。修改后立即生效。"), tableScroll(table)); if (!users.length) accountsPanel.append(note("尚无帐号，用户可在控制台或工作台直接注册。"));
    const invitesPanel = el("section", "panel"), invitesTitle = el("div", "panel-title");
    invitesTitle.append(el("h2", "", "邀请记录")); invitesPanel.append(invitesTitle);
    const invites = el("table", "agents-table fluid"), titles = el("tr"); for (const title of ["邀请", "状态", "使用次数", "到期", "操作"]) titles.append(el("th", "", title)); invites.append(titles);
    for (const item of invitations) {
      const row = el("tr"), actions = el("td"); if (!item.revoked) actions.append(button("撤销邀请 " + item.invitationId, () => { void action("/invitations/" + encodeURIComponent(item.invitationId) + "/revoke", "撤销邀请 " + item.invitationId + "？不会删除已注册帐号。"); }));
      const state = item.revoked ? "已撤销" : item.expiresAt <= Date.now() ? "已过期" : item.uses >= item.maxUses ? "已用尽" : "可使用";
      row.append(el("td", "mono", item.invitationId), el("td", "", state), el("td", "", `${item.uses} / ${item.maxUses}`), el("td", "", new Date(item.expiresAt).toLocaleString()), actions); invites.append(row);
    }
    invitesPanel.append(tableScroll(invites)); if (!invitations.length) invitesPanel.append(note("尚无邀请记录。"));
    list.append(accountsPanel, invitesPanel);
  }
  async function refresh() { if (!current()) return; await transition(async () => { try { await load(); } catch { /* The local message owns read failures. */ } }); }
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "帐号与邀请"));
  titleWrap.append(titleLine, note("管理独立帐号的访问权限；停用或重置密码会使原会话失效。"));
  header.append(titleWrap);
  if (ctx.session.operator) {
    const headActions = el("div", "buttons");
    headActions.append(button("重新读取", () => { void refresh(); }), button("创建邀请码", () => { if (loaded) void transition(invitationForm); }, "button primary"));
    header.append(headActions);
    node.append(header, message, list, editor, result);
  } else node.append(header, note("仅平台操作者可管理帐号与邀请。"));
  return { node, isDirty: () => !!form?.isDirty(), isBusy: busy, refresh,
    async beforeLeave() { if (!ctx.isCurrent() || disposed) return true; if (busy()) return false; if (form && !await form.beforeLeave()) return false; actionEpoch++; clearCode(); clearForm(); return true; },
    dispose,
  };
}
