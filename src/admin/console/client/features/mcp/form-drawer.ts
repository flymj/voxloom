import type { FeatureContext } from "../types.ts";
import { button, check, el, field, input, note, select } from "../../ui/dom.ts";
import { confirmCheckbox, drawer, errorBar, fieldError, foldSection, levelBadge, stepper, toast } from "../../ui/index.ts";
import { putServer, isCancelled } from "./actions.ts";
import { credentialLines, type CredentialPartRef } from "./credential-lines.ts";
import { EMPTY_TOOLS_TEXT, ID_TAKEN_TEXT, LOWER_CONFIRM_TEXT, OAUTH_DRAFT_TEXT, REASON_TEXT, SOURCE_TEXT, WRITE_EXPLAIN_TEXT, describeMcpError } from "./messages.ts";
import { LEVELS, SERVER_ID, authBody, hostLabel, levelRank, lines, parseDraft, parseHeaders, suggestId, toolsBody, urlError, validHeaderName, type AuthKind, type Level, type McpAuth, type McpServer, type McpTool } from "./model.ts";

export interface ServerDrawerOptions {
  ctx: FeatureContext; servers: McpServer[]; server?: McpServer | undefined; alive: () => boolean;
  onSaved(result: { serverId: string; created: boolean; authorize: boolean }): void;
  onRotate(s: McpServer, part: CredentialPartRef): void; onClear(s: McpServer, part: CredentialPartRef): void;
}
const AUTH_CHOICES: ReadonlyArray<readonly [string, string]> = [["none", "无认证"], ["bearer", "Bearer 令牌"], ["headers", "密钥请求头"], ["oauth", "OAuth"]];
const MAX_ROWS = 8;

