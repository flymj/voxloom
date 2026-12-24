import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, sectionHeading, select, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormValues } from "../../ui/feature-form.ts";
import { createSecondaryPanel } from "../../ui/secondary-panel.ts";
import { ApiError } from "../../core/errors.ts";
import { providerLabel } from "../../ui/provider-label.ts";
import { describeError, drawer, pageShell, statusBadge, type Drawer } from "../../ui/index.ts";
import { secretRow, secretState, type SecretState } from "./secret-row.ts";
import { createPlatformModelsPanel } from "./platform-models.ts";

type Provider = { label: string; base_url: string; api_format: string; credential_status: string; shared: boolean };
type Model = { provider: string; model: string; label: string; api_format: string; capabilities?: string[]; coding_ready: boolean; shared: boolean; capability_checks: RecordValue };
type ModelDraft = { providerId: string; upstreamModel: string; label: string; apiFormat?: string; capabilities: string[] };
const modelIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const modelRejections = new Set([
  "model_id_invalid", "model_provider_missing", "model_upstream_invalid", "model_label_invalid",
  "model_format_invalid", "model_capabilities_invalid", "shared_provider_managed_by_platform",
  "model_catalog_unavailable",
  "platform_models_managed_by_provisions", "invalid_request", "unauthorized", "account_changed", "operator_required",
]);
function matchesModel(model: Model | undefined, draft: ModelDraft): boolean {
  return !!model && !model.shared && model.provider === draft.providerId && model.model === draft.upstreamModel
    && model.label === (draft.label || draft.upstreamModel)
    && (!draft.apiFormat || model.api_format === draft.apiFormat)
    && JSON.stringify([...(model.capabilities ?? [])].sort()) === JSON.stringify([...draft.capabilities].sort());
}
type RecordValue = Record<string, unknown>;
type Category = "models" | "settings" | "web" | "account";
type ImportModel = { modelId: string; upstreamModel: string; label: string };
type ImportPlan = { providerId: string; token: string; epoch: number; missing: ImportModel[]; selected: Set<string>; used: boolean; controls: HTMLFieldSetElement };
const record = (value: unknown): RecordValue => typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordValue : {};
const string = (value: unknown) => typeof value === "string" ? value : "";
const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
const text = (v: FormValues, key: string) => String(v[key] ?? "").trim();
type TestState = "untested" | "passed" | "failed";
const capabilityLabels: Record<string, string> = { text_generation: "文本", streaming: "流式", tool_use: "工具", parallel_tools: "并行工具", reasoning: "推理", image_input: "图片输入", image_generation: "图片生成", audio_input: "音频输入", audio_output: "音频输出", pdf_input: "PDF", structured_output: "结构化输出" };
function checkedState(checks: RecordValue): TestState {
  if (Object.values(checks).includes("failed")) return "failed";
  if (["connectivity", "streaming", "tool_call"].every(key => checks[key] === "passed")) return "passed";
  return Object.values(checks).some(value => value === "passed") ? "failed" : "untested";
}
const HAS_CJK = /[㐀-鿿]/u;
/** Chinese reason for a failed action: ApiError text goes through describeError, anything else uses the fixed fallback. */
const reason = (error: unknown, fallback: string) => error instanceof ApiError ? describeError(error).message : fallback;
function validQca(raw: string) { if (!raw) return true; try { const url = new URL(raw); return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash; } catch { return false; } }
const formats: Array<[string, string]> = [["openai", "OpenAI 兼容"], ["openai-responses", "OpenAI Responses"], ["anthropic", "Anthropic"]];
function endpoint(value: unknown) {
  const raw = string(value); if (!raw) return "";
  try { const url = new URL(raw); return url.username || url.password || url.search || url.hash ? "已配置（认证地址不回显）" : raw; }
  catch { return "已配置（地址不回显）"; }
}

