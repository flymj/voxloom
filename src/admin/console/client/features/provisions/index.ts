import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormValues } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";

type Provider = { providerId: string; label: string; baseUrl: string; apiFormat: string; apiKeyConfigured: boolean; models: string[]; sharedModels: string[] };
type Channel = { key: string; displayName: string; clientId: string; robotCode: string; clientSecretConfigured: boolean };
const formats: Array<[string, string]> = [["openai", "OpenAI 兼容"], ["openai-responses", "OpenAI Responses"], ["anthropic", "Anthropic"]];
const text = (v: FormValues, key: string) => String(v[key] ?? "").trim();
const models = (v: FormValues) => [...new Set(text(v, "models").split(/\r?\n/u).map(s => s.trim()).filter(Boolean))];

export function createProvisionsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), list = el("div"), editor = el("div"), message = status();
  node.dataset.design = "v2";
  let disposed = false, loading = false, acting = false, switching = false, loaded = false, locked = false;
  let loadEpoch = 0, actionEpoch = 0, editorEpoch = 0, revision = 0;
  let providers: Provider[] = [], channels: Channel[] = [], form: ReturnType<typeof createFeatureForm> | undefined;
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  function dispose() { disposed = true; loadEpoch++; actionEpoch++; clearForm(); providers = []; channels = []; node.replaceChildren(); }
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || operator !== ctx.session.operator || identity !== ctx.session.user?.userId) { dispose(); return false; }
    return operator;
  }
  const busy = () => loading || acting || switching || !!form?.isBusy();
  function clearForm() { editorEpoch++; form?.dispose(); form = undefined; editor.replaceChildren(); }
  function guard(epoch?: number) { ctx.guard(); if (!current() || (epoch !== undefined && epoch !== editorEpoch)) throw new DOMException("页面已失效", "AbortError"); }
  async function transition(next: () => void | Promise<void>) {
    if (!current() || busy()) return;
    switching = true; const ticket = ++actionEpoch;
    try { if (form && !await form.beforeLeave()) return; if (!current() || ticket !== actionEpoch) return; clearForm(); await next(); }
    finally { switching = false; }
  }
  async function load() {
    if (!current()) return; const ticket = ++loadEpoch; loading = true;
    try {
      const value = await ctx.request("/provisions") as { revision: number; providers: Provider[]; channels: Channel[] };
      if (!current() || ticket !== loadEpoch) return;
      if (!Array.isArray(value.providers) || !Array.isArray(value.channels)) throw new Error("Invalid response");
      revision = value.revision;
      providers = value.providers.map(p => ({ providerId: p.providerId, label: p.label, baseUrl: p.baseUrl, apiFormat: p.apiFormat, apiKeyConfigured: p.apiKeyConfigured, models: [...p.models], sharedModels: [...p.sharedModels] }));
      channels = value.channels.map(c => ({ key: c.key, displayName: c.displayName, clientId: c.clientId, robotCode: c.robotCode, clientSecretConfigured: c.clientSecretConfigured }));
      loaded = true; locked = false; message.textContent = ""; render();
    } catch { if (current() && ticket === loadEpoch) { locked = true; message.textContent = "平台分发读取失败，请重新读取。"; } throw new Error("读取失败"); }
    finally { if (ticket === loadEpoch) loading = false; }
  }
  async function confirm(message: string) { return await ctx.dialogs.ask("确认平台分发变更", message, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel") === "yes"; }
  async function write(path: string, body: object, impact: string, epoch: number) {
    guard(epoch);
    if (locked) throw new ApiError(0, "reload_required", "上次操作结果未确认，请先重新读取；不会自动重发。");
    if (!await confirm(impact)) throw new ApiError(0, "cancelled", "已取消，输入的密钥已清空。");
    guard(epoch);
    try { return await ctx.request(path, { method: "POST", body }); }
    catch { if (current()) { locked = true; message.textContent = "操作结果未确认，请重新读取核对；不会自动重发。"; } throw new Error("操作未确认"); }
  }
  function open(definition: FeatureFormDefinition) {
    const epoch = editorEpoch; let completed = false;
    // Completion can replace the editor without cancelling save-and-leave.
    form = createFeatureForm({ ...ctx, isCurrent: () => current() && (completed || epoch === editorEpoch), guard: () => guard(epoch) }, { ...definition, async onSaved() { await load(); if (current() && epoch === editorEpoch) { completed = true; clearForm(); } } });
    editor.append(form.node);
  }
  function openExisting(kind: "provider" | "share" | "channel", id: string) {
    // Resolve only after save-and-leave has refreshed the current snapshot.
    void transition(() => {
      if (locked) { message.textContent = "当前分发状态未确认，请重新读取后再打开编辑器。"; return; }
      if (kind === "channel") {
        const item = channels.find(channel => channel.key === id);
        if (!item) { message.textContent = "平台渠道 " + id + " 已不存在，请重新读取。"; return; }
        channelForm(item);
      } else {
        const item = providers.find(provider => provider.providerId === id);
        if (!item) { message.textContent = "平台供应商 " + id + " 已不存在，请重新读取。"; return; }
        if (kind === "share") shareForm(item); else providerForm(item);
      }
    });
  }
  function providerForm(p?: Provider) {
    const epoch = editorEpoch;
    open({ id: "provision-provider", title: p ? "编辑平台供应商 · " + p.providerId : "添加平台供应商", fields: [
      { key: "providerId", label: "供应商 ID", required: true, disabled: !!p, hint: "平台根配置，不用于保存个人帐号凭据。" },
      { key: "label", label: "名称", required: true },
      { key: "baseUrl", label: "上游地址", required: true, kind: "url" },
      { key: "apiFormat", label: "API 格式", kind: "select", options: formats, required: true },
      { key: "apiKey", label: "API Key", kind: "password", hint: (p?.apiKeyConfigured ? "已配置" : "未配置") + "；空白保留已有凭据，新建可不填。" },
      { key: "models", label: "登记模型（每行一个）", kind: "textarea", hint: "名称中的中文或英文逗号原样保留。" + (p ? "保持现有分享子集；移除已分享模型前，请先调整分享。" : "新建默认全部分享给账户租户，可取消勾选。") },
      ...(!p ? [{ key: "shareAll", label: "默认全部分享登记模型", kind: "checkbox" as const }] : []),
    ], initial: { providerId: p?.providerId ?? "", label: p?.label ?? "", baseUrl: p?.baseUrl ?? "", apiFormat: p?.apiFormat ?? "openai", models: p?.models.join("\n") ?? "", shareAll: true }, validate(v) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(text(v, "providerId"))) return "供应商 ID 须为 1–128 位字母、数字、点、下划线或连字符。";
      if (text(v, "label").length > 200 || text(v, "baseUrl").length > 2000 || String(v.apiKey).length > 4096) return "名称、地址或密钥过长。";
      if (!formats.some(([id]) => id === v.apiFormat)) return "请选择有效 API 格式。";
      const entries = models(v); if (entries.length > 128 || entries.some(s => s.length > 200)) return "最多登记 128 个模型，每个名称不超过 200 字符。";
      if (p?.sharedModels.some(m => !entries.includes(m))) return "请先调整分享，再移除已分享的登记模型。";
      return null;
    }, async submit(v) {
      const id = p?.providerId ?? text(v, "providerId");
      // Same-ID updates must not silently broaden an existing sharing subset.
      const existing = providers.find(item => item.providerId === id);
      if (!p && existing) throw new ApiError(0, "existing", "该供应商已存在，请从列表编辑并保留原分享范围。");
      const body = { providerId: id, label: text(v, "label"), baseUrl: text(v, "baseUrl"), apiFormat: text(v, "apiFormat"), models: models(v), ...(String(v.apiKey).trim() ? { apiKey: String(v.apiKey) } : {}), ...(!p ? { sharedModels: v.shareAll ? models(v) : [] } : {}) };
      await write("/provisions/providers", body, `保存平台供应商 ${id}？将影响账户租户的模型访问。${p ? "保留现有分享子集。" : v.shareAll ? "登记模型将全部分享。" : "不分享登记模型。"}上游地址和密钥不会下发给租户。`, epoch);
    } });
  }
  function shareForm(p: Provider) {
    const epoch = editorEpoch;
    open({ id: "provision-share", title: "授权分享 · " + p.providerId, fields: p.models.map((m, i) => ({ key: "model" + i, label: m, kind: "checkbox" })), initial: Object.fromEntries(p.models.map((m, i) => ["model" + i, p.sharedModels.includes(m)])), async submit(v) {
      const selected = p.models.filter((_m, i) => v["model" + i] === true);
      await write("/provisions/providers/" + encodeURIComponent(p.providerId) + "/share", { models: selected }, `调整 ${p.providerId} 的授权分享为：${selected.join("、") || "无（收回全部分享）"}？账户租户将只能使用勾选的模型，取消勾选即收回。`, epoch);
    } });
    if (!p.models.length) editor.append(note("尚无登记模型；保存可收回全部分享。"));
  }
  function channelForm(c?: Channel) {
    const epoch = editorEpoch;
    open({ id: "provision-channel", title: c ? "编辑平台渠道 · " + c.key : "添加平台渠道", fields: [
      { key: "key", label: "渠道 Key", required: true, disabled: !!c }, { key: "displayName", label: "名称", required: true },
      { key: "clientId", label: "Client ID", required: true }, { key: "robotCode", label: "Robot Code", required: true },
      { key: "clientSecret", label: "Client Secret", kind: "password", required: !c, hint: (c?.clientSecretConfigured ? "已配置" : "未配置") + (c ? "；留空保持已有凭据。" : "；新建必须填写。") },
    ], initial: { key: c?.key ?? "", displayName: c?.displayName ?? "", clientId: c?.clientId ?? "", robotCode: c?.robotCode ?? "" }, validate(v) {
      if (text(v, "key").length > 128 || text(v, "displayName").length > 200 || text(v, "clientId").length > 500 || text(v, "robotCode").length > 500 || String(v.clientSecret).length > 4096) return "渠道标识、名称或凭据超过长度限制。";
      if (!c && channels.some(item => item.key === text(v, "key"))) return "该渠道已存在，请从列表编辑。";
      return null;
    }, async submit(v) {
      const key = c?.key ?? text(v, "key");
      await write("/provisions/channels", { key, displayName: text(v, "displayName"), clientId: text(v, "clientId"), robotCode: text(v, "robotCode"), ...(String(v.clientSecret).trim() ? { clientSecret: String(v.clientSecret) } : {}) }, `保存平台钉钉渠道 ${key}？凭据会按同 Key 分发到账户租户并影响其连接。不要填入私有帐号凭据。`, epoch);
    } });
  }
  async function remove(kind: "providers" | "channels", id: string) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try { await write(`/provisions/${kind}/${encodeURIComponent(id)}/delete`, {}, `删除平台${kind === "providers" ? "供应商" : "渠道"} ${id}？账户侧同名凭据也会移除，相关访问将中断。`, epoch); if (current() && epoch === editorEpoch) await load(); }
      catch (error) { if (current()) message.textContent = error instanceof ApiError ? error.message : "删除结果未确认，请重新读取。"; }
      finally { acting = false; }
    });
  }
  function render() {
    list.replaceChildren();
    const providersPanel = el("section", "panel"), providersTitle = el("div", "panel-title");
    providersTitle.append(el("h2", "", "平台供应商"), el("span", "", "修订 " + revision + "；密钥仅显示配置状态。")); providersPanel.append(providersTitle);
    const table = el("table", "agents-table fluid"), head = el("tr"); for (const label of ["供应商", "地址 / 格式", "凭据", "模型 / 分享", "操作"]) head.append(el("th", "", label)); table.append(head);
    for (const p of providers) {
      const id = p.providerId;
      const row = el("tr"), actions = el("td"); actions.append(button("编辑平台供应商 " + id, () => openExisting("provider", id)), button("授权分享 " + id, () => openExisting("share", id)), button("删除平台供应商 " + id, () => { void remove("providers", id); }));
      row.append(el("td", "", p.label + " · " + p.providerId), el("td", "mono", p.baseUrl + " · " + p.apiFormat), el("td", "", p.apiKeyConfigured ? "API Key 已配置" : "未配置 API Key"), el("td", "", "登记：" + (p.models.join("、") || "无") + "；分享：" + (p.sharedModels.join("、") || "无")), actions); table.append(row);
    }
    providersPanel.append(tableScroll(table)); if (!providers.length) providersPanel.append(note("尚无平台供应商。"));
    const channelsPanel = el("section", "panel"), channelsTitle = el("div", "panel-title");
    channelsTitle.append(el("h2", "", "平台钉钉渠道")); channelsPanel.append(channelsTitle);
    const channelsTable = el("table", "agents-table fluid"), titles = el("tr"); for (const label of ["渠道", "Client ID / Robot Code", "凭据", "操作"]) titles.append(el("th", "", label)); channelsTable.append(titles);
    for (const c of channels) {
      const key = c.key;
      const row = el("tr"), actions = el("td"); actions.append(button("编辑平台渠道 " + key, () => openExisting("channel", key)), button("删除平台渠道 " + key, () => { void remove("channels", key); }));
      row.append(el("td", "", c.displayName + " · " + c.key), el("td", "mono", c.clientId + " · " + c.robotCode), el("td", "", c.clientSecretConfigured ? "Secret 已配置" : "Secret 未配置"), actions); channelsTable.append(row);
    }
    channelsPanel.append(tableScroll(channelsTable)); if (!channels.length) channelsPanel.append(note("尚无平台渠道。"));
    list.append(providersPanel, channelsPanel);
  }
  async function refresh() { if (!current()) return; await transition(async () => { try { await load(); } catch { /* Read failure is shown locally. */ } }); }
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "平台分发"));
  titleWrap.append(titleLine, note("平台级模型与钉钉渠道分发；仅授权分享的模型可供账户租户通过平台代理使用。个人凭据请在个人设置维护。"));
  header.append(titleWrap);
  if (ctx.session.operator) {
    const headActions = el("div", "buttons");
    headActions.append(button("重新读取", () => { void refresh(); }), button("添加平台供应商", () => { if (loaded) void transition(() => providerForm()); }, "button primary"), button("添加平台渠道", () => { if (loaded) void transition(() => channelForm()); }));
    header.append(headActions);
    node.append(header, message, list, editor);
  } else node.append(header, note("仅平台操作者可管理平台分发。"));
  return { node, isBusy: busy, isDirty: () => !!form?.isDirty(), refresh,
    async beforeLeave() { if (!ctx.isCurrent() || disposed) return true; if (busy()) return false; if (form && !await form.beforeLeave()) return false; actionEpoch++; clearForm(); return true; },
    dispose,
  };
}