/** Add (stepper 连接 → 读取工具 → 权限 → 保存) and edit (single form) drawer for one MCP server (spec §4.4). */
export function openServerDrawer(o: ServerDrawerOptions): void {
  const { ctx } = o, s = o.server, edit = s !== undefined;
  const panel = drawer({ title: edit ? "编辑 MCP 服务" : "添加 MCP 服务", width: 600 });
  const steps = stepper(["连接", "读取工具", "权限", "保存"]);
  if (!edit) panel.body.append(steps.el);
  const connect = el("div", "vm-panel"), loading = el("div", "vm-panel"), perms = el("div", "vm-panel"), review = el("div", "vm-panel");
  panel.body.append(connect, loading, perms, review);
  let step = 0, labelTouched = edit, idTouched = edit;
  let tools: McpTool[] = [], oauthSkipped = false;
  const overrides: Record<string, Level> = {}, blocked = new Set<string>(), acks = new Set<string>();
  let allowWrite = false, writeAck = false;

  // --- step 0: connection fields ---------------------------------------------------------------------------------
  const errorHost = el("div", "vm-errors");
  const url = input("mcp-url", s?.url ?? "", "url"); url.placeholder = "https://example.com/mcp";
  const label = input("mcp-label", s?.label ?? "");
  const id = input("mcp-id", s?.serverId ?? ""); id.disabled = edit;
  const authSel = select("mcp-auth", AUTH_CHOICES, s?.auth.kind ?? "none");
  const bearer = input("mcp-bearer", "", "password"); bearer.autocomplete = "off";
  const bearerField = field("Bearer 令牌", bearer, edit ? "仅保存在服务端；留空表示稍后在「凭证」中设置。" : "仅保存在服务端，不会回显。");
  const rowsHost = el("div", "vm-rows"), rows: Array<{ name: HTMLInputElement; value: HTMLInputElement; box: HTMLElement }> = [];
  const addRow = () => {
    if (rows.length >= MAX_ROWS) return;
    const n = rows.length, box = el("div", "vm-row");
    const name = input("mcp-sh-name-" + n, ""); name.placeholder = "请求头名称，如 X-API-Key"; name.setAttribute("aria-label", "请求头名称");
    const value = input("mcp-sh-value-" + n, "", "password"); value.placeholder = "值"; value.autocomplete = "off"; value.setAttribute("aria-label", "请求头值");
    box.append(name, value); rowsHost.append(box); rows.push({ name, value, box }); addMore.hidden = rows.length >= MAX_ROWS;
  };
  const addMore = button("再加一行", addRow, "button small");
  const headersBox = el("div", "field"); headersBox.append(el("label", "field-label", "密钥请求头（名称与值，最多 8 个）"), rowsHost, addMore);
  addRow();
  const credBox = el("div", "field");
  if (edit && s.auth.kind !== "none") credBox.append(el("label", "field-label", "凭据"), credentialLines(s, { rotate: p => o.onRotate(s, p), clear: p => o.onClear(s, p) }));
  const authWarn = note("更改认证方式会丢弃已保存的凭据，保存后需要重新配置。", "hint vm-warn"); authWarn.hidden = true;

  const oauthFields = {
    clientId: input("mcp-oauth-client", s?.auth.clientId ?? ""), resource: input("mcp-oauth-resource", s?.auth.resource ?? ""),
    authorizationServer: input("mcp-oauth-server", s?.auth.authorizationServer ?? ""), scopes: input("mcp-oauth-scopes", (s?.auth.scopes ?? []).join(" ")),
    headlessEndpoint: input("mcp-oauth-headless", s?.auth.headlessEndpoint ?? ""), headlessTool: input("mcp-oauth-tool", s?.auth.headlessTool ?? ""), headlessCodeArgument: input("mcp-oauth-code-arg", s?.auth.headlessCodeArgument ?? ""),
  };
  const oauthBox = el("div", "vm-oauth");
  oauthBox.append(field("OAuth 客户端 ID", oauthFields.clientId), field("资源（resource）", oauthFields.resource), field("授权服务器", oauthFields.authorizationServer), field("权限范围（scopes）", oauthFields.scopes, "以空格分隔。"),
    field("无头授权端点", oauthFields.headlessEndpoint, "无浏览器环境下用一次性授权码换取凭据。"), field("无头授权工具名", oauthFields.headlessTool), field("授权码参数名", oauthFields.headlessCodeArgument));
  const headers = el("textarea"); headers.id = "mcp-headers"; headers.name = "mcp-headers"; headers.rows = 3;
  const timeout = input("mcp-timeout", s?.timeoutMs ? String(s.timeoutMs) : "", "number"); timeout.min = "1000"; timeout.step = "1000";
  const clearHeaders = edit && s.headerNames.length ? check("mcp-clear-headers", "清除已有请求头", false, () => fold.refresh()) : null;
  const fold = foldSection({ title: "高级", summary: () => {
    const n = [headers.value.trim(), timeout.value.trim() && timeout.value.trim() !== String(s?.timeoutMs ?? "") ? "t" : "", clearHeaders?.querySelector("input")?.checked ? "c" : "", authSel.value === "oauth" && Object.values(oauthFields).some(f => f.value.trim()) ? "o" : ""].filter(Boolean).length;
    return n ? `已填 ${n} 项` : "静态请求头 · 超时";
  } });
  fold.body.append(
    field("静态请求头", headers, (edit && s.headerNames.length ? "已配置：" + s.headerNames.join("、") + "；留空则保持不变。" : "") + "每行「名称=值」，明文保存，仅限非机密内容。"),
    ...(clearHeaders ? [clearHeaders] : []), field("超时（毫秒）", timeout), oauthBox);
  for (const control of [headers, timeout]) control.addEventListener("input", () => fold.refresh());

  const urlField = field("地址", url, "https 地址；本机调试可用 http://127.0.0.1 或 localhost。");
  const idField = field("服务标识", id, edit ? "标识创建后不可修改。" : "由名称自动生成，可修改；小写字母、数字和连字符。");
  connect.append(errorHost, urlField, field("名称", label), idField, field("认证", authSel), authWarn, bearerField, headersBox, credBox, fold.el);

  const kind = (): AuthKind => authSel.value as AuthKind;
  const sameKind = () => edit && kind() === s.auth.kind;
  function syncAuth() {
    const k = kind();
    bearerField.hidden = k !== "bearer" || sameKind();
    headersBox.hidden = k !== "headers" || sameKind();
    credBox.hidden = !(edit && sameKind() && k !== "none");
    oauthBox.hidden = k !== "oauth";
    authWarn.hidden = !(edit && !sameKind() && s.credential.state !== "not_needed");
    fold.refresh();
  }
  authSel.addEventListener("change", syncAuth);
  url.addEventListener("input", () => {
    if (!labelTouched) label.value = hostLabel(url.value);
    if (!idTouched) id.value = suggestId(label.value, url.value);
    fieldError(url, ""); checkId();
  });
  label.addEventListener("input", () => { labelTouched = true; if (!idTouched) id.value = suggestId(label.value, url.value); checkId(); });
  id.addEventListener("input", () => { idTouched = true; checkId(); });
  function checkId(): boolean {
    if (edit) return true;
    const taken = o.servers.some(x => x.serverId === id.value.trim());
    fieldError(id, taken ? ID_TAKEN_TEXT : ""); return !taken;
  }
  syncAuth();

  // --- validation and request bodies -----------------------------------------------------------------------------
  const authValue = (): McpAuth => ({
    kind: kind(), headless: false, clientId: oauthFields.clientId.value.trim(), resource: oauthFields.resource.value.trim(), authorizationServer: oauthFields.authorizationServer.value.trim(),
    scopes: oauthFields.scopes.value.split(/[\s,]+/).filter(Boolean), headlessEndpoint: oauthFields.headlessEndpoint.value.trim(), headlessTool: oauthFields.headlessTool.value.trim(),
    headlessCodeArgument: oauthFields.headlessCodeArgument.value.trim(),
  });
  interface Collected { auth: Record<string, unknown>; label: string; headers: Record<string, string> | undefined; timeoutMs: number | undefined; bearer: string | undefined; secretHeaders: Record<string, string> | undefined }
  function collect(): Collected | null {
    errorHost.replaceChildren();
    let ok = true;
    const bad = (node: HTMLElement, message: string) => { fieldError(node, message); ok = false; };
    fieldError(url, ""); fieldError(label, ""); fieldError(id, ""); fieldError(timeout, ""); fieldError(headers, ""); fieldError(bearer, "");
    const u = urlError(url.value); if (u) bad(url, u);
    if (label.value.trim().length > 200) bad(label, "名称过长");
    if (!edit) { if (!SERVER_ID.test(id.value.trim())) bad(id, "标识格式无效：小写字母、数字和连字符，最长 64 位"); else if (!checkId()) ok = false; }
    const t = timeout.value.trim();
    if (t && (!/^\d+$/.test(t) || Number(t) <= 0)) bad(timeout, "超时必须为正整数毫秒");
    const parsed = parseHeaders(headers.value);
    if (parsed.error) bad(headers, parsed.error);
    const fresh = !edit || !sameKind();
    let bearerValue: string | undefined, secretHeaders: Record<string, string> | undefined;
    if (kind() === "bearer" && fresh) {
      if (bearer.value.trim()) bearerValue = bearer.value.trim(); else if (!edit) bad(bearer, "请填写令牌后再读取工具");
    }
    if (kind() === "headers" && fresh) {
      const seen = new Set<string>(); secretHeaders = {};
      for (const r of rows) {
        const name = r.name.value.trim(), value = r.value.value.trim();
        if (!name && !value) continue;
        if (!validHeaderName(name) || !value) { bad(r.name, "请填写有效的请求头名称和值"); continue; }
        if (seen.has(name.toLowerCase())) { bad(r.name, "请求头名称重复"); continue; }
        seen.add(name.toLowerCase()); secretHeaders[name] = value;
      }
      if (!Object.keys(secretHeaders).length) { if (!edit) bad(rows[0]!.name, "至少填写一个密钥请求头"); secretHeaders = undefined; }
    }
    if (!ok) { if (!fold.isOpen() && (fieldHas(timeout) || fieldHas(headers))) fold.toggle(true); return null; }
    return {
      auth: authBody(authValue()), label: label.value.trim() || hostLabel(url.value) || id.value.trim(),
      headers: Object.keys(parsed.headers).length ? parsed.headers : edit && clearHeaders?.querySelector("input")?.checked ? {} : undefined,
      timeoutMs: t ? Number(t) : undefined, bearer: bearerValue, secretHeaders,
    };
  }
  const fieldHas = (node: HTMLElement) => node.getAttribute("aria-invalid") === "true";
  const compact = (v: Record<string, unknown>) => Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined));

  // --- footer -----------------------------------------------------------------------------------------------------
  const footer = (...nodes: HTMLElement[]) => { panel.footer.replaceChildren(...nodes); };
  const cancel = () => button("取消", () => panel.close(), "button");
  function show(next: number) {
    step = next; steps.set(next);
    connect.hidden = next !== 0 && !edit; loading.hidden = next !== 1; perms.hidden = next !== 2; review.hidden = next !== 3;
    if (edit) { footer(cancel(), button("保存", () => { void saveEdit(); }, "button primary")); return; }
    if (next === 0) footer(cancel(), button("连接并读取工具", () => { void doConnect(); }, "button primary"));
    else if (next === 1) footer(cancel());
    else if (next === 2) { renderPerms(); footer(cancel(), button("上一步", () => show(0), "button"), nextButton()); }
    else { renderReview(); footer(cancel(), button("上一步", () => show(2), "button"), button("保存", () => { void saveAdd(); }, "button primary")); }
  }

  // --- step 1: connect and read tools ------------------------------------------------------------------------------
  async function doConnect() {
    const c = collect(); if (!c) return;
    if (kind() === "oauth") { tools = []; oauthSkipped = true; show(2); return; }
    oauthSkipped = false; show(1);
    loading.replaceChildren(note("正在连接并读取工具…"));
    panel.setBusy(true);
    try {
      const res = parseDraft(await ctx.request("/mcp/test-draft", { method: "POST", body: compact({ label: c.label, url: url.value.trim(), auth: c.auth, headers: c.headers, timeoutMs: c.timeoutMs, bearer: c.bearer, secretHeaders: c.secretHeaders }) }));
      if (!o.alive()) return;
      panel.setBusy(false);
      if (!res.ok) { show(0); errorHost.replaceChildren(errorBar({ code: res.reason, message: REASON_TEXT[res.reason] ?? REASON_TEXT["invalid_response"]! })); return; }
      tools = res.tools;
      for (const k of Object.keys(overrides)) delete overrides[k];
      blocked.clear(); acks.clear();
      if (!idTouched && res.suggestedId) { id.value = res.suggestedId; checkId(); }
      show(2);
    } catch (error) {
      if (!o.alive()) return;
      panel.setBusy(false); show(0);
      const d = describeMcpError(error);
      errorHost.replaceChildren(errorBar({ code: d.detail, message: d.message }));
    }
  }

  // --- step 2: permissions ----------------------------------------------------------------------------------------
  const permList = el("div", "vm-perm-list"), permNote = el("div");
  const writeBox = el("div", "vm-write-box"); writeBox.hidden = true;
  const writeConfirm = confirmCheckbox("我已了解：写工具会修改数据，每次调用都需要确认", v => { writeAck = v; syncNext(); });
  writeConfirm.el.querySelector("input")!.id = "mcp-write-ack";
  writeBox.append(note(WRITE_EXPLAIN_TEXT), writeConfirm.el);
  const writeSwitch = check("mcp-allow-write", "允许写工具", false, v => { allowWrite = v; writeBox.hidden = !v; if (!v) { writeAck = false; writeConfirm.el.querySelector("input")!.checked = false; } syncNext(); });
  perms.append(permNote, permList, writeSwitch, note("默认关闭：服务只会提供读工具。"), writeBox);
  let next: HTMLButtonElement | null = null;
  const nextButton = () => { next = button("下一步", () => { if (permError()) return; show(3); }, "button primary"); syncNext(); return next; };
  const effective = (t: McpTool): Level => overrides[t.name] ?? t.level;
  const lowered = (t: McpTool) => levelRank(effective(t)) < levelRank(t.level);
  const permError = (): boolean => {
    const missing = tools.filter(t => lowered(t) && !acks.has(t.name));
    permNote.replaceChildren(missing.length ? errorBar({ message: "请先确认已降低级别的工具：" + missing.map(t => t.name).join("、") }) : el("span"));
    return missing.length > 0;
  };
  function syncNext() { if (next) next.disabled = allowWrite && !writeAck; }
  function renderPerms() {
    permNote.replaceChildren();
    if (oauthSkipped) { permNote.append(note(OAUTH_DRAFT_TEXT + "。保存并授权后，可在服务详情中逐个调整工具权限。")); permList.replaceChildren(); return; }
    if (!tools.length) { permNote.append(note(EMPTY_TOOLS_TEXT)); permList.replaceChildren(); return; }
    const table = el("table", "vl-grid vm-tools"), head = el("tr");
    for (const text of ["工具", "级别", "来源", "屏蔽"]) head.append(el("th", "", text));
    const thead = el("thead"), body = el("tbody"); thead.append(head);
    for (const t of tools) {
      const tr = el("tr"); tr.dataset.tool = t.name;
      const name = el("td", "vm-tool-name"); name.append(el("span", "mono", t.name)); if (t.description) name.append(el("span", "muted vm-desc", t.description));
      const levelCell = el("td", "vm-level-cell");
      const pick = select("mcp-draft-level-" + t.name, LEVELS.map(([v, text]) => [v, text] as const), effective(t)); pick.setAttribute("aria-label", t.name + " 级别");
      pick.addEventListener("change", () => {
        const v = pick.value as Level;
        if (v === t.level) { delete overrides[t.name]; acks.delete(t.name); } else overrides[t.name] = v;
        if (!lowered(t)) acks.delete(t.name);
        renderPerms();
      });
      levelCell.append(levelBadge(effective(t), t.reason), pick);
      if (lowered(t)) {
        const c = confirmCheckbox(LOWER_CONFIRM_TEXT, v => { if (v) acks.add(t.name); else acks.delete(t.name); });
        const box = c.el.querySelector("input")!; box.id = "mcp-draft-ack-" + t.name; box.checked = acks.has(t.name);
        levelCell.append(c.el);
      }
      const source = el("td", "muted", overrides[t.name] ? SOURCE_TEXT["override"]! : SOURCE_TEXT[t.levelSource] ?? "");
      const block = el("td"); const bc = el("input"); bc.type = "checkbox"; bc.id = "mcp-draft-block-" + t.name; bc.checked = blocked.has(t.name); bc.setAttribute("aria-label", "屏蔽 " + t.name);
      bc.addEventListener("change", () => { if (bc.checked) blocked.add(t.name); else blocked.delete(t.name); });
      block.append(bc);
      tr.append(name, levelCell, source, block); body.append(tr);
    }
    table.append(thead, body); permList.replaceChildren(table);
  }

  // --- step 3: review and save --------------------------------------------------------------------------------------
  const authorize = check("mcp-authorize", "保存后开始授权", true, () => undefined);
  function renderReview() {
    const counts = { read: 0, write: 0, high: 0 };
    for (const t of tools) if (!blocked.has(t.name)) counts[effective(t)]++;
    const list = el("dl", "vm-summary");
    const item = (k: string, v: string) => { list.append(el("dt", "", k), el("dd", "", v)); };
    item("名称", label.value.trim() || hostLabel(url.value)); item("标识", id.value.trim()); item("地址", url.value.trim());
    item("认证", AUTH_CHOICES.find(([v]) => v === kind())![1]);
    item("工具", oauthSkipped ? "授权后读取" : `${counts.read} 读 · ${counts.write} 写 · ${counts.high} 高风险${blocked.size ? ` · 屏蔽 ${blocked.size}` : ""}`);
    item("写工具", allowWrite ? "允许（每次调用需确认）" : "不允许（只读）");
    review.replaceChildren(list, ...(kind() === "oauth" ? [authorize] : []));
  }
  async function saveAdd() {
    const c = collect(); if (!c) { show(0); return; }
    const levels: Record<string, Level> = { ...overrides };
    const body = compact({
      label: c.label, url: url.value.trim(), auth: c.auth, headers: c.headers, timeoutMs: c.timeoutMs, readOnly: !allowWrite,
      tools: toolsBody({ allow: [], deny: [...blocked], confirm: [], levels }), bearer: c.bearer, secretHeaders: c.secretHeaders,
    });
    const ack = [...(allowWrite && writeAck ? ["write"] : []), ...tools.filter(t => lowered(t) && acks.has(t.name)).map(t => "tool_level:" + t.name)];
    await submit(id.value.trim(), body, ack, true);
  }
  async function saveEdit() {
    const c = collect(); if (!c || !s) return;
    const changed = !sameKind();
    const body = compact({
      label: c.label, url: url.value.trim(), auth: c.auth, headers: c.headers, timeoutMs: c.timeoutMs, readOnly: s.readOnly, tools: toolsBody(s.tools),
      bearer: c.bearer, secretHeaders: c.secretHeaders,
      secretHeaderNames: changed ? (kind() === "headers" ? Object.keys(c.secretHeaders ?? {}) : []) : undefined,
    });
    await submit(s.serverId, body, [], false);
  }
  async function submit(serverId: string, body: Record<string, unknown>, ack: string[], created: boolean) {
    panel.setBusy(true);
    try {
      await putServer(ctx, serverId, body, ack);
      if (!o.alive()) return;
      for (const r of rows) r.value.value = "";
      bearer.value = "";
      panel.setBusy(false);
      const authorizeNow = created && kind() === "oauth" && authorize.querySelector("input")!.checked;
      panel.close();
      o.onSaved({ serverId, created, authorize: authorizeNow });
    } catch (error) {
      if (!o.alive()) return;
      panel.setBusy(false);
      if (isCancelled(error)) return;
      const d = describeMcpError(error);
      if (edit || step === 0) errorHost.replaceChildren(errorBar({ code: d.detail, message: d.message }));
      else toast("error", d.message);
    }
  }
  show(0);
}