export function createSettingsPage(ctx: FeatureContext, routedCategory?: Exclude<Category, "account">): FeaturePage {
  const node = el("section", "page settings-page"), tabs = el("div", "vs-tabs"), content = el("div"), editor = el("div"), formHost = el("div", "acct-inline-form"), report = el("section", "panel"), message = status();
  node.dataset.design = "v2";
  const testPanel = createSecondaryPanel({ title: "模型测试" });
  const testResults = new Map<string, TestState>();
  let testingModel: string | undefined, updatedAt: number | null = null;
  // 重新读取 is the refresh icon beside the title (spec §3); the personal account lives in the avatar menu.
  // R9: a participant's 设置 is 模型 / 联网搜索 key / 帐号 (密码, 钉钉身份); the platform parameters live on the operator's 平台设置.
  const operatorPage = ctx.session.operator === true;
  const shell = pageShell({ title: operatorPage ? "平台设置" : "设置", subtitle: operatorPage ? "平台模型目录、运行参数与集成；凭据只写不回显。" : "模型、联网搜索密钥与帐号；凭据只写不回显。", refresh: { onClick: () => { void refresh(); }, updatedAt: () => updatedAt } });
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", operatorPage ? "平台设置视图" : "设置视图");
  node.append(shell.el, ...(routedCategory ? [] : [tabs]), message, content, editor, report); report.hidden = true;
  let category: Category = routedCategory ?? "models", disposed = false, loading = false, acting = false, switching = false, locked = false;
  let loadEpoch = 0, actionEpoch = 0, editorEpoch = 0, reportEpoch = 0;
  let importPlan: ImportPlan | undefined;
  let providers: Record<string, Provider> = {}, catalog: Record<string, Model> = {}, settings: RecordValue = {}, knowloom: RecordValue = {}, integrations: RecordValue = {};
  let modelsManaged = false;
  let platformModels: FeaturePage | undefined;
  let panel: Drawer | undefined;
  let form: ReturnType<typeof createFeatureForm> | undefined;
  let recoverModel: (() => Promise<void>) | undefined;
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  function dispose() { disposed = true; loadEpoch++; actionEpoch++; platformModels?.dispose(); platformModels = undefined; clearForm(); clearReport(); providers = {}; catalog = {}; settings = {}; knowloom = {}; integrations = {}; modelsManaged = false; testResults.clear(); shell.dispose(); node.replaceChildren(); }
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || identity !== ctx.session.user?.userId || operator !== ctx.session.operator) { dispose(); return false; }
    return true;
  }
  const busy = () => loading || acting || switching || !!form?.isBusy() || (category === "models" && !!platformModels?.isBusy?.());
  function guard(epoch?: number) { ctx.guard(); if (!current() || (epoch !== undefined && epoch !== editorEpoch)) throw new DOMException("页面已失效", "AbortError"); }
  function clearForm() { editorEpoch++; recoverModel = undefined; const old = panel; panel = undefined; form?.dispose(); form = undefined; editor.replaceChildren(); formHost.replaceChildren(); old?.close(); }
  function clearReport() {
    reportEpoch++; testPanel.close();
    if (importPlan) { importPlan.token = ""; importPlan.used = true; importPlan.selected.clear(); importPlan.controls.disabled = true; }
    importPlan = undefined; report.replaceChildren(); report.hidden = true;
  }
  async function leaveForm() {
    try { if (category === "models" && platformModels?.beforeLeave && !await platformModels.beforeLeave()) return false; return !form || await form.beforeLeave(); }
    catch (error) {
      // Session reset rejects the host's pending scoped dialog. A dead page
      // has no draft left to protect and must not reject into navigation.
      if (!current()) return true;
      throw error;
    }
  }
  async function transition(next: () => void | Promise<void>) {
    if (!current() || busy()) return; switching = true; const ticket = ++actionEpoch;
    try { if (!await leaveForm()) return; if (!current() || ticket !== actionEpoch) return; clearForm(); clearReport(); await next(); }
    finally { switching = false; }
  }
  async function confirm(impact: string) { return await ctx.dialogs.ask("确认设置操作", impact, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel") === "yes"; }
  async function write(path: string, body: object, method: "POST" | "PUT" | "PATCH", epoch: number, impact?: string) {
    guard(epoch);
    // Platform parameters (/settings) are never sent from a participant console.
    if (!operator && path === "/settings") throw new ApiError(0, "operator_required", "该设置仅平台操作者可修改。"); if (locked) throw new ApiError(0, "reload_required", "上次操作结果未确认，请先重新读取；不会自动重发。");
    if (impact && !await confirm(impact)) throw new ApiError(0, "cancelled", "已取消，输入的密钥已清空。");
    guard(epoch);
    try { return await ctx.request(path, { method, body }); }
    catch (error) {
      if (error instanceof ApiError && error.code === "platform_models_managed_by_provisions") throw error;
      if (current()) { locked = true; message.textContent = "操作结果未确认，请重新读取并核对；不会自动重发。"; } throw new Error("操作未确认");
    }
  }
  async function readKnowloom(ticket: number) {
    try {
      const data = record(await ctx.request("/knowloom/status"));
      if (!current() || ticket !== loadEpoch) return;
      const detail = string(data.detail).replace(/https?:\/\/[^\s]+/gu, value => endpoint(value));
      knowloom = { endpoint: endpoint(data.endpoint), reachable: data.reachable === true, serverName: string(data.serverName), serverVersion: string(data.serverVersion), tools: strings(data.tools), detail };
    } catch { if (current() && ticket === loadEpoch) knowloom = { reachable: false, detail: "连接检测失败，请重新测试。" }; }
  }
  async function readIntegrations(ticket: number) {
    const data = record(await ctx.request("/integrations"));
    if (!current() || ticket !== loadEpoch) return;
    // Keep only the safe DTO: no returned credential or authenticated URL becomes page state.
    const address = string(data.qcaEndpoint);
    integrations = { qcaEndpoint: validQca(address) ? address : "", qcaToken: secretState(data, "qcaToken"), exaApiKey: secretState(data, "exaApiKey"), braveApiKey: secretState(data, "braveApiKey") };
  }
  async function load(renderPage = true, checkModelCatalog = false) {
    if (!current()) return;
    const ticket = ++loadEpoch, target = category; loading = true;
    try {
      if (target === "models") {
        const data = record(await ctx.request("/models"));
        if (!current() || ticket !== loadEpoch || target !== category) return;
        if (checkModelCatalog && [data.providers, data.catalog].some(value => !value || typeof value !== "object" || Array.isArray(value))) throw new Error("Invalid model catalog");
        const syncState = string(record(data.modelSync).state);
        modelsManaged = syncState !== "" && syncState !== "unmanaged";
        if (operator && modelsManaged) {
          platformModels ??= createPlatformModelsPanel({ ...ctx, isCurrent: () => current() && category === "models" });
          await platformModels.refresh();
          if (!current() || ticket !== loadEpoch || target !== category) return;
        }
        providers = Object.fromEntries(Object.entries(record(data.providers)).map(([id, value]) => { const p = record(value); return [id, { label: string(p.label), base_url: p.shared === true ? "" : string(p.base_url), api_format: string(p.api_format), credential_status: string(p.credential_status), shared: p.shared === true }]; }));
        catalog = Object.fromEntries(Object.entries(record(data.catalog)).map(([id, value]) => { const m = record(value); return [id, { provider: string(m.provider), model: string(m.model), label: string(m.label), api_format: string(m.api_format), ...(Array.isArray(m.capabilities) ? { capabilities: strings(m.capabilities) } : {}), capability_checks: record(m.capability_checks), coding_ready: m.coding_ready === true, shared: m.shared === true || providers[string(m.provider)]?.shared === true }]; }));
      } else {
        // Only the operator's tabs read /settings; a participant's web tab only needs its own credentials.
        if (operator && (target === "settings" || target === "web")) {
          const data = record(await ctx.request("/settings"));
          if (!current() || ticket !== loadEpoch || target !== category) return;
          // Authenticated URLs are write-only drafts, never retained in page state.
          settings = { schemaVersion: data.schemaVersion, webAccessEnabled: data.webAccessEnabled === true, endpoint: endpoint(data.knowloomMcpUrl), knowloomConfigured: string(data.knowloomMcpUrl).trim().length > 0, maxConcurrentInbox: data.maxConcurrentInbox, codingBriefTimeoutMs: data.codingBriefTimeoutMs, codingBriefSettlementMarginMs: data.codingBriefSettlementMarginMs, workspaceWriteWithoutSandbox: data.workspaceWriteWithoutSandbox === true, workspaceSandbox: string(data.workspaceSandbox), autoProvisionEnabled: record(data.dingtalkAutoProvision).enabled !== false, autoProvisionCap: typeof record(data.dingtalkAutoProvision).maxAccountsPerCorp === "number" ? record(data.dingtalkAutoProvision).maxAccountsPerCorp : null, isolationMode: record(data.isolation).mode === "dedicated_executors" ? "dedicated_executors" : "shared_host", isolationLocalExecution: record(data.isolation).localExecution === "disabled" ? "disabled" : "allowed", gitHosts: strings(data.gitHosts), repoCacheMaxBytes: typeof record(data.repoCache).maxBytes === "number" ? record(data.repoCache).maxBytes : null, repoCacheMaxAgeDays: typeof record(data.repoCache).maxAgeDays === "number" ? record(data.repoCache).maxAgeDays : null };
        }
        if (target === "account") { /* static links to 我的账号 */ }
        else if (operator ? target === "settings" : target === "web") { await readIntegrations(ticket); if (!current() || ticket !== loadEpoch || target !== category) return; }
        if (operator && target === "settings") await readKnowloom(ticket);
      }
      if (!current() || ticket !== loadEpoch || target !== category) return;
      locked = false; message.textContent = ""; updatedAt = Date.now(); shell.tick(); if (renderPage) render();
    } catch { if (current() && ticket === loadEpoch) { locked = true; message.textContent = "设置读取失败，请重新读取。"; } throw new Error("读取失败"); }
    finally { if (ticket === loadEpoch) loading = false; }
  }
  /** Mounts the form in a right-side drawer (spec §3), or inline in `formHost` for always-visible settings. */
  function open(definition: FeatureFormDefinition, inline = false) {
    const epoch = editorEpoch; let completed = false;
    // Completion can replace the editor without cancelling save-and-leave.
    const built = createFeatureForm({ ...ctx, isCurrent: () => current() && (completed || epoch === editorEpoch), guard: () => guard(epoch) }, { ...definition, autoScroll: false, async onSaved() {
      await load(false); if (!current() || epoch !== editorEpoch) return; completed = true; clearForm(); render();
    } });
    form = built;
    if (inline) { formHost.append(built.node); return; }
    const own: Drawer = drawer({ title: definition.title, width: 520,
      confirmClose: async () => !built.isBusy() && (built.isDirty() ? await built.beforeLeave() : true),
      onClose: () => { if (panel !== own) return; panel = undefined; if (form === built) { built.dispose(); form = undefined; recoverModel = undefined; editorEpoch++; } if (current()) render(); } });
    panel = own; own.body.append(built.node);
  }
  function providerForm(id?: string) {
    if (id !== undefined && !Object.hasOwn(providers, id)) { message.textContent = "供应商目标已变化：" + id + " 已不存在，请重新读取。"; return; }
    const p = id === undefined ? undefined : providers[id]; if (p?.shared) return; const epoch = editorEpoch;
    open({ id: "provider", title: p ? "编辑供应商 · " + id : "添加供应商", fields: [
      { key: "providerId", label: "供应商 ID", required: true, disabled: !!p }, { key: "label", label: "显示名称" },
      { key: "baseUrl", label: "上游地址", kind: "url", hint: "留空使用官方默认地址。" }, { key: "apiFormat", label: "API 格式", kind: "select", options: formats },
      { key: "apiKey", label: "API Key", kind: "password", hint: (p?.credential_status === "available" ? "凭据已配置。" : "") + "留空保留已有凭据；无需鉴权时可不填。不索要旧密钥。" },
    ], initial: { providerId: id ?? "", label: p?.label ?? "", baseUrl: p?.base_url ?? "", apiFormat: p?.api_format || "openai" }, validate(v) {
      if (text(v, "providerId").length > 128 || text(v, "label").length > 200 || text(v, "baseUrl").length > 2000 || String(v.apiKey).length > 4096) return "供应商标识、名称、地址或密钥超过长度限制。";
      if (providers[text(v, "providerId")]?.shared) return "平台共享供应商不可修改。";
      return formats.some(([key]) => key === v.apiFormat) ? null : "请选择有效 API 格式。";
    }, async submit(v) {
      const target = id ?? text(v, "providerId"); if (providers[target]?.shared) throw new Error("共享供应商不可修改");
      await write("/models/providers/" + encodeURIComponent(target), { label: text(v, "label"), baseUrl: text(v, "baseUrl"), apiKey: String(v.apiKey), apiFormat: text(v, "apiFormat") }, "PUT", epoch);
    } });
  }
  function modelForm(id?: string) {
    if (id !== undefined && !Object.hasOwn(catalog, id)) { message.textContent = "模型目标已变化：" + id + " 已不存在，请重新读取。"; return; }
    const m = id === undefined ? undefined : catalog[id]; if (m?.shared) return; const epoch = editorEpoch;
    const choices: Array<[string, string]> = [["", "请选择供应商"], ...Object.entries(providers).filter(([, p]) => !p.shared).map(([key, p]): [string, string] => [key, p.label || key])];
    if (m?.provider && !providers[m.provider]) choices.push([m.provider, m.provider + "（不在供应商列表）"]);
    const capabilityChoices: Array<[string, string]> = [["text_generation", "文本生成"], ["streaming", "流式输出"], ["tool_use", "工具调用"], ["parallel_tools", "并行工具调用"], ["reasoning", "推理"], ["image_input", "图片输入"], ["image_generation", "图片生成"], ["audio_input", "音频输入"], ["audio_output", "音频输出"], ["pdf_input", "PDF 输入"], ["structured_output", "结构化输出"]];
    for (const capability of m?.capabilities ?? []) if (!capabilityChoices.some(([key]) => key === capability)) capabilityChoices.push([capability, capability]);
    const initialCapabilities = m?.capabilities ?? ["text_generation", "streaming", "tool_use"];
    const recovery = el("div");
    recovery.hidden = true;
    let pending: { target: string; body: ModelDraft; draft: FormValues; baseline?: Model } | undefined;
    let confirmedTarget: string | undefined;
    let conflictedTarget: string | undefined;
    const read = async () => {
      if (!current() || epoch !== editorEpoch || busy()) return;
      const attempt = pending;
      form?.setFeedback("正在读取模型目录…");
      try { await load(false, true); }
      catch { if (current() && epoch === editorEpoch) form?.setFeedback("目录读取失败，草稿已保留。请再次读取。"); return; }
      if (!current() || epoch !== editorEpoch) return;
      pending = undefined; recoverModel = undefined; recovery.hidden = true;
      render();
      if (!attempt) {
        if (id && JSON.stringify(catalog[id]) !== JSON.stringify(m)) {
          conflictedTarget = id;
          form?.setFeedback("目录中的同一模型已变化。请打开最新模型核对，草稿已保留。");
        } else {
          form?.setFeedback("目录已更新，草稿已保留。请核对后保存。");
        }
        return;
      }
      const latest = catalog[attempt.target];
      if (matchesModel(latest, attempt.body)) {
        confirmedTarget = attempt.target;
        form?.acceptSavedDraft(attempt.draft);
        form?.setFeedback("已确认目录与上次提交一致，无需重试。");
      } else if (JSON.stringify(latest) !== JSON.stringify(attempt.baseline)) {
        conflictedTarget = attempt.target;
        form?.setFeedback("目录中的同一模型已变化。请打开最新模型核对，或在新增时使用另一个模型 ID。草稿已保留。");
      } else {
        form?.setFeedback("目录里没有看到上次修改。草稿已保留，可以再次保存。");
      }
    };
    recovery.append(button("重新读取模型目录", () => { void read(); }));
    function offerRead() { recovery.hidden = false; recoverModel = read; }
    open({ id: "model", title: m ? "编辑模型 · " + id : "添加模型", extra: recovery, fields: [
      { key: "modelId", label: "模型 ID", required: true, disabled: !!m }, { key: "providerId", label: "供应商", kind: "select", options: choices, required: true },
      { key: "upstreamModel", label: "上游模型名", required: true }, { key: "label", label: "显示名称" },
      { key: "capabilities", label: "能力", kind: "multiselect", options: capabilityChoices },
      { key: "apiFormat", label: "模型 API 格式", kind: "select", options: [["", "自动探测 / 保留已学习值"], ...formats], hint: "当前格式：" + (m?.api_format || "自动探测") + "；只有显式选择才覆盖，不改变已学习来源。" },
    ], initial: { modelId: id ?? "", providerId: m?.provider ?? "", upstreamModel: m?.model ?? "", label: m?.label ?? "", apiFormat: "", capabilities: JSON.stringify(initialCapabilities) }, validate(v) {
      const target = id ?? text(v, "modelId");
      if (!modelIdPattern.test(target)) return "模型 ID 须以英文字母或数字开头，只能包含英文字母、数字、点、下划线、冒号和连字符，最多 128 个字符。";
      if (text(v, "upstreamModel").length > 500) return "上游模型名最多 500 个字符。";
      if (text(v, "label").length > 200) return "显示名称最多 200 个字符。";
      if (target === conflictedTarget) return "同一模型已变化。请打开最新模型核对，或在新增时使用另一个模型 ID。";
      if (providers[text(v, "providerId")]?.shared || catalog[text(v, "modelId")]?.shared) return "平台共享模型及其供应商不可修改。";
      if (!choices.some(([key]) => key && key === v.providerId)) return "请选择有效的私人供应商。";
      if (!providers[text(v, "providerId")]) return "供应商已不存在，请重新选择供应商。";
      if (v.apiFormat && !formats.some(([key]) => key === v.apiFormat)) return "请选择有效 API 格式。";
      return null;
    }, async submit(v) {
      guard(epoch);
      if (pending || locked) {
        offerRead();
        throw new ApiError(0, "reload_required", "请先重新读取模型目录。草稿会保留。");
      }
      const target = id ?? text(v, "modelId");
      const body: ModelDraft = { providerId: text(v, "providerId"), upstreamModel: text(v, "upstreamModel"), label: text(v, "label"), ...(v.apiFormat ? { apiFormat: text(v, "apiFormat") } : {}), capabilities: JSON.parse(text(v, "capabilities")) as string[] };
      if (confirmedTarget === target && matchesModel(catalog[target], body)) return;
      const baseline = catalog[target];
      if (!id && baseline && confirmedTarget !== target) {
        throw new ApiError(409, "model_id_exists", "模型 ID 已存在。请选择另一个 ID，或从目录编辑已有模型。");
      }
      try {
        await ctx.request("/models/" + encodeURIComponent(target), { method: "PUT", body });
      } catch (error) {
        guard(epoch);
        if (error instanceof ApiError && modelRejections.has(error.code)) {
          if (["model_provider_missing", "model_catalog_unavailable", "platform_models_managed_by_provisions"].includes(error.code)) offerRead();
          throw error;
        }
        pending = { target, body, draft: v, ...(baseline ? { baseline } : {}) };
        locked = true;
        offerRead();
        const cause = error instanceof ApiError && ["network_error", "account_service_unavailable", "invalid_response"].includes(error.code)
          ? error.message + " " : "";
        throw new ApiError(0, "model_save_unconfirmed", cause + "保存结果未确认。请重新读取模型目录核对，草稿会保留。");
      }
    } });
  }
  /** 群聊并发数 (and, for the platform operator only, the coding-brief timing) as one inline form. */
  function settingsForm() {
    const epoch = editorEpoch;
    const brief: Array<[string, number, number]> = operator ? [["codingBriefTimeoutMs", 1000, 300000], ["codingBriefSettlementMarginMs", 0, 60000]] : [];
    open({ id: "settings", title: "并发与编程简报", fields: [
      { key: "maxConcurrentInbox", label: "群聊并发数", kind: "number", required: true, min: "1", max: "32", step: "1", hint: "立即生效；同一人的连续提问仍按顺序处理。" },
      ...(operator ? [
        { key: "codingBriefTimeoutMs", label: "编程简报超时（毫秒）", kind: "number" as const, required: true, min: "1000", max: "300000", step: "1" },
        { key: "codingBriefSettlementMarginMs", label: "编程简报结算余量（毫秒）", kind: "number" as const, required: true, min: "0", max: "60000", step: "1" },
      ] : []),
    ], initial: { maxConcurrentInbox: String(settings.maxConcurrentInbox ?? ""), ...(operator ? { codingBriefTimeoutMs: String(settings.codingBriefTimeoutMs ?? ""), codingBriefSettlementMarginMs: String(settings.codingBriefSettlementMarginMs ?? "") } : {}) }, validate(v) {
      for (const [key, min, max] of [["maxConcurrentInbox", 1, 32] as [string, number, number], ...brief]) { const n = Number(v[key]); if (!Number.isInteger(n) || n < min || n > max) return "请按字段范围填写整数。"; }
      return null;
    }, async submit(v) {
      await write("/settings", { maxConcurrentInbox: Number(v.maxConcurrentInbox), ...(operator ? { codingBriefTimeoutMs: Number(v.codingBriefTimeoutMs), codingBriefSettlementMarginMs: Number(v.codingBriefSettlementMarginMs) } : {}) }, "PATCH", epoch);
    } }, true);
  }
  /** One write-only value in a drawer: 配置 / 轮换. Blank is rejected; the value never comes back. */
  function secretForm(spec: { id: string; title: string; key: string; label: string; kind: "password" | "url"; hint: string; path: "/settings" | "/integrations"; impact?: string; initial?: string; check?: (value: string) => string | null; max: number }) {
    const epoch = editorEpoch;
    open({ id: spec.id, title: spec.title, saveLabel: "保存", fields: [{ key: "value", label: spec.label, kind: spec.kind, required: true, hint: spec.hint }], initial: { value: spec.initial ?? "" }, validate(v) {
      const value = spec.kind === "url" ? text(v, "value") : String(v.value);
      if (!value.trim()) return "请填写" + spec.label + "。";
      if (value.length > spec.max) return "内容超过长度限制。";
      return spec.check?.(value) ?? null;
    }, async submit(v) {
      await write(spec.path, { [spec.key]: spec.kind === "url" ? text(v, "value") : String(v.value) }, "PATCH", epoch, spec.impact);
    } });
  }
  async function clearValue(path: "/settings" | "/integrations", key: string, impact: string) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write(path, { [key]: "" }, "PATCH", epoch, impact);
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) { if (current()) { message.textContent = reason(error, "清除结果未确认，请重新读取。"); render(); } }
      finally { acting = false; }
    });
  }
  const reconnect = "后台会重新连接，可能中断正在执行的任务。";
  const privateProvider = (id: string) => Object.hasOwn(providers, id) && !providers[id]!.shared;
  const currentReport = (epoch: number) => current() && category === "models" && epoch === reportEpoch;
  const currentPlan = (plan: ImportPlan) => currentReport(plan.epoch) && importPlan === plan && privateProvider(plan.providerId);
  function importModels(value: unknown): ImportModel[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const rows = value.map(record), ids = rows.map(row => row.model_id);
    if (rows.some(row => typeof row.model_id !== "string" || !row.model_id.trim() || row.model_id !== row.model_id.trim() || row.model_id.length > 200 || typeof row.upstream_model !== "string" || !row.upstream_model.trim() || typeof row.label !== "string") || new Set(ids).size !== ids.length) return undefined;
    return rows.map(row => ({ modelId: string(row.model_id), upstreamModel: string(row.upstream_model), label: string(row.label) }));
  }
  function importRecovery(id: string) {
    const epoch = reportEpoch;
    report.append(button("重新读取目录", () => { if (currentReport(epoch) && !busy()) void refresh(); }), button("重新生成导入计划", () => {
      if (currentReport(epoch) && privateProvider(id) && !busy()) void modelAction("provider", id, "import");
    }), button("关闭结果", () => { if (currentReport(epoch)) clearReport(); }));
  }
  function unconfirmedImport(id: string, detail = "请重新读取目录核对，再重新导入生成新计划。") {
    clearReport(); report.hidden = false;
    report.append(el("h2", "", "同步结果未明确确认 · " + id), note(detail)); importRecovery(id);
  }
  function showImportReport(id: string, result: unknown): boolean {
    const data = record(result), entries = importModels(data.models), missing = importModels(data.missing_models);
    const rows = Array.isArray(data.models) ? data.models.map(record) : [];
    const removed = Array.isArray(data.removed_model_ids) && data.removed_model_ids.every(value => typeof value === "string" && value.trim() && value === value.trim() && value.length <= 200) ? data.removed_model_ids as string[] : undefined;
    if (data.provider_id !== id || !privateProvider(id) || !entries || rows.some(row => typeof row.imported !== "boolean") || !removed || new Set(removed).size !== removed.length) {
      unconfirmedImport(id, "返回的供应商或模型清单无法核对；请重新读取目录并重新导入，不能确认当前结果。"); return false;
    }
    if (data.status !== "synced" && data.status !== "confirmation_required") { unconfirmedImport(id); return false; }
    if (!missing || (data.status === "synced" && missing.length > 0) || (data.status === "confirmation_required" && (!/^[a-f0-9]{64}$/u.test(string(data.sync_token)) || !missing.length || missing.length > 4096 || removed.length > 0))) {
      unconfirmedImport(id, "预览缺少合法的确认信息；请重新导入生成新计划核对。"); return false;
    }
    clearReport(); report.hidden = false;
    const synced = data.status === "synced", added = rows.filter(row => row.imported === true).length;
    report.append(el("h2", "", (synced ? "同步完成 · " : "导入待确认 · ") + id), note(synced ? `已导入 ${added} · 已有 ${rows.length - added} · 已移除 ${removed.length}` : `仅为预览，尚未写入目录。拟新增 ${added} · 目录已有 ${rows.length - added}`));
    entries.forEach((entry, index) => report.append(note(`${entry.label} · ${entry.modelId} · ${entry.upstreamModel} · ${rows[index]!.imported ? synced ? "已导入" : "拟新增" : "已有"}`, "mono")));
    if (synced) {
      for (const modelId of removed) report.append(note("已移除：" + modelId, "mono"));
      importRecovery(id); return true;
    }
    report.append(el("h3", "", "上游已缺失的旧模型"), note("默认全部保留；仅勾选明确要从目录移除的模型。移除会影响引用它的 Agent。"));
    const controls = el("fieldset", "config-section");
    const plan: ImportPlan = { providerId: id, token: string(data.sync_token), epoch: reportEpoch, missing, selected: new Set(), used: false, controls };
    importPlan = plan;
    const remove = button("删除所选旧模型并同步", () => { void synchronizeImport(plan, true); }); remove.disabled = true;
    missing.forEach((entry, index) => controls.append(check("import-missing-" + index, `${entry.label} · ${entry.modelId} · ${entry.upstreamModel}`, false, selected => {
      if (!currentPlan(plan) || plan.used || acting) return;
      if (selected) plan.selected.add(entry.modelId); else plan.selected.delete(entry.modelId);
      remove.disabled = plan.selected.size === 0;
    })));
    controls.append(button("保留全部旧模型并同步", () => { void synchronizeImport(plan, false); }), remove);
    report.append(controls); importRecovery(id); return false;
  }
  async function synchronizeImport(plan: ImportPlan, removeSelected: boolean) {
    if (!currentPlan(plan) || plan.used || busy() || locked) return;
    const selected = removeSelected ? plan.missing.filter(model => plan.selected.has(model.modelId)) : [];
    if (removeSelected && !selected.length) return;
    const epoch = editorEpoch, providerId = plan.providerId, deleteModelIds = selected.map(model => model.modelId);
    let displayedEpoch = plan.epoch, received = false;
    acting = true; plan.controls.disabled = true;
    try {
      const impact = selected.length ? `确认同步供应商 ${providerId}，并从目录移除以下模型：${selected.map(model => `${model.label}（${model.modelId}，上游 ${model.upstreamModel}）`).join("、")}？引用这些模型的 Agent 可能无法运行。未勾选的旧模型保留。` : `确认同步供应商 ${providerId}？保留全部旧模型，不移除任何模型；预览中的新增模型将写入目录。`;
      if (!await confirm(impact)) return;
      if (!currentPlan(plan) || plan.used || locked) return;
      guard(epoch);
      const syncToken = plan.token;
      // A decision is single-use even when the transport outcome is unknown.
      plan.used = true; plan.token = "";
      const response = await write("/models/providers/" + encodeURIComponent(providerId) + "/import", { refresh: false, syncToken, deleteModelIds }, "POST", epoch);
      guard(epoch); if (!currentReport(displayedEpoch)) return; received = true;
      if (record(response).status !== "synced") { unconfirmedImport(providerId); return; }
      const synced = showImportReport(providerId, response); displayedEpoch = reportEpoch;
      if (synced) { await load(false); guard(epoch); if (currentReport(displayedEpoch)) render(); }
    } catch {
      if (currentReport(displayedEpoch)) {
        if (received) message.textContent = "同步已返回，但重新读取失败；请核对已有结果，不要重复执行。";
        else unconfirmedImport(providerId, "同步结果未确认，计划可能已过期。请重新导入生成新计划核对；不会自动重发。");
      }
    } finally { acting = false; if (currentPlan(plan) && !plan.used) plan.controls.disabled = false; }
  }
  async function importProvider(id: string, epoch: number, refresh = false) {
    let displayedEpoch = reportEpoch, received = false;
    try {
      // Explicit regeneration rereads uncertain state, never replays a decision.
      if (locked) await load(false);
      guard(epoch); if (!currentReport(displayedEpoch)) return;
      if (!privateProvider(id)) { unconfirmedImport(id, "供应商已变化或由平台共享，不能执行导入。请重新读取。"); return; }
      const response = await write("/models/providers/" + encodeURIComponent(id) + "/import", { refresh }, "POST", epoch);
      guard(epoch); if (!currentReport(displayedEpoch)) return; received = true;
      const synced = showImportReport(id, response); displayedEpoch = reportEpoch;
      if (synced) { await load(false); guard(epoch); if (currentReport(displayedEpoch)) render(); }
    } catch {
      if (currentReport(displayedEpoch)) {
        if (received) message.textContent = "操作已返回，但重新读取失败；请核对已有结果，不要重复执行。";
        else unconfirmedImport(id, "导入结果未确认，请重新读取目录，再重新导入生成新计划；不会自动重发。");
      }
    }
  }
  function showReport(title: string, result: unknown, kind: "test" | "discover") {
    clearReport(); const output = kind === "test" ? el("div") : report;
    if (kind === "test") { testPanel.open(node); testPanel.fill([output], [button("关闭结果", () => testPanel.close())]); }
    else report.hidden = false;
    output.append(el("h2", "", title)); const data = record(kind === "test" ? record(result).test ?? result : result);
    if (kind === "test") {
      const outcome = string(data.status), labels: Record<string, string> = { ok: checkedState(record(data.checks)) === "failed" ? "失败（部分能力未通过）" : "通过", partial: "失败（部分能力未通过）", failed: "失败" };
      output.append(note("探测状态：" + (labels[outcome] ?? "未知") + " · " + (labels[outcome] ? outcome : "unknown")), note("编程就绪：" + (data.coding_ready === true ? "是" : "否")), note("能力：" + (strings(data.capabilities).join("、") || "无")));
      const checks = record(data.checks), names = [["connectivity", "连接"], ["streaming", "流式输出"], ["tool_call", "工具调用"], ["parallel_tools", "并行工具"]] as const;
      for (const [key, label] of names) { const value = string(checks[key]); output.append(note(label + "：" + (["passed", "failed", "not_tested"].includes(value) ? ({ passed: "通过", failed: "失败", not_tested: "未测试" }[value]) : "未知"))); }
      output.append(el("pre", "mono", string(data.sample).slice(0, 500)));
    } else {
      const rows = Array.isArray(data.models) ? data.models.map(record) : [];
      output.append(note("发现 " + rows.length + " 个模型"));
      for (const row of rows) output.append(note((string(row.label) || string(row.upstream_model)) + " · " + string(row.upstream_model), "mono"));
      if (!rows.length) output.append(note("服务未返回模型条目。"));
    }
    if (kind !== "test") output.append(button("关闭结果", clearReport));
  }
  async function modelAction(kind: "provider" | "model", id: string, action: "delete" | "discover" | "import" | "refresh" | "test") {
    if (kind === "provider" ? providers[id]?.shared : catalog[id]?.shared && action !== "test") return;
    await transition(async () => {
      const epoch = editorEpoch; acting = true; let received = false;
      try {
        if (action === "import" || action === "refresh") { await importProvider(id, epoch, action === "refresh"); return; }
        const impact = action === "test" ? `确认测试模型 ${id}？此操作会实际调用模型，可能产生费用，并更新探测能力。` : action === "delete" ? `删除${kind === "provider" ? "供应商" : "模型"} ${id}？${kind === "provider" ? "名下模型和凭据将一并移除。" : "将从目录移除，影响引用此模型的 Agent。"}` : undefined;
        if (action === "test") {
          if (!await confirm(impact!)) return;
          guard(epoch); testingModel = id; render(); testPanel.open(node);
          testPanel.fill([note(id, "mono"), note("测试中…", "status")], [button("关闭结果", () => testPanel.close())]);
        }
        const path = "/models/" + (kind === "provider" ? "providers/" : "") + encodeURIComponent(id) + "/" + action;
        // Probes are independent: a failed call must not lock configuration writes or other models.
        const response = action === "test" ? await ctx.request(path, { method: "POST", body: {} }) : await write(path, {}, "POST", epoch, impact);
        guard(epoch); received = true;
        if (action === "test") { const result = record(record(response).test ?? response); testResults.set(id, result.status === "ok" && checkedState(record(result.checks)) !== "failed" ? "passed" : "failed"); }
        if (action !== "delete") showReport((action === "test" ? "测试结果 · " : "发现结果 · ") + id, response, action);
        if (action !== "discover") await load(false);
        guard(epoch); render();
        if (action === "delete") message.textContent = "已删除。";
      } catch (error) { if (current()) {
        message.textContent = reason(error, received ? "操作已返回，但重新读取失败；请核对已有结果，不要重复执行。" : "操作未完成，请重新读取并核对状态。");
        if (action === "test" && testingModel && !received) { testPanel.fill([note(id, "mono"), note("测试结果未确认，请重新读取核对；不会自动重试。", "status error")], [button("关闭结果", () => testPanel.close())]); }
      } }
      finally { acting = false; testingModel = undefined; if (current()) render(); }
    });
  }
  async function testConnection() {
    if (!current() || busy()) return; acting = true; const ticket = ++loadEpoch;
    try { await readKnowloom(ticket); if (current() && ticket === loadEpoch) renderStatus(); } finally { acting = false; }
  }
  async function setWorkspaceWrite(next: boolean) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write("/settings", { workspaceWriteWithoutSandbox: next }, "PATCH", epoch, next ? "Agent 命令将以当前系统账号权限运行，可访问该账号能访问的一切。确认启用？" : undefined);
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) { if (current()) { message.textContent = reason(error, "操作结果未确认，请重新读取。"); render(); } }
      finally { acting = false; }
    });
  }
  async function setWebAccess(next: boolean) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write("/settings", { webAccessEnabled: next }, "PATCH", epoch, next ? "允许网页搜索和访问外网；查询可能发送至外部服务。确认启用？" : undefined);
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) { if (current()) { message.textContent = reason(error, "操作结果未确认，请重新读取。"); render(); } }
      finally { acting = false; }
    });
  }
  function webAccessRow() {
    const box = el("div", "settings-web-access");
    box.append(check("setting-web-access", "允许网页搜索和访问外网", settings.webAccessEnabled === true, value => { void setWebAccess(value); }), note("这是平台默认值，对下一次运行立即生效，无需重启；单个会话可在「会话 → 管理」中改为开启或关闭。"));
    return box;
  }
  async function patchAutoProvision(patch: { enabled?: boolean; maxAccountsPerCorp?: number | null }, impact?: string) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write("/settings", { dingtalkAutoProvision: patch }, "PATCH", epoch, impact);
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) { if (current()) { message.textContent = reason(error, "操作结果未确认，请重新读取。"); render(); } }
      finally { acting = false; }
    });
  }
  /** R2: operator row — DingTalk staff identities become accounts on first contact; the cap limits auto-created accounts per corporation. */
  function autoProvisionRow() {
    const box = el("div", "settings-auto-provision");
    box.append(check("setting-dingtalk-auto-provision", "钉钉企业成员首次联系机器人时自动创建帐号", settings.autoProvisionEnabled !== false,
      value => { void patchAutoProvision({ enabled: value }, value ? undefined : "关闭后，尚无帐号的钉钉成员将回到引导注册；已有帐号不受影响。确认关闭？"); }));
    const cap = input("setting-auto-provision-cap", typeof settings.autoProvisionCap === "number" ? String(settings.autoProvisionCap) : "");
    cap.inputMode = "numeric"; cap.placeholder = "不限制";
    box.append(field("每个企业最多自动创建的帐号数", cap, "留空表示不限制；只统计自动创建的帐号，已有帐号和跨连接关联不受影响。"),
      button("保存上限", () => {
        const text = cap.value.trim();
        if (text !== "" && !/^[1-9][0-9]{0,6}$/u.test(text)) { message.textContent = "上限须为正整数，或留空表示不限制。"; return; }
        void patchAutoProvision({ maxAccountsPerCorp: text === "" ? null : Number(text) });
      }),
      note("仅企业成员（staff）会自动建号；非企业身份和缺少企业信息的发送者仍按原流程处理。修改后立即生效。"));
    return box;
  }
  /** R7: operator row — the isolation mode and local execution. Both are read at process start by the running services, so a restart is required. */
  function isolationRow() {
    const box = el("div", "settings-isolation");
    const mode = select("setting-isolation-mode", [["shared_host", "shared_host（共享主机）"], ["dedicated_executors", "dedicated_executors（专属执行服务）"]], string(settings.isolationMode) || "shared_host");
    const local = check("setting-isolation-local-execution", "禁止管理员账号下的本机执行（localExecution=disabled）", settings.isolationLocalExecution === "disabled", () => {});
    box.append(field("隔离模式", mode, "shared_host：所有已开通钉钉任务权限的成员在本机运行。dedicated_executors：多人部署，每次钉钉任务都要满足本机执行已禁用、Console 与接收进程已隔离、发送者有在线且通过边界验证的专属执行服务。"), local,
      button("保存隔离设置", () => {
        const dedicated = mode.value === "dedicated_executors", disabled = local.querySelector("input")?.checked === true;
        const impact = "隔离设置在 serve 和 Console 重启后生效。" + (dedicated ? "dedicated_executors 下，不满足条件的钉钉任务会被拒绝。" : "") + (disabled ? " localExecution=disabled 会关闭管理员账号下的编码任务和带写权限的对话。" : "") + "确认保存？";
        void patchIsolation({ mode: mode.value as "shared_host" | "dedicated_executors", localExecution: disabled ? "disabled" : "allowed" }, impact);
      }),
      note("修改后需要重启 serve 和 Console 才生效。"));
    return box;
  }
  async function patchIsolation(patch: { mode: "shared_host" | "dedicated_executors"; localExecution: "allowed" | "disabled" }, impact: string) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write("/settings", { isolation: patch }, "PATCH", epoch, impact);
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) { if (current()) { message.textContent = reason(error, "操作结果未确认，请重新读取。"); render(); } }
      finally { acting = false; }
    });
  }
  /** R12: operator row — hosts a run's shell may clone from or push to, and the repository checkout cache limits. */
  function gitReposRow() {
    const box = el("div", "settings-git-hosts");
    const hosts = input("setting-git-hosts", Array.isArray(settings.gitHosts) ? (settings.gitHosts as string[]).join(", ") : "");
    hosts.placeholder = "github.com, gitlab.com";
    const gib = 1024 ** 3;
    const maxGib = input("setting-repo-cache-max-gib", typeof settings.repoCacheMaxBytes === "number" ? String(Math.round((settings.repoCacheMaxBytes as number) / gib * 100) / 100) : "");
    const maxDays = input("setting-repo-cache-max-age-days", typeof settings.repoCacheMaxAgeDays === "number" ? String(settings.repoCacheMaxAgeDays) : "");
    maxGib.inputMode = "decimal"; maxDays.inputMode = "numeric";
    box.append(
      field("允许的仓库主机（gitHosts）", hosts, "逗号分隔，最多 32 个；Agent 的 shell 只能从这些主机克隆或推送，本地路径与 file:// 不受限制。下一次运行生效。"),
      button("保存主机", () => {
        const list = hosts.value.split(/[,\s]+/u).map(item => item.trim().toLowerCase()).filter(Boolean);
        if (list.length > 32 || list.some(item => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u.test(item)) || new Set(list).size !== list.length) { message.textContent = "主机须为不重复的小写域名，最多 32 个。"; return; }
        void patchSetting({ gitHosts: list }, list.length === 0 ? "清空后，Agent 的 shell 不能访问任何远程仓库主机。确认保存？" : undefined);
      }),
      field("仓库检出缓存上限（GiB）", maxGib, "Agent 工作目录 projects/ 下的检出总大小；超出后按最近使用从旧到新清理，有未提交改动的检出不会被清理。"),
      field("仓库检出保留天数", maxDays, "超过天数未使用的检出会被清理（每小时检查一次）。0 表示不按时间清理。"),
      button("保存缓存设置", () => {
        const g = Number(maxGib.value.trim()), d = Number(maxDays.value.trim());
        if (maxGib.value.trim() === "" || !Number.isFinite(g) || g < 0 || g > 1_000_000 || maxDays.value.trim() === "" || !Number.isInteger(d) || d < 0 || d > 36_500) { message.textContent = "请填写有效的缓存上限（GiB）和保留天数。"; return; }
        void patchSetting({ repoCache: { maxBytes: Math.round(g * gib), maxAgeDays: d } });
      }));
    return box;
  }
  async function patchSetting(patch: Record<string, unknown>, impact?: string) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write("/settings", patch, "PATCH", epoch, impact);
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) { if (current()) { message.textContent = reason(error, "操作结果未确认，请重新读取。"); render(); } }
      finally { acting = false; }
    });
  }
  const sandboxLabels: Record<string, string> = { active: "已启用", available: "可用未启用", unavailable: "不可用", off: "未启用" };
  function workspaceWriteRow() {
    const box = el("div", "settings-workspace-write");
    const row = check("setting-workspace-write", "无沙箱时允许写入 Agent 工作目录", settings.workspaceWriteWithoutSandbox === true, value => { void setWorkspaceWrite(value); });
    const state = sandboxLabels[string(settings.workspaceSandbox)];
    box.append(row, note("沙箱：" + (state ?? "未知") + "。未启用沙箱时，Agent 命令将以当前系统账号权限运行；默认关闭，Agent 工作目录按只读生效。"));
    return box;
  }
  const connection = el("div", "acct-status");
  /** One status line plus 测试连接 (spec §6.13); server detail text is shown only when it is plain Chinese (no English words). */
  function renderStatus() {
    const reachable = knowloom.reachable === true, checked = Object.keys(knowloom).length > 0, detail = string(knowloom.detail);
    const tools = strings(knowloom.tools), server = (string(knowloom.serverName) + " " + string(knowloom.serverVersion)).trim();
    const where = settings.knowloomConfigured === true ? "个人知识服务" : "帐号知识服务";
    const info = !checked ? "尚未检查" : reachable ? [server, tools.length ? tools.length + " 个工具" : ""].filter(Boolean).join(" · ") : HAS_CJK.test(detail) && !/[A-Za-z]{3,}/u.test(detail) ? detail : "请检查地址或稍后重试";
    const line = el("span", "acct-status-text", where + (info ? " · " + info : ""));
    connection.replaceChildren(statusBadge(!checked ? "neutral" : reachable ? "ok" : "error", !checked ? "未检查" : reachable ? "可连接" : "不可连接"), line, button("测试连接", () => { void testConnection(); }));
  }
  const heading = (text: string) => { const h = sectionHeading(text); h.className += " acct-heading"; return h; };
  /** 个人知识服务地址: configured state, 轮换 and 清除地址 (only when configured), then the connection status line. */
  function knowloomBlock() {
    const configured = settings.knowloomConfigured === true, shown = string(settings.endpoint);
    const state: SecretState = { configured };
    const box = el("div", "acct-block");
    box.append(secretRow({ key: "knowloomMcpUrl", label: "个人知识服务地址", state, detail: shown && !shown.startsWith("已配置") ? shown : "", setLabel: "轮换", clearLabel: "清除地址",
      onSet: () => { void transition(() => secretForm({ id: "knowloom-url", title: configured ? "轮换知识服务地址" : "配置知识服务地址", key: "knowloomMcpUrl", label: "新的 KnowLoom MCP 地址", kind: "password", hint: "可填写含认证的地址；只写不回显，最多 2000 字符。", path: "/settings", max: 2000 })); },
      onClear: () => { void clearValue("/settings", "knowloomMcpUrl", "确认清除当前帐号的 MCP 地址？将改用帐号知识服务。"); } }));
    if (!configured) box.append(note("未配置时使用帐号知识服务。"));
    renderStatus(); box.append(connection);
    return box;
  }
  function qcaBlock() {
    const box = el("div", "acct-block");
    const address = string(integrations.qcaEndpoint), token = (integrations.qcaToken ?? { configured: false }) as SecretState;
    const row = el("div", "acct-secret-row"); row.dataset.secretRow = "qcaEndpoint";
    const actions = el("span", "acct-secret-actions");
    const edit = button(address ? "修改" : "配置", () => { void transition(() => secretForm({ id: "qca-endpoint", title: "QCA 执行器地址", key: "qcaEndpoint", label: "QCA HTTPS 地址", kind: "url", hint: "仅 HTTPS，不能含用户名、密码、查询参数或片段。", path: "/integrations", impact: "保存当前帐号的 QCA 地址？" + reconnect, initial: address, max: 2000, check: v => validQca(v) ? null : "QCA 地址必须使用 HTTPS，且不能包含认证信息、查询参数或片段。" })); });
    edit.dataset.secretAction = "set"; actions.append(edit);
    if (address) { const clear = button("清除地址", () => { void clearValue("/integrations", "qcaEndpoint", "确认清除当前帐号的 QCA 地址？" + reconnect); }); clear.dataset.secretAction = "clear"; actions.append(clear); }
    row.append(el("strong", "acct-secret-label", "QCA 地址"), el("span", "acct-secret-text mono", address || "未配置"), actions);
    box.append(row, secretRow({ key: "qcaToken", label: "QCA Token", state: token,
      onSet: () => { void transition(() => secretForm({ id: "qca-token", title: token.configured ? "轮换 QCA Token" : "配置 QCA Token", key: "qcaToken", label: "QCA Token", kind: "password", hint: "只写不回显。保存后替换原有值。", path: "/integrations", impact: "保存当前帐号的 QCA Token？" + reconnect, max: 8192 })); },
      onClear: () => { void clearValue("/integrations", "qcaToken", "确认清除当前帐号的 QCA Token？" + reconnect); } }));
    return box;
  }
  function webBlock() {
    const box = el("div", "acct-block");
    if (operator) { box.append(webAccessRow()); return box; }
    for (const [key, label] of [["exaApiKey", "Exa API Key"], ["braveApiKey", "Brave API Key"]] as const) {
      const state = (integrations[key] ?? { configured: false }) as SecretState;
      box.append(secretRow({ key, label, state,
        onSet: () => { void transition(() => secretForm({ id: "web-" + key, title: (state.configured ? "轮换 " : "配置 ") + label, key, label, kind: "password", hint: "只写不回显。保存后替换原有值。", path: "/integrations", impact: "保存当前帐号的 " + label + "？" + reconnect, max: 8192 })); },
        onClear: () => { void clearValue("/integrations", key, `确认清除当前帐号的 ${label}？` + reconnect); } }));
    }
    return box;
  }
  function render() {
    content.replaceChildren();
    if (category === "models") {
      if (operator && modelsManaged && platformModels) { content.append(platformModels.node); return; }
      const toolbar = el("div", "table-toolbar");
      if (modelsManaged) toolbar.append(button("前往平台供给", () => { if (current()) ctx.navigate("#supply/offer"); }, "button primary"));
      else toolbar.append(button("添加供应商", () => { void transition(() => providerForm()); }, "button primary"));
      toolbar.append(button("添加模型", () => { void transition(() => modelForm()); }));
      content.append(toolbar, ...(modelsManaged ? [note("模型供应商已由平台供给统一管理。")] : []), sectionHeading("模型供应商"));
      const table = el("table", "agents-table fluid"), head = el("tr"); for (const label of ["供应商", "地址 / 格式", "凭据", "操作"]) head.append(el("th", "", label)); table.append(head);
      for (const [id, p] of Object.entries(providers)) {
        const row = el("tr"), actions = el("td"); if (!p.shared) actions.append(button("编辑供应商 " + id, () => { void transition(() => providerForm(id)); }), button("刷新模型列表 " + id, () => { void modelAction("provider", id, "refresh"); }), button("发现模型 " + id, () => { void modelAction("provider", id, "discover"); }), button("导入模型 " + id, () => { void modelAction("provider", id, "import"); }), button("删除供应商 " + id, () => { void modelAction("provider", id, "delete"); }));
        row.append(el("td", "", (p.label || id) + " · " + id), el("td", "mono", p.shared ? "平台共享 · 地址由平台管理" : (endpoint(p.base_url) || "默认地址") + " · " + (p.api_format || "openai")), el("td", "", p.shared ? "平台共享凭据" : p.credential_status === "available" ? "凭据已配置" : p.credential_status === "missing" ? "凭据缺失" : "未设置 API Key"), actions); table.append(row);
      }
      content.append(tableScroll(table)); if (!Object.keys(providers).length) content.append(note("尚无供应商，请先添加。")); content.append(sectionHeading("模型目录"));
      const modelTable = el("table", "agents-table fluid model-table model-catalog"), titles = el("tr"); for (const label of ["模型", "供应商 / 上游", "能力", "测试状态", "操作"]) titles.append(el("th", "", label)); modelTable.append(titles);
      for (const [id, m] of Object.entries(catalog)) {
        const row = el("tr"), actions = el("td", "model-actions"); row.dataset.modelId = id; if (!m.shared) actions.append(button("编辑", () => { void transition(() => modelForm(id)); })); actions.append(button("测试", () => { void modelAction("model", id, "test"); })); if (!m.shared) actions.append(button("删除", () => { void modelAction("model", id, "delete"); }));
        const name = el("td", "model-name", m.label || m.model || id); name.title = id;
        const upstream = el("td", "mono", providerLabel(m.provider, providers[m.provider]?.label) + " / " + m.model + (m.shared ? " · 平台共享" : "")); upstream.title = m.provider + " / " + m.model + (m.shared ? " · 平台共享（仅可测试）" : "");
        const capabilities = el("td", "model-capabilities", (m.capabilities ?? []).map(key => capabilityLabels[key] || key).join("、")); capabilities.title = (m.capabilities ?? []).join("、");
        const state = testResults.get(id) ?? checkedState(m.capability_checks), stateCell = el("td");
        stateCell.append(el("span", "model-test-state " + state, testingModel === id ? "测试中…" : { untested: "— 未测试", passed: "✓ 通过", failed: "✕ 失败" }[state]));
        row.append(name, upstream, capabilities, stateCell, actions); modelTable.append(row);
      }
      const catalogWrap = tableScroll(modelTable); catalogWrap.className = "table-scroll model-catalog-wrap"; content.append(catalogWrap); if (!Object.keys(catalog).length) content.append(note("模型目录为空，可发现并导入或手动添加模型。"));
    } else if (category === "settings") {
      const skillSources = el("p", "hint acct-web-note");
      skillSources.append("Skill 来源主机与发现目录（skillRoots / skillSourceHosts）在 供给 → Skill 库 中维护：", button("前往 Skill 库", () => { if (current()) ctx.navigate("#supply/skill-library"); }, "text-btn"));
      content.append(heading("并发与编程简报"), formHost, heading("沙箱"), workspaceWriteRow(), heading("钉钉帐号"), autoProvisionRow(), heading("隔离"), isolationRow(), heading("代码仓库主机"), gitReposRow(), heading("知识服务地址"), knowloomBlock(), heading("QCA 执行器"), qcaBlock(), heading("Skill 来源"), skillSources);
      if (!form) settingsForm();
    } else if (category === "account") {
      const link = el("p", "hint acct-web-note");
      link.append("密码（可选）和钉钉身份在「我的账号」中查看与设置：", button("前往我的账号", () => { if (current()) ctx.navigate("#account"); }, "text-btn"));
      content.append(heading("密码（可选）"), note("钉钉创建的帐号无需密码即可使用；设置后也可以在控制台用用户名和密码登录。"), heading("钉钉身份"), note("已关联的钉钉身份可以在「我的账号」中查看和解除。"), link);
    } else {
      const link = el("p", "hint acct-web-note");
      link.append(operator ? "单个会话可在「会话管理」中改为开启或关闭：" : "单个会话能否访问外网，在该会话上开关：", button("前往会话", () => { if (current()) ctx.navigate(operator ? "#rooms" : "#channels/sessions"); }, "text-btn"));
      content.append(heading(operator ? "网页访问" : "搜索服务密钥"), webBlock(), link);
    }
  }
  async function refresh() { if (!current()) return; if (recoverModel) return recoverModel(); await transition(async () => { try { await load(); } catch { /* Read failure is shown locally. */ } }); }
  async function choose(target: Category) { await transition(async () => { category = target; paintTabs(); content.replaceChildren(); try { await load(); } catch { /* Read failure is shown locally. */ } }); }
  const tabButtons = new Map<Category, HTMLButtonElement>();
  function paintTabs() {
    for (const [key, tab] of tabButtons) {
      const on = key === category;
      tab.className = on ? "vs-tab active" : "vs-tab";
      tab.setAttribute("aria-selected", String(on));
    }
  }
  const tabList: ReadonlyArray<readonly [Category, string]> = operator
    ? [["models", "模型与供应商"], ["settings", "运行设置"], ["web", "网页访问"]]
    : [["models", "模型与供应商"], ["web", "网页搜索"], ["account", "帐号与密码"]];
  if (!routedCategory) for (const [key, label] of tabList) {
    const tab = button(label, () => { void choose(key); }, "vs-tab"); tab.setAttribute("role", "tab"); tab.dataset.tab = key; tabButtons.set(key, tab); tabs.append(tab);
  }
  paintTabs();
  return { node, isBusy: busy, isDirty: () => !!form?.isDirty() || !!platformModels?.isDirty?.(), refresh,
    async beforeLeave() {
      if (!current()) return true; if (busy()) return false;
      switching = true; const ticket = ++actionEpoch;
      try {
        const allowed = await leaveForm();
        if (!current()) return true; if (!allowed || ticket !== actionEpoch) return false;
        clearForm(); clearReport(); return true;
      } finally { switching = false; }
    },
    dispose,
  };
}
