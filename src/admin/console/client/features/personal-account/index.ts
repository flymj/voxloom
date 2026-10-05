import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { createFeatureForm, type FormValues } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";
import { createAccessKeys } from "./access-keys.ts";
import { createWorkingAccounts } from "./working-accounts.ts";
import { scrub } from "./metadata.ts";
import { createDingtalkBinding } from "../settings/dingtalk-binding.ts";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordValue : {};
const string = (value: unknown) => typeof value === "string" ? value : "";
const text = (values: FormValues, key: string) => String(values[key] ?? "").trim();
const secrets = [["qcaToken", "QCA Token"], ["exaApiKey", "Exa API Key"], ["braveApiKey", "Brave API Key"]] as const;
function validQca(raw: string) { if (!raw) return true; try { const url = new URL(raw); return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash; } catch { return false; } }

export function createPersonalAccountPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page participant-account"), header = el("header", "page-head"), identityPanel = el("section", "account-identity"), content = el("div", "account-dingtalk"), editor = el("div"), secretsBox = el("div"), message = status();
  node.dataset.design = "v2";
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "我的账号"));
  titleWrap.append(titleLine, note("绑定身份，按需授权。你的账号只用于你发起的任务。"));
  header.append(titleWrap);
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  let disposed = false, loading = false, acting = false, switching = false, locked = false;
  let loadEpoch = 0, actionEpoch = 0, editorEpoch = 0;
  let integrations: RecordValue = {};
  let form: ReturnType<typeof createFeatureForm> | undefined;
  let dingtalk: ReturnType<typeof createDingtalkBinding> | undefined;

  const panelAvailable = () => current() && !loading && !acting && !switching && !form?.isBusy() && !dingtalk?.isBusy();
  const panelContext = { ...ctx, isCurrent: current };
  const keys = createAccessKeys(panelContext, panelAvailable), workingAccounts = createWorkingAccounts(panelContext, panelAvailable);
  const layout = el("div", "account-layout"), main = el("section", "account-main"), aside = el("aside", "account-aside");
  const dingtalkHead = el("div", "section-head"), advanced = el("details", "account-advanced"), summary = el("summary", "", "高级：个人集成密钥");
  dingtalkHead.append(el("h2", "", "可选入口：钉钉身份"), el("span", "", "不影响网页与客户端使用"));
  advanced.append(summary, secretsBox, editor);
  main.append(identityPanel, keys.node, dingtalkHead, content, workingAccounts.node, advanced);
  const fact = (head: string, body: string) => { const p = el("p"); p.append(el("strong", "", head), body); return p; };
  aside.append(el("h2", "", "三件事，各司其职"), fact("登录 / Key / 钉钉绑定：", "识别你是谁。"), fact("用户组：", "决定可以使用哪些 Agent，不代表可以修改它。"), fact("a1 / DWS：", "提供具体工作的个人授权。"), note("个人集成密钥只供当前账号使用；凭据只写不回显。"));
  layout.append(main, aside); node.append(header, message); if (operator) node.append(identityPanel); else node.append(layout);

  function clearForm() {
    editorEpoch++; scrub(content); scrub(editor); scrub(secretsBox); dingtalk?.dispose(); dingtalk = undefined; form?.dispose(); form = undefined;
    content.replaceChildren(); editor.replaceChildren(); secretsBox.replaceChildren();
  }
  function dispose() {
    if (disposed) return;
    disposed = true; loadEpoch++; actionEpoch++; loading = false; acting = false; switching = false;
    clearForm(); keys.dispose(); workingAccounts.dispose(); integrations = {}; scrub(node);
  }
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || identity !== ctx.session.user?.userId || operator !== ctx.session.operator || (!operator && !identity)) { dispose(); return false; }
    return true;
  }
  const busy = () => loading || acting || switching || !!form?.isBusy() || !!dingtalk?.isBusy() || keys.isBusy() || workingAccounts.isBusy();
  function guard(epoch: number) {
    ctx.guard();
    if (!current() || operator || epoch !== editorEpoch) throw new DOMException("页面已失效", "AbortError");
  }
  function renderIdentity() {
    const name = operator ? "平台操作者" : ctx.session.user?.displayName || ctx.session.user?.username || "当前账号";
    const avatar = el("span", "avatar", Array.from(name)[0] ?? ""), title = el("div", "panel-title"), body = el("div", "account-identity-copy");
    title.append(el("h2", "", name));
    body.append(note("当前模式：" + (operator ? "平台模式" : "个人账号")));
    if (operator) body.append(note("平台模式不能管理个人授权，请退出平台模式后使用个人账号登录"));
    else body.append(note("用户名：" + (ctx.session.user?.username || "") + " · 账号 ID：" + identity));
    const copy = el("div", "grow"); copy.append(title, body);
    scrub(identityPanel); identityPanel.replaceChildren(avatar, copy);
  }
  async function leaveForm() {
    try { return !form || await form.beforeLeave(); }
    catch (error) {
      // The host rejects a pending dialog after session reset. A dead page has
      // no draft left to protect and must not leak that rejection to navigation.
      if (!current()) return true;
      throw error;
    }
  }
  async function transition(next: () => void | Promise<void>) {
    if (!current() || operator || busy()) return;
    switching = true; const ticket = ++actionEpoch;
    try {
      if (!await leaveForm()) return;
      if (!current() || ticket !== actionEpoch) return;
      clearForm(); await next();
    } finally { switching = false; }
  }
  async function write(body: RecordValue, epoch: number, impact: string) {
    guard(epoch); dingtalk?.clearCommand();
    if (locked) throw new ApiError(0, "reload_required", "上次操作结果未确认，请先重新读取；不会自动重发。");
    const answer = await ctx.dialogs.ask("确认设置操作", impact, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel");
    guard(epoch);
    if (answer !== "yes") throw new ApiError(0, "cancelled", "已取消，输入的密钥已清空。");
    try { return await ctx.request("/integrations", { method: "PATCH", body }); }
    catch {
      if (current()) { locked = true; message.textContent = "操作结果未确认，请重新读取并核对；不会自动重发。"; }
      throw new Error("操作未确认");
    }
  }
  async function load(renderPage = true) {
    if (!current() || operator) return;
    const ticket = ++loadEpoch; loading = true; renderIdentity();
    try {
      const data = record(await ctx.request("/integrations"));
      if (!current() || ticket !== loadEpoch) return;
      // Keep only the safe DTO; returned credentials or authenticated URLs
      // must never become retained state, form defaults or error copy.
      const address = string(data.qcaEndpoint);
      integrations = { qcaEndpoint: validQca(address) ? address : "", qcaTokenConfigured: data.qcaTokenConfigured === true, exaApiKeyConfigured: data.exaApiKeyConfigured === true, braveApiKeyConfigured: data.braveApiKeyConfigured === true };
      locked = false; message.textContent = "";
      if (renderPage) render();
    } catch {
      if (current() && ticket === loadEpoch) { locked = true; message.textContent = "个人集成读取失败，请重新读取。"; }
      throw new Error("读取失败");
    } finally { if (ticket === loadEpoch) loading = false; }
  }
  /** Keep the advanced section open while the integration form holds a draft or an error. */
  function openAdvanced() { if (current()) advanced.open = true; }
  advanced.addEventListener("input", () => { if (form?.isDirty()) openAdvanced(); });
  function integrationForm() {
    const epoch = editorEpoch; let completed = false;
    // A completed save may replace the form and start a binding reread without
    // cancelling the original Save-and-leave transaction.
    form = createFeatureForm({ ...ctx, isCurrent: () => current() && (completed || (!dingtalk?.isBusy() && !keys.isBusy() && !workingAccounts.isBusy() && epoch === editorEpoch)), guard: () => guard(epoch) }, {
      id: "integrations", title: "个人集成", autoScroll: false, onError: openAdvanced, fields: [
        { key: "qcaEndpoint", label: "QCA HTTPS 地址", kind: "url", hint: "仅 HTTPS，不能含用户名、密码、查询参数或片段。空白会清除地址。" },
        ...secrets.map(([key, label]) => ({ key, label, kind: "password" as const, hint: (integrations[key + "Configured"] ? "已配置" : "未配置") + "；留空保留，填入新值替换。" })),
      ], initial: { qcaEndpoint: string(integrations.qcaEndpoint) }, validate(values) {
        if (!validQca(text(values, "qcaEndpoint"))) return "QCA 地址必须使用 HTTPS，且不能包含认证信息、查询参数或片段。";
        return text(values, "qcaEndpoint").length > 2000 || secrets.some(([key]) => String(values[key]).length > 8192) ? "地址或凭据超过长度限制。" : null;
      }, async submit(values) {
        const body: RecordValue = { qcaEndpoint: text(values, "qcaEndpoint") };
        for (const [key] of secrets) if (String(values[key]).trim()) body[key] = String(values[key]);
        await write(body, epoch, "保存当前帐号的个人集成？后台会重新连接，可能中断正在执行的任务。");
      }, async onSaved() {
        await load(false); if (!current() || epoch !== editorEpoch) return;
        completed = true; clearForm(); render();
      },
    });
    editor.append(form.node);
  }
  async function clearSecret(key: typeof secrets[number][0], label: string) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write({ [key]: "" }, epoch, `确认清除当前帐号的 ${label}？后台会重新连接，可能中断任务。`);
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) {
        if (current()) { message.textContent = error instanceof ApiError ? error.message : "清除结果未确认，请重新读取。"; render(); }
      } finally { acting = false; }
    });
  }
  function render() {
    if (!current() || operator) return;
    content.replaceChildren(); secretsBox.replaceChildren();
    if (!dingtalk) {
      dingtalk = createDingtalkBinding({ ...ctx, isCurrent: current }, () => !loading && !acting && !switching && !form?.isBusy() && !keys.isBusy() && !workingAccounts.isBusy());
      void dingtalk.refresh();
    }
    content.append(dingtalk.node); secretsBox.append(note("仅当前帐号使用，不继承平台凭据。保存后后台会重新连接，可能中断正在执行的任务。"));
    const actions = el("div", "table-toolbar"), epoch = editorEpoch;
    for (const [key, label] of secrets) actions.append(button("清除 " + label, () => { if (current() && epoch === editorEpoch) void clearSecret(key, label); }));
    secretsBox.append(actions); if (!form) integrationForm();
  }
  async function refresh() {
    await transition(async () => { await Promise.allSettled([load(), keys.refresh(), workingAccounts.refresh()]); });
  }
  renderIdentity();
  if (!operator) {
    const actions = el("div", "buttons"); actions.append(button("重新读取", () => { void refresh(); }), button("回到任务", () => { if (current()) ctx.navigate("#tasks"); })); header.append(actions);
  }
  return {
    node, refresh, dispose, isBusy: () => current() && busy(), isDirty: () => current() && !!form?.isDirty(),
    async beforeLeave() {
      if (!current()) return true; if (busy()) return false;
      switching = true; const ticket = ++actionEpoch;
      try {
        const allowed = await leaveForm();
        if (!current()) return true; if (!allowed || ticket !== actionEpoch) return false;
        await keys.beforeLeave(); clearForm(); return true;
      } finally { switching = false; }
    },
  };
}
