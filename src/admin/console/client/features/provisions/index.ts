import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll, select, field } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormValues } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";

type Provider = { providerId: string; label: string; baseUrl: string; apiFormat: string; apiKeyConfigured: boolean; models: string[]; sharedModels: string[] };
type Knowledge = { knowledgeId: string; label: string; sourceAccountId: string; kbIds: string[]; groupIds: string[]; distributedAccounts: number };
type User = { userId: string; username: string; displayName?: string; enabled: boolean };
type Group = { groupId: string; name: string };
type CatalogKb = { kbId: string; name: string; queryable: boolean; docs: number };
type KnowledgeSeed = { knowledgeId: string; label: string; sourceAccountId: string; kbIds: string[]; groupIds: string[] };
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
      const value = await ctx.request("/provisions") as { revision: number; providers: Provider[]; channels: Channel[]; knowledge?: Knowledge[]; defaultModel?: { providerId: string; model: string } | null; modelSync?: {state:string;desiredRevision:string;appliedRevision:string|null;processAdoption?:{state:string}} };
      if (!current() || ticket !== loadEpoch) return;
      if (!Array.isArray(value.providers) || !Array.isArray(value.channels)) throw new Error("Invalid response");
      const entries = Array.isArray(value.knowledge) ? value.knowledge : [];
      let names: [unknown, unknown] = [[], []];
      // Names are display-only; a failed lookup falls back to raw identifiers.
      if (entries.length) { try { names = await Promise.all([ctx.request("/users"), ctx.request("/groups")]); } catch { /* ids are shown instead */ } if (!current() || ticket !== loadEpoch) return; }
      users = (Array.isArray(names[0]) ? names[0] : []) as User[]; groups = (Array.isArray(names[1]) ? names[1] : []) as Group[];
      knowledge = entries.map(k => ({ knowledgeId: k.knowledgeId, label: k.label, sourceAccountId: k.sourceAccountId, kbIds: [...k.kbIds], groupIds: [...k.groupIds], distributedAccounts: k.distributedAccounts ?? 0 }));
      revision = value.revision; modelSync = value.modelSync;
      defaultModel = value.defaultModel ?? null;
      providers = value.providers.map(p => ({ providerId: p.providerId, label: p.label, baseUrl: p.baseUrl, apiFormat: p.apiFormat, apiKeyConfigured: p.apiKeyConfigured, models: [...p.models], sharedModels: [...p.sharedModels] }));
      channels = value.channels.map(c => ({ key: c.key, displayName: c.displayName, clientId: c.clientId, robotCode: c.robotCode, clientSecretConfigured: c.clientSecretConfigured }));
      loaded = true; locked = false; message.textContent = ""; render();
    } catch { if (current() && ticket === loadEpoch) { locked = true; message.textContent = "平台分发读取失败，请重新读取。"; } throw new Error("读取失败"); }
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
      if (current()) { locked = true; message.textContent = "操作结果未确认，请重新读取核对；不会自动重发。"; } throw new Error("操作未确认");
    }
  }
  function open(definition: FeatureFormDefinition) {
    const epoch = editorEpoch; let completed = false;
    // Completion can replace the editor without cancelling save-and-leave.
    form = createFeatureForm({ ...ctx, isCurrent: () => current() && (completed || epoch === editorEpoch), guard: () => guard(epoch) }, { ...definition, async onSaved() { await load(); if (current() && epoch === editorEpoch) { completed = true; clearForm(); } } });
    editor.append(form.node);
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
  const userLabel = (id: string) => { const u = users.find(item => item.userId === id); return u ? (u.displayName || u.username) : id; };
  const groupLabel = (id: string) => groups.find(item => item.groupId === id)?.name ?? id;
  async function loadCatalog(accountId: string): Promise<{ kbs: CatalogKb[]; error: string }> {
    if (!accountId) return { kbs: [], error: "" };
    try {
      const value = await ctx.request("/knowledge/catalog?accountId=" + encodeURIComponent(accountId)) as { kbs?: CatalogKb[] };
      return { kbs: Array.isArray(value?.kbs) ? value.kbs : [], error: "" };
    } catch (error) {
      return { kbs: [], error: (error as { status?: number }).status === 503 ? "该账号的知识服务不可用" : (error as { status?: number }).status === 404 ? "源账号不存在或已停用" : "知识库目录读取失败" };
    }
  }
  /** Opens the knowledge editor; the catalog is fetched for the seed's source first. Caller has already cleared any previous form. */
  async function knowledgeForm(k?: Knowledge, seed?: KnowledgeSeed) {
    const start: KnowledgeSeed = seed ?? { knowledgeId: k?.knowledgeId ?? "", label: k?.label ?? "", sourceAccountId: k?.sourceAccountId ?? "", kbIds: k?.kbIds ?? [], groupIds: k?.groupIds ?? [] };
    const epoch = editorEpoch; switching = true;
    try {
      let accounts = users, available = groups;
      if (!seed) {
        try { [accounts, available] = (await Promise.all([ctx.request("/users"), ctx.request("/groups")])) as [User[], Group[]]; }
        catch { if (current() && epoch === editorEpoch) message.textContent = "用户或用户组读取失败，请重新读取。"; return; }
        if (!Array.isArray(accounts) || !Array.isArray(available)) { message.textContent = "用户或用户组读取失败，请重新读取。"; return; }
        users = accounts; groups = available;
      }
      const catalog = await loadCatalog(start.sourceAccountId);
      if (!current() || epoch !== editorEpoch) return;
      const sources = accounts.filter(u => u.enabled || u.userId === start.sourceAccountId);
      const sourceOptions: Array<[string, string]> = [["", "请选择源账号"], ...sources.map(u => [u.userId, (u.displayName || u.username) + " · " + u.username + (u.enabled ? "" : "（已停用）")] as [string, string])];
      const listed = new Set(catalog.kbs.map(kb => kb.kbId));
      const missing = start.kbIds.filter(id => !listed.has(id));
      const kbFields = [
        ...catalog.kbs.map(kb => ({ key: "kb:" + kb.kbId, label: kb.name, kind: "checkbox" as const, section: "kbs", meta: kb.kbId + " · " + kb.docs + " 篇", ...(kb.queryable ? {} : { tag: "暂不可查询" }) })),
        ...missing.map(id => ({ key: "kb:" + id, label: id, kind: "checkbox" as const, section: "kbs", meta: id, tag: "未在目录中" })),
      ];
      const initial: Record<string, string | boolean> = { knowledgeId: start.knowledgeId, label: start.label, sourceAccountId: start.sourceAccountId };
      for (const f of kbFields) initial[f.key] = start.kbIds.includes(f.key.slice(3));
      open({ id: "provision-knowledge", title: k ? "编辑知识库供给 · " + k.knowledgeId : "新增知识库供给", sections: {
        kbs: { title: "知识库", hint: "来自源账号的知识库目录；勾选后才会下发。", filterable: true },
      }, fields: [
        { key: "knowledgeId", label: "供给 ID", required: true, disabled: !!k, hint: "小写字母、数字或连字符，创建后不可修改。" },
        { key: "label", label: "名称", required: true },
        { key: "sourceAccountId", label: "源账号", kind: "select", options: sourceOptions, required: true },
        ...kbFields,
      ], initial, validate(v) {
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(text(v, "knowledgeId"))) return "供给 ID 须为 1–64 位小写字母、数字或连字符。";
        if (text(v, "label").length > 200) return "名称过长。";
        if (!text(v, "sourceAccountId")) return "请选择源账号。";
        const kbs = kbFields.filter(f => v[f.key] === true).length;
        if (kbs < 1 || kbs > 64) return "请勾选 1–64 个知识库。";
        return null;
      }, async submit(v) {
        const id = k?.knowledgeId ?? text(v, "knowledgeId");
        const kbIds = kbFields.filter(f => v[f.key] === true).map(f => f.key.slice(3)), groupIds = [...start.groupIds];
        await write("/provisions/knowledge/" + encodeURIComponent(id), { label: text(v, "label"), sourceAccountId: text(v, "sourceAccountId"), kbIds, groupIds },
          `保存知识库供给 ${id}？将把 ${kbIds.length} 个知识库按受限令牌下发给 ${groupIds.length} 个用户组的成员（用户组在“用户与授权”中设置，此处保持不变）。`, epoch, "PUT");
      } });
      // The groups are read-only here: the group grants a provision from 用户与授权.
      const shown = el("div", "panel"), line = el("p", "hint", "下发用户组：" + (start.groupIds.map(groupLabel).join("、") || "未下发") + "（只读）");
      shown.append(line, button("在用户与授权中管理用户组", () => { if (current()) ctx.navigate("#access/groups"); }, "text-btn")); editor.append(shown);
      if (catalog.error) editor.append(note(catalog.error + "；选择的知识库不会被改动。"));
      else if (start.sourceAccountId && !catalog.kbs.length) editor.append(note("该账号尚无知识库。"));
      // A source change reloads the catalog for the new account, keeping the draft.
      form!.node.addEventListener("change", (event: Event) => {
        const target = event.target as HTMLSelectElement | null;
        if (!target || target.id !== "provision-knowledge-sourceAccountId" || target.value === start.sourceAccountId) return;
        const read = (key: string) => form!.node.querySelector("#provision-knowledge-" + key) as HTMLInputElement | null;
        const draft: KnowledgeSeed = { knowledgeId: k?.knowledgeId ?? read("knowledgeId")?.value ?? "", label: read("label")?.value ?? "", sourceAccountId: target.value,
          kbIds: kbFields.filter(f => read(f.key)?.checked).map(f => f.key.slice(3)), groupIds: start.groupIds };
        clearForm(); void knowledgeForm(k, draft);
      });
    } finally { switching = false; }
  }
  async function remove(kind: "providers" | "channels" | "knowledge", id: string) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try { await write(`/provisions/${kind}/${encodeURIComponent(id)}/delete`, {}, kind === "knowledge" ? `删除知识库供给 ${id}？已下发给成员的受限令牌将被撤销，相关 Agent 将失去该知识库。` : `删除平台${kind === "providers" ? "供应商" : "渠道"} ${id}？账户侧同名凭据也会移除，相关访问将中断。`, epoch); if (current() && epoch === editorEpoch) await load(); }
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
    const knowledgePanel = el("section", "panel"), knowledgeTitle = el("div", "panel-title");
    knowledgeTitle.append(el("h2", "", "知识库"), el("span", "", "源账号的知识库经受限令牌下发给所选用户组的成员。")); knowledgePanel.append(knowledgeTitle);
    const knowledgeTable = el("table", "agents-table fluid"), knowledgeHead = el("tr"); for (const label of ["供给", "源账号", "知识库", "用户组", "已下发账号", "操作"]) knowledgeHead.append(el("th", "", label)); knowledgeTable.append(knowledgeHead);
    for (const k of knowledge) {
      const id = k.knowledgeId, row = el("tr"), actions = el("td");
      actions.append(button("编辑知识库供给 " + id, () => openExisting("knowledge", id)), button("删除知识库供给 " + id, () => { void remove("knowledge", id); }));
      row.append(el("td", "", k.label + " · " + id), el("td", "", userLabel(k.sourceAccountId)), el("td", "", k.kbIds.length + " 个"), el("td", "", k.groupIds.map(groupLabel).join("、") || "未下发"), el("td", "", k.distributedAccounts + " 个"), actions); knowledgeTable.append(row);
    }
    knowledgePanel.append(tableScroll(knowledgeTable)); if (!knowledge.length) knowledgePanel.append(note("尚无知识库供给。"));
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
