import type { FeatureContext, FeaturePage } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FormValues } from "../../ui/feature-form.ts";
import { SERVER_ID, errorInfo, TEST_REASONS, authLabel, filterSummary, hostOf, lines, parseHeaders, parseServers, parseTest, type McpServer, type McpTestOutcome } from "./model.ts";

const base = (id: string) => "/mcp/servers/" + encodeURIComponent(id);
const text = (v: FormValues, k: string) => String(v[k] ?? "").trim();
function readable(error: unknown): string {
  const info = errorInfo(error);
  if (info) {
    if (info.code === "request_failed" && (info.status === 400 || info.status === 422)) return "配置无效，请检查各字段后重试。";
    return info.message || "操作未完成，请稍后重试。";
  }
  return "操作未完成，请检查网络后重试。";
}
const changesOf = (error: unknown): string[] | null => {
  const info = errorInfo(error);
  if (!info || info.status !== 409 || info.code !== "confirmation_required") return null;
  return Array.isArray(info.extra.changes) ? info.extra.changes.filter((x): x is string => typeof x === "string") : [];
};
const rethrow = (error: unknown, message = readable(error)) => { const info = errorInfo(error); return new ApiError(info?.status ?? 0, info?.code ?? "request_failed", message); };

/** One page for both audiences: the server scopes `/mcp/servers` to the platform (operator) or the signed-in user. */
export function createMcpPage(ctx: FeatureContext): FeaturePage {
  const operator = ctx.session.operator;
  const node = el("section", "feature-page"), header = el("header", "page-head"), content = el("section", "panel config-section");
  node.dataset.feature = "mcp";
  const message = status(), listHost = el("div"), panelHost = el("div");
  const addButton = button("添加 MCP 服务", () => { void openForm(null); });
  const reload = button("刷新列表", () => { void load(); }, "button small");
  header.append(el("h1", "", operator ? "MCP 服务" : "我的 MCP"), reload);
  content.append(note(operator ? "登记平台级 MCP 服务，供助手按需挂载。凭证仅保存在服务端，不会回显。" : "登记你自己的 MCP 服务，仅你的助手可以使用。凭证仅保存在服务端，不会回显。"), message, listHost, addButton, panelHost);
  node.append(header, content);
  let servers: McpServer[] | null = null, busy = false, disposed = false, epoch = 0;
  let panel: { dispose(): void; isDirty(): boolean; isBusy(): boolean; beforeLeave(): Promise<boolean> } | null = null;
  const current = () => !disposed && ctx.isCurrent() && node.isConnected;
  const scoped = (): FeatureContext => ({ ...ctx, isCurrent: current, guard() { ctx.guard(); if (!current()) throw new DOMException("Stale MCP scope", "AbortError"); } });
  function check(): () => void { const scope = epoch; return () => { ctx.guard(); if (!current() || scope !== epoch) throw new DOMException("Stale MCP scope", "AbortError"); }; }

  function paint() {
    listHost.replaceChildren();
    addButton.disabled = busy || servers === null;
    if (servers === null) { listHost.append(note("MCP 服务列表读取失败；状态未知。")); return; }
    if (!servers.length) { listHost.append(note("尚未添加 MCP 服务。")); return; }
    for (const s of servers) {
      const row = el("div", "kb-source-row"); row.setAttribute("data-server-id", s.serverId);
      const result = el("div", "kb-source-result"); result.setAttribute("role", "status");
      row.append(el("strong", "", s.label), el("span", "mono muted", s.serverId), el("span", "muted", hostOf(s.url)), el("span", "tag", authLabel(s.auth)),
        el("span", "tag", s.readOnly ? "只读" : "可写"), el("span", "tag", s.auth.kind === "none" ? "无需凭证" : s.credentialConfigured ? "凭证已配置" : "凭证未配置"),
        el("span", "muted", "工具过滤：" + filterSummary(s.tools)));
      if (s.headerNames.length) row.append(el("span", "muted", "请求头：" + s.headerNames.join("、")));
      const actions = el("div", "buttons");
      const items = [button("测试连接", () => { void probe(s, result); }, "button small"), button("编辑", () => { void openForm(s); }, "button small")];
      if (s.auth.kind !== "none") items.push(button("凭证", () => { void openCredential(s); }, "button small"));
      items.push(button("删除", () => { void del(s); }, "button small"));
      for (const b of items) { b.disabled = busy; actions.append(b); }
      row.append(actions, result); listHost.append(row);
    }
  }

  async function probe(s: McpServer, result: HTMLElement) {
    if (!current() || busy) return;
    const ok = check(); busy = true; paint(); result.textContent = "正在测试…";
    let outcome: McpTestOutcome | null = null, failure = "";
    try { outcome = parseTest(await ctx.request(base(s.serverId) + "/test", { method: "POST", body: {} })); ok(); }
    catch (error) { if (!current()) return; failure = readable(error); }
    busy = false; if (!current()) return;
    paint();
    const again = Array.from(listHost.querySelectorAll(".kb-source-row")).find(r => r.getAttribute("data-server-id") === s.serverId)?.querySelector(".kb-source-result");
    if (!again) return;
    if (!outcome) { again.textContent = "测试未完成：" + failure; return; }
    if (!outcome.ok) { again.textContent = TEST_REASONS[outcome.reason] ? "测试失败：" + TEST_REASONS[outcome.reason] : "测试失败"; return; }
    again.textContent = "连接成功" + (outcome.serverName ? "（" + outcome.serverName + "）" : "") + "，共 " + outcome.tools.length + " 个工具。";
    if (!outcome.tools.length) return;
    const table = el("table", "agents-table fluid dense"), head = el("tr"), body = el("tbody"), thead = el("thead");
    for (const label of ["工具名", "只读", "写操作（需确认）", "已屏蔽"]) head.append(el("th", "", label));
    thead.append(head);
    for (const t of outcome.tools) {
      const tr = el("tr"); tr.setAttribute("data-tool", t.name);
      tr.append(el("td", "mono", t.name), el("td", "", t.readOnlyHint === true ? "是" : t.readOnlyHint === false ? "否" : "未声明"), el("td", "", t.confirm ? "需确认" : "—"), el("td", "", t.allowed ? "—" : "已屏蔽"));
      body.append(tr);
    }
    table.append(thead, body); again.append(tableScroll(table));
  }

  async function del(s: McpServer) {
    if (!current() || busy) return;
    busy = true; paint();
    let yes = "cancel";
    try { yes = await ctx.dialogs.ask("删除 MCP 服务", "删除「" + s.label + "」（" + s.serverId + "）及其已保存的凭证。", [["cancel", "取消"], ["yes", "确认删除"]] as const, "cancel"); } catch { /* cancel */ }
    if (!current() || yes !== "yes") { busy = false; if (current()) paint(); return; }
    const ok = check();
    try { await ctx.request(base(s.serverId), { method: "DELETE", body: {} }); ok(); message.textContent = "已删除 MCP 服务。"; ctx.notify("已删除 MCP 服务「" + s.label + "」。"); }
    catch (error) {
      if (!current()) return;
      const info = errorInfo(error), agents = info?.code === "in_use" && Array.isArray(info.extra.agents) ? info.extra.agents as string[] : null;
      message.textContent = info && agents ? info.message + (agents.length ? "使用中的助手：" + agents.join("、") + "。" : "") : "删除未完成：" + readable(error);
    }
    busy = false; if (current()) await load();
  }

  async function closePanel(): Promise<boolean> {
    if (panel && !(await panel.beforeLeave())) return false;
    panel?.dispose(); panel = null; panelHost.replaceChildren(); return true;
  }
  function mount(created: ReturnType<typeof createFeatureForm>) {
    panel = created; panelHost.replaceChildren(created.node, button("取消", () => { void closePanel(); }, "button small"));
  }

  async function openForm(s: McpServer | null) {
    if (!current() || busy || !(await closePanel()) || !current()) return;
    const edit = s !== null;
    const form = createFeatureForm(scoped(), {
      id: "mcp-form", title: edit ? "编辑 MCP 服务" : "添加 MCP 服务", saveLabel: "保存 MCP 服务", leaveBehavior: "discard_only", autoScroll: false,
      initial: { serverId: s?.serverId ?? "", label: s?.label ?? "", url: s?.url ?? "", authKind: s?.auth.kind ?? "none", bearer: "", resource: s?.auth.resource ?? "", authorizationServer: s?.auth.authorizationServer ?? "",
        clientId: s?.auth.clientId ?? "", scopes: (s?.auth.scopes ?? []).join(" "), headlessEndpoint: s?.auth.headlessEndpoint ?? "", headlessTool: s?.auth.headlessTool ?? "", headlessCodeArgument: s?.auth.headlessCodeArgument ?? "",
        headers: "", timeoutMs: s?.timeoutMs ? String(s.timeoutMs) : "", allowWrite: s ? !s.readOnly : false,
        toolsAllow: (s?.tools.allow ?? []).join("\n"), toolsDeny: (s?.tools.deny ?? []).join("\n"), toolsConfirm: (s?.tools.confirm ?? []).join("\n") },
      fields: [
        { key: "serverId", label: "服务标识", required: true, disabled: edit, hint: edit ? "标识创建后不可修改。" : "小写字母、数字和连字符，最长 64 个字符。" },
        { key: "label", label: "名称", required: true },
        { key: "url", label: "MCP 地址", kind: "url", required: true },
        { key: "authKind", label: "认证方式", kind: "select", options: [["none", "无认证"], ["bearer", "Bearer 令牌"], ["oauth", "OAuth"]] },
        { key: "bearer", label: "Bearer 令牌", kind: "password", hint: edit ? "留空则保持不变" : "仅保存在服务端；也可稍后在「凭证」中设置。" },
        { key: "resource", label: "OAuth 资源（resource）" },
        { key: "authorizationServer", label: "授权服务器", kind: "url" },
        { key: "clientId", label: "OAuth 客户端 ID" },
        { key: "scopes", label: "OAuth 权限范围（scopes）", hint: "以空格分隔。" },
        { key: "headlessEndpoint", label: "无头授权端点", kind: "url", hint: "无浏览器环境下用一次性授权码换取凭证。" },
        { key: "headlessTool", label: "无头授权工具名" },
        { key: "headlessCodeArgument", label: "授权码参数名" },
        { key: "headers", label: "静态请求头", kind: "textarea", hint: (edit && s!.headerNames.length ? "已配置：" + s!.headerNames.join("、") + "；留空则保持不变。" : "") + "每行「名称=值」。仅限非机密请求头。" },
        ...(edit && s!.headerNames.length ? [{ key: "clearHeaders", label: "清除已有请求头", kind: "checkbox" as const, hint: "勾选后保存会删除所有已配置的请求头（填写新值则忽略此项）。" }] : []),
        { key: "timeoutMs", label: "超时（毫秒）", kind: "number", min: "1000", step: "1000" },
        { key: "allowWrite", label: "允许写操作", kind: "checkbox", hint: "默认关闭（只读）。开启后写类工具在运行时需要用户在钉钉确认。" },
        { key: "toolsAllow", label: "允许的工具", kind: "textarea", hint: "每行一个名称或通配符（如 search_*）；留空表示全部。" },
        { key: "toolsDeny", label: "屏蔽的工具", kind: "textarea", hint: "每行一个名称或通配符。" },
        { key: "toolsConfirm", label: "需确认的工具", kind: "textarea", hint: "每行一个名称或通配符；运行时需用户确认。" },
      ],
      validate(v) {
        if (!edit && !SERVER_ID.test(text(v, "serverId"))) return "服务标识格式无效。";
        if (text(v, "label").length > 200) return "名称过长。";
        const t = text(v, "timeoutMs"); if (t && (!/^\d+$/.test(t) || Number(t) <= 0)) return "超时必须为正整数毫秒。";
        return parseHeaders(String(v.headers)).error;
      },
      async submit(v) {
        const kind = text(v, "authKind");
        const auth: Record<string, unknown> = { kind };
        if (kind === "oauth") {
          for (const k of ["resource", "authorizationServer", "clientId"] as const) if (text(v, k)) auth[k] = text(v, k);
          const scopes = text(v, "scopes").split(/[\s,]+/).filter(Boolean); if (scopes.length) auth.scopes = scopes;
          if (text(v, "headlessEndpoint")) auth.headless = { endpoint: text(v, "headlessEndpoint"), ...(text(v, "headlessTool") ? { tool: text(v, "headlessTool") } : {}), ...(text(v, "headlessCodeArgument") ? { codeArgument: text(v, "headlessCodeArgument") } : {}) };
        }
        const body: Record<string, unknown> = { label: text(v, "label"), url: text(v, "url"), auth, readOnly: v.allowWrite !== true };
        const headers = parseHeaders(String(v.headers)).headers;
        if (Object.keys(headers).length) body.headers = headers;
        else if (edit && v.clearHeaders === true) body.headers = {}; // `{}` clears; omitting keeps the stored values
        if (text(v, "timeoutMs")) body.timeoutMs = Number(text(v, "timeoutMs"));
        const tools: Record<string, string[]> = {};
        for (const [k, key] of [["toolsAllow", "allow"], ["toolsDeny", "deny"], ["toolsConfirm", "confirm"]] as const) { const l = lines(String(v[k])); if (l.length) tools[key] = l; }
        if (edit || Object.keys(tools).length) body.tools = tools;
        if (kind === "bearer" && String(v.bearer)) body.bearer = String(v.bearer);
        const path = base(edit ? s!.serverId : text(v, "serverId"));
        try { await ctx.request(path, { method: "PUT", body }); }
        catch (error) {
          const changes = changesOf(error);
          if (!changes || !changes.includes("write")) throw rethrow(error);
          const yes = await ctx.dialogs.ask("确认允许写操作", "开启后，该服务中的写操作类工具在运行时需要用户在钉钉里确认后才会执行；只读工具不受影响。是否允许写操作？", [["cancel", "取消"], ["yes", "确认并保存"]] as const, "cancel");
          if (yes !== "yes") throw new ApiError(0, "cancelled", "已取消，未保存。");
          try { await ctx.request(path, { method: "PUT", body: { ...body, acknowledged: ["write"] } }); }
          catch (second) { throw rethrow(second); }
        }
      },
      async onSaved() { form.dispose(); if (panel === form) { panel = null; panelHost.replaceChildren(); } message.textContent = "MCP 服务已保存。"; ctx.notify("MCP 服务已保存。"); await load(); },
    });
    // Conditional fields follow the auth kind.
    const row = (key: string) => form.node.querySelector("#mcp-form-" + key)?.closest(".field") as HTMLElement | null | undefined;
    const sync = () => {
      const kind = (form.node.querySelector("#mcp-form-authKind") as HTMLSelectElement).value;
      const show: Record<string, boolean> = { bearer: kind === "bearer" };
      for (const k of ["resource", "authorizationServer", "clientId", "scopes", "headlessEndpoint", "headlessTool", "headlessCodeArgument"]) show[k] = kind === "oauth";
      for (const [k, on] of Object.entries(show)) { const r = row(k); if (r) r.hidden = !on; }
    };
    const authWarn = note("更改认证方式会丢弃该服务已保存的凭证，保存后需要重新配置。", "hint warning"); authWarn.hidden = true;
    row("authKind")?.append(authWarn);
    const syncWarn = () => { authWarn.hidden = !(s?.credentialConfigured && (form.node.querySelector("#mcp-form-authKind") as HTMLSelectElement).value !== s.auth.kind); };
    form.node.querySelector("#mcp-form-authKind")?.addEventListener("change", () => { sync(); syncWarn(); }); sync(); syncWarn();
    mount(form);
  }

  async function openCredential(s: McpServer) {
    if (!current() || busy || !(await closePanel()) || !current()) return;
    const oauthBrowser = s.auth.kind === "oauth" && !s.auth.headless;
    const field = s.auth.kind === "bearer" ? { key: "secret", label: "Bearer 令牌", hint: "仅保存在服务端，保存后清空。" }
      : s.auth.headless ? { key: "secret", label: "一次性授权码", hint: "由服务方提供，只能使用一次，保存后清空。" }
      : { key: "secret", label: "授权码或回跳地址", hint: "完成浏览器授权后，粘贴返回的授权码或完整回跳地址。" };
    let flowId = "";
    const extra = el("div"), flowNote = note("", "hint");
    const cred = createFeatureForm(scoped(), {
      id: "mcp-credential", title: "凭证 · " + s.label, saveLabel: oauthBrowser ? "完成授权" : "保存凭证", leaveBehavior: "discard_only", autoScroll: false,
      initial: { secret: "" }, fields: [{ ...field, kind: "password", required: true }], extra,
      validate: () => oauthBrowser && !flowId ? "请先点击「开始授权」。" : null,
      async submit(v) {
        const secret = String(v.secret).trim();
        try {
          if (oauthBrowser) await ctx.request(base(s.serverId) + "/oauth/finish", { method: "POST", body: { flowId, code: secret } });
          else await ctx.request(base(s.serverId) + "/credential", { method: "POST", body: s.auth.kind === "bearer" ? { bearer: secret } : { code: secret } });
        } catch (error) {
          const info = errorInfo(error);
          if (info?.code === "flow_expired") flowId = "";
          throw rethrow(error);
        }
      },
      async onSaved() { cred.dispose(); if (panel === cred) { panel = null; panelHost.replaceChildren(); } message.textContent = "凭证已保存。"; ctx.notify("MCP 凭证已保存。"); await load(); },
    });
    if (oauthBrowser) {
      extra.append(button("开始授权", () => { void begin(); }, "button small"), flowNote);
      const begin = async () => {
        if (!current()) return;
        try {
          const raw = await ctx.request(base(s.serverId) + "/oauth/begin", { method: "POST", body: {} }) as { flowId?: unknown; url?: unknown } | null;
          if (!current() || typeof raw?.flowId !== "string" || typeof raw.url !== "string") return;
          flowId = raw.flowId;
          const link = el("a", "", "打开授权页面"); (link as HTMLAnchorElement).href = raw.url; link.setAttribute("target", "_blank"); link.setAttribute("rel", "noopener noreferrer");
          flowNote.textContent = "请在浏览器中完成授权，然后把授权码或回跳地址粘贴到下方：";
          flowNote.append(el("br"), link, el("br"), el("span", "mono", raw.url));
        } catch (error) { if (current()) flowNote.textContent = readable(error); }
      };
    }
    if (s.credentialConfigured) extra.append(button("清除凭证", () => { void clearCredential(s); }, "button small"));
    mount(cred);
  }
  async function clearCredential(s: McpServer) {
    if (!current() || busy) return;
    const yes = await ctx.dialogs.ask("清除凭证", "清除「" + s.label + "」已保存的凭证后，需要重新配置才能使用。", [["cancel", "取消"], ["yes", "确认清除"]] as const, "cancel");
    if (!current() || yes !== "yes") return;
    try { await ctx.request(base(s.serverId) + "/credential", { method: "POST", body: { clear: true } }); if (!current()) return; panel?.dispose(); panel = null; panelHost.replaceChildren(); message.textContent = "凭证已清除。"; ctx.notify("MCP 凭证已清除。"); await load(); }
    catch (error) { if (current()) message.textContent = "清除未完成：" + readable(error); }
  }

  async function load() {
    if (!current()) return;
    epoch++; const ok = check();
    reload.disabled = true;
    try { const list = parseServers(await ctx.request("/mcp/servers")); ok(); servers = list; }
    catch { try { ok(); } catch { return; } servers = null; message.textContent = "MCP 服务列表读取失败，请刷新重试。"; }
    reload.disabled = false; paint();
  }
  paint();
  return {
    node, refresh: load,
    isDirty: () => !!panel?.isDirty(), isBusy: () => busy || !!panel?.isBusy(),
    beforeLeave: async () => panel ? panel.beforeLeave() : true,
    dispose() { disposed = true; epoch++; panel?.dispose(); panel = null; node.replaceChildren(); },
  };
}
