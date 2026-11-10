import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll, select, field } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormValues } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";
import { openKnowledgeProvisionEditor, removeKnowledgeProvision, renderKnowledgeProvisions, requireKnowledgeRevision, type KnowledgeGroup, type KnowledgeProvision, type KnowledgeUser } from "../knowledge/provision-editor.ts";

type Provider = { providerId: string; label: string; baseUrl: string; apiFormat: string; apiKeyConfigured: boolean; models: string[]; sharedModels: string[] };
type Knowledge = KnowledgeProvision;
type User = KnowledgeUser;
type Group = KnowledgeGroup;
type Channel = { key: string; displayName: string; clientId: string; robotCode: string; clientSecretConfigured: boolean };
const formats: Array<[string, string]> = [["openai", "OpenAI 兼容"], ["openai-responses", "OpenAI Responses"], ["anthropic", "Anthropic"]];
const text = (v: FormValues, key: string) => String(v[key] ?? "").trim();
const models = (v: FormValues) => [...new Set(text(v, "models").split(/\r?\n/u).map(s => s.trim()).filter(Boolean))];

export function createProvisionsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), list = el("div"), editor = el("div"), message = status();
  node.dataset.design = "v2";
  let disposed = false, loading = false, acting = false, switching = false, loaded = false, locked = false;
  let loadEpoch = 0, actionEpoch = 0, editorEpoch = 0, revision = 0;
  let modelSync: {state:string;desiredRevision:string;appliedRevision:string|null;processAdoption?:{state:string}} | undefined;
  let defaultModel: { providerId: string; model: string } | null = null;
  const managed = () => !!modelSync && modelSync.state !== "unmanaged";
  let providers: Provider[] = [], channels: Channel[] = [], knowledge: Knowledge[] = [], users: User[] = [], groups: Group[] = [], form: ReturnType<typeof createFeatureForm> | undefined;
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  function dispose() { disposed = true; loadEpoch++; actionEpoch++; clearForm(); providers = []; channels = []; knowledge = []; users = []; groups = []; node.replaceChildren(); }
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
      const value = await ctx.request("/provisions") as { revision: unknown; providers: Provider[]; channels: Channel[]; knowledge?: Knowledge[]; defaultModel?: { providerId: string; model: string } | null; modelSync?: {state:string;desiredRevision:string;appliedRevision:string|null;processAdoption?:{state:string}} };
      if (!current() || ticket !== loadEpoch) return;
      if (!Array.isArray(value.providers) || !Array.isArray(value.channels)) throw new Error("Invalid response");
      const entries = Array.isArray(value.knowledge) ? value.knowledge : [];
      let names: [unknown, unknown] = [[], []];
      // Names are display-only; a failed lookup falls back to raw identifiers.
      if (entries.length) { try { names = await Promise.all([ctx.request("/users"), ctx.request("/groups")]); } catch { /* ids are shown instead */ } if (!current() || ticket !== loadEpoch) return; }
      users = (Array.isArray(names[0]) ? names[0] : []) as User[]; groups = (Array.isArray(names[1]) ? names[1] : []) as Group[];
      knowledge = entries.map(k => ({
        knowledgeId: k.knowledgeId, label: k.label,
        ...(Object.prototype.hasOwnProperty.call(k, "source") ? { source: k.source } : {}),
        ...(Object.prototype.hasOwnProperty.call(k, "sourceAccountId") ? { sourceAccountId: k.sourceAccountId } : {}),
        kbIds: [...k.kbIds], groupIds: [...k.groupIds], distributedAccounts: k.distributedAccounts ?? 0,
        ...(k.distribution ? { distribution: { ...k.distribution } } : {}),
      }));
      revision = requireKnowledgeRevision(value.revision); modelSync = value.modelSync;
      defaultModel = value.defaultModel ?? null;
      providers = value.providers.map(p => ({ providerId: p.providerId, label: p.label, baseUrl: p.baseUrl, apiFormat: p.apiFormat, apiKeyConfigured: p.apiKeyConfigured, models: [...p.models], sharedModels: [...p.sharedModels] }));
      channels = value.channels.map(c => ({ key: c.key, displayName: c.displayName, clientId: c.clientId, robotCode: c.robotCode, clientSecretConfigured: c.clientSecretConfigured }));
      loaded = true; locked = false; message.textContent = ""; render();
    } catch (error) {
      if (current() && ticket === loadEpoch) {
        locked = true;
        message.textContent = error instanceof ApiError && error.code === "invalid_revision" ? error.message : "平台分发读取失败，请重新读取。";
      }
      throw new Error("读取失败");
    }
    finally { if (ticket === loadEpoch) loading = false; }
  }
  async function confirm(message: string) { return await ctx.dialogs.ask("确认平台分发变更", message, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel") === "yes"; }
  async function write(path: string, body: object, impact: string, epoch: number, method: "POST" | "PUT" = "POST") {
    guard(epoch);
    if (locked) throw new ApiError(0, "reload_required", "上次操作结果未确认，请先重新读取；不会自动重发。");
    if (!await confirm(impact)) throw new ApiError(0, "cancelled", "已取消，输入的密钥已清空。");
    guard(epoch);
    try { return await ctx.request(path, { method, body }); }
    catch (error) {
      if(error instanceof ApiError && error.code==="platform_model_in_use") {
        if(current()) message.textContent=error.message;
        throw error;
      }
      const status = (error as { status?: unknown } | null)?.status;
      if (typeof status === "number" && status >= 400 && status < 500) {
        if (status === 409 && current()) { locked = true; message.textContent = "版本冲突；草稿已保留，请读取并审阅最新状态。"; }
        throw error;
      }
      if (current()) { locked = true; message.textContent = "操作结果未确认，请重新读取核对；不会自动重发。"; } throw new Error("操作未确认");
    }
  }
  function open(definition: FeatureFormDefinition): ReturnType<typeof createFeatureForm> {
    const epoch = editorEpoch; let completed = false;
    // Completion can replace the editor without cancelling save-and-leave.
    const created = createFeatureForm({ ...ctx, isCurrent: () => current() && (completed || epoch === editorEpoch), guard: () => guard(epoch) }, { ...definition, async onSaved() { await load(); if (current() && epoch === editorEpoch) { completed = true; clearForm(); } } });
    form = created; editor.append(created.node); return created;
  }
  function openExisting(kind: "provider" | "share" | "channel" | "knowledge", id: string) {
    // Resolve only after save-and-leave has refreshed the current snapshot.
    void transition(() => {
      if (locked) { message.textContent = "当前分发状态未确认，请重新读取后再打开编辑器。"; return; }
      if (kind === "knowledge") {
        const item = knowledge.find(entry => entry.knowledgeId === id);
        if (!item) { message.textContent = "知识库供给 " + id + " 已不存在，请重新读取。"; return; }
        return knowledgeForm(item);
      }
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
    const epoch = editorEpoch, expectedRevision = revision;
    open({ id: "provision-share", title: "模型授权 · " + p.label,
      sections: { models: { title: "允许账号使用的模型", hint: "勾选即授权，取消勾选即收回。连接配置在设置页维护。", filterable: true } },
      fields: p.models.map((m, i) => ({ key: "model" + i, label: m, kind: "checkbox", section: "models" })), initial: Object.fromEntries(p.models.map((m, i) => ["model" + i, p.sharedModels.includes(m)])), async submit(v) {
      const selected = p.models.filter((_m, i) => v["model" + i] === true);
      await write("/provisions/providers/" + encodeURIComponent(p.providerId) + "/share", { models: selected, ...(managed() ? { revision: expectedRevision } : {}) }, `调整 ${p.providerId} 的模型授权为：${selected.join("、") || "无（收回全部授权）"}？账号将只能使用勾选的模型，取消勾选即收回。`, epoch);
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
  /** Opens the shared platform/account knowledge editor. Source changes stay inside the shared implementation. */
  async function knowledgeForm(k?: Knowledge) {
    const epoch = editorEpoch; switching = true;
    try {
      let accounts: User[], available: Group[];
      try { [accounts, available] = (await Promise.all([ctx.request("/users"), ctx.request("/groups")])) as [User[], Group[]]; }
      catch { if (current() && epoch === editorEpoch) message.textContent = "用户或用户组读取失败，请重新读取。"; return; }
      if (!current() || epoch !== editorEpoch) return;
      if (!Array.isArray(accounts) || !Array.isArray(available)) { message.textContent = "用户或用户组读取失败，请重新读取。"; return; }
      users = accounts; groups = available;
      await openKnowledgeProvisionEditor(ctx, {
        get epoch() { return editorEpoch; }, users, groups,
        revision: () => revision, find: id => knowledge.find(entry => entry.knowledgeId === id),
        guard: value => guard(value), clear: clearForm, setLoading: value => { switching = value; },
        open, reload: load,
        write: (path, body, impact, value, method) => write(path, body, impact, value, method),
      }, k);
    } finally { if (current() && epoch === editorEpoch) switching = false; }
  }
  async function remove(kind: "providers" | "channels" | "knowledge", id: string) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        if (kind === "knowledge") await removeKnowledgeProvision(write, revision, id, epoch);
        else await write(`/provisions/${kind}/${encodeURIComponent(id)}/delete`, {}, `删除平台${kind === "providers" ? "供应商" : "渠道"} ${id}？账户侧同名凭据也会移除，相关访问将中断。`, epoch);
        if (current() && epoch === editorEpoch) await load();
      }
      catch (error) { if (current()) message.textContent = error instanceof ApiError ? error.message : "删除结果未确认，请重新读取。"; }
      finally { acting = false; }
    });
  }
  function render() {
    list.replaceChildren();
    connectionAction.textContent = managed() ? "模型连接" : "添加平台供应商";
    const providersPanel = el("section", "panel"), providersTitle = el("div", "panel-title");
    providersTitle.append(el("h2", "", managed() ? "模型授权" : "平台供应商"), el("span", "", managed() ? "只管理账号能否使用这些模型。" : "修订 " + revision + "；密钥仅显示配置状态。")); providersPanel.append(providersTitle);
    if(modelSync && modelSync.state!=="unmanaged") providersPanel.append(note(modelSync.state==="applied" && modelSync.appliedRevision===modelSync.desiredRevision ? (modelSync.processAdoption?.state==="verified"?"模型配置已生效":"模型配置已发布，正在核对服务读取状态。") : "模型配置尚未生效，请重新读取核对。"));
    const table = el("table", managed() ? "agents-table fluid supply-model-grants" : "agents-table fluid"), head = el("tr"); for (const label of managed() ? ["供应商", "授权状态", "操作"] : ["供应商", "地址 / 格式", "凭据", "模型 / 分享", "操作"]) head.append(el("th", "", label)); table.append(head);
    for (const p of providers) {
      const id = p.providerId;
      if (managed()) {
        const row = el("tr"), name = el("td"), state = el("td"), actions = el("td");
        name.append(el("strong", "", p.label), note(p.providerId, "mono"));
        state.append(el("span", "provider-badge " + (p.sharedModels.length ? "ready" : ""), p.sharedModels.length ? `已授权 ${p.sharedModels.length} / ${p.models.length} 个模型` : "未授权"));
        const manage = button("管理授权", () => openExisting("share", id)); manage.setAttribute("aria-label", "管理授权 " + p.label); actions.append(manage);
        row.append(name, state, actions); table.append(row); continue;
      }
      const row = el("tr"), actions = el("td"); actions.append(button("编辑平台供应商 " + id, () => openExisting("provider", id)), button("授权分享 " + id, () => openExisting("share", id)), button("删除平台供应商 " + id, () => { void remove("providers", id); }));
      row.append(el("td", "", p.label + " · " + p.providerId), el("td", "mono", p.baseUrl + " · " + p.apiFormat), el("td", "", p.apiKeyConfigured ? "API Key 已配置" : "未配置 API Key"), el("td", "", "登记：" + (p.models.join("、") || "无") + "；分享：" + (p.sharedModels.join("、") || "无")), actions); table.append(row);
    }
    providersPanel.append(tableScroll(table)); if (!providers.length) providersPanel.append(note("尚无平台供应商。"));
    if (managed()) {
      const choices: Array<[string, string]> = [["", "不指定默认模型"]];
      for (const p of providers) for (const model of p.sharedModels) choices.push([JSON.stringify([p.providerId, model]), p.label + " / " + model]);
      const picker = select("supply-default-model", choices, defaultModel ? JSON.stringify([defaultModel.providerId, defaultModel.model]) : "");
      const defaults = el("div", "supply-default-model");
      defaults.append(field("默认模型", picker, "新建 Agent 未指定模型时使用；只能选择已授权模型。"), button("保存默认模型", () => { void transition(async () => {
        const epoch = editorEpoch, expectedRevision = revision; acting = true;
        try {
          const choice: string[] = picker.value ? JSON.parse(picker.value) : [];
          await write("/provisions/default-model", { revision: expectedRevision, ...(choice.length ? { providerId: choice[0], model: choice[1] } : {}) }, "确认调整默认模型？", epoch);
          guard(epoch); await load();
        } catch (error) { if (current()) message.textContent = error instanceof ApiError ? error.message : "默认模型保存未确认，请重新读取。"; }
        finally { acting = false; }
      }); })); providersPanel.append(defaults);
    }
    const channelsPanel = el("section", "panel"), channelsTitle = el("div", "panel-title");
    channelsTitle.append(el("h2", "", "平台钉钉渠道")); channelsPanel.append(channelsTitle);
    const channelsTable = el("table", "agents-table fluid"), titles = el("tr"); for (const label of ["渠道", "Client ID / Robot Code", "凭据", "操作"]) titles.append(el("th", "", label)); channelsTable.append(titles);
    for (const c of channels) {
      const key = c.key;
      const row = el("tr"), actions = el("td"); actions.append(button("编辑平台渠道 " + key, () => openExisting("channel", key)), button("删除平台渠道 " + key, () => { void remove("channels", key); }));
      row.append(el("td", "", c.displayName + " · " + c.key), el("td", "mono", c.clientId + " · " + c.robotCode), el("td", "", c.clientSecretConfigured ? "Secret 已配置" : "Secret 未配置"), actions); channelsTable.append(row);
    }
    channelsPanel.append(tableScroll(channelsTable)); if (!channels.length) channelsPanel.append(note("尚无平台渠道。"));
    const knowledgePanel = renderKnowledgeProvisions({ knowledge, users, groups, edit: id => openExisting("knowledge", id), remove: id => { void remove("knowledge", id); } });
    list.append(providersPanel, channelsPanel, knowledgePanel);
  }
  async function refresh() { if (!current()) return; await transition(async () => { try { await load(); } catch { /* Read failure is shown locally. */ } }); }
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "平台分发"));
  titleWrap.append(titleLine, note("选择允许账号使用的模型，管理渠道与知识库供给。"));
  header.append(titleWrap);
  const connectionAction = button("添加平台供应商", () => {
    if (!loaded || busy()) return;
    if (managed()) { void transition(() => ctx.navigate("#config")); } else void transition(() => providerForm());
  });
  if (ctx.session.operator) {
    const headActions = el("div", "buttons");
    headActions.append(button("重新读取", () => { void refresh(); }), connectionAction, button("添加平台渠道", () => { if (loaded) void transition(() => channelForm()); }), button("新增知识库供给", () => { if (loaded) void transition(() => knowledgeForm()); }));
    header.append(headActions);
    node.append(header, message, list, editor);
  } else node.append(header, note("仅平台操作者可管理平台分发。"));
  return { node, isBusy: busy, isDirty: () => !!form?.isDirty(), refresh,
    async beforeLeave() { if (!ctx.isCurrent() || disposed) return true; if (busy()) return false; if (form && !await form.beforeLeave()) return false; actionEpoch++; clearForm(); return true; },
    dispose,
  };
}
