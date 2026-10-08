import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, input, note, sectionHeading, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormValues } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";

type Provider = { label: string; base_url: string; api_format: string; credential_status: string; shared: boolean };
type Model = { provider: string; model: string; label: string; api_format: string; capabilities?: string[]; coding_ready: boolean; shared: boolean };
type RecordValue = Record<string, unknown>;
type Category = "models" | "settings";
type SkillRootRow = { id: string; label: string; path: string; error: string };
type ImportModel = { modelId: string; upstreamModel: string; label: string };
type ImportPlan = { providerId: string; token: string; epoch: number; missing: ImportModel[]; selected: Set<string>; used: boolean; controls: HTMLFieldSetElement };
const record = (value: unknown): RecordValue => typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordValue : {};
const string = (value: unknown) => typeof value === "string" ? value : "";
const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
const text = (v: FormValues, key: string) => String(v[key] ?? "").trim();
const formats: Array<[string, string]> = [["openai", "OpenAI 兼容"], ["openai-responses", "OpenAI Responses"], ["anthropic", "Anthropic"]];
function endpoint(value: unknown) {
  const raw = string(value); if (!raw) return "";
  try { const url = new URL(raw); return url.username || url.password || url.search || url.hash ? "已配置（认证地址不回显）" : raw; }
  catch { return "已配置（地址不回显）"; }
}

export function createSettingsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), tabs = el("div", "table-toolbar"), content = el("div"), editor = el("div"), report = el("section", "panel"), message = status();
  node.dataset.design = "v2";
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "设置"));
  titleWrap.append(titleLine, note("模型目录与高级运行参数；凭据只写不回显。个人身份与授权请前往我的账号。"));
  header.append(titleWrap);
  node.append(header, tabs, message, content, editor, report); report.hidden = true;
  let category: Category = "models", disposed = false, loading = false, acting = false, switching = false, locked = false;
  let loadEpoch = 0, actionEpoch = 0, editorEpoch = 0, reportEpoch = 0;
  let importPlan: ImportPlan | undefined;
  // Skill roots are server-validated; the draft survives re-render so a rejected add keeps what was typed.
  let skillRoots: SkillRootRow[] = [], rootDraft = { label: "", id: "", path: "" }, rootDraftError = "";
  let providers: Record<string, Provider> = {}, catalog: Record<string, Model> = {}, settings: RecordValue = {}, knowloom: RecordValue = {};
  let form: ReturnType<typeof createFeatureForm> | undefined;
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  function dispose() { disposed = true; loadEpoch++; actionEpoch++; clearForm(); clearReport(); providers = {}; catalog = {}; settings = {}; knowloom = {}; skillRoots = []; rootDraft = { label: "", id: "", path: "" }; node.replaceChildren(); }
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || identity !== ctx.session.user?.userId || operator !== ctx.session.operator) { dispose(); return false; }
    return true;
  }
  const busy = () => loading || acting || switching || !!form?.isBusy();
  function guard(epoch?: number) { ctx.guard(); if (!current() || (epoch !== undefined && epoch !== editorEpoch)) throw new DOMException("页面已失效", "AbortError"); }
  function clearForm() { editorEpoch++; form?.dispose(); form = undefined; editor.replaceChildren(); }
  function clearReport() {
    reportEpoch++;
    if (importPlan) { importPlan.token = ""; importPlan.used = true; importPlan.selected.clear(); importPlan.controls.disabled = true; }
    importPlan = undefined; report.replaceChildren(); report.hidden = true;
  }
  async function leaveForm() {
    try { return !form || await form.beforeLeave(); }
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
    guard(epoch); if (locked) throw new ApiError(0, "reload_required", "上次操作结果未确认，请先重新读取；不会自动重发。");
    if (impact && !await confirm(impact)) throw new ApiError(0, "cancelled", "已取消，输入的密钥已清空。");
    guard(epoch);
    try { return await ctx.request(path, { method, body }); }
    catch { if (current()) { locked = true; message.textContent = "操作结果未确认，请重新读取并核对；不会自动重发。"; } throw new Error("操作未确认"); }
  }
  async function readKnowloom(ticket: number) {
    try {
      const data = record(await ctx.request("/knowloom/status"));
      if (!current() || ticket !== loadEpoch) return;
      const detail = string(data.detail).replace(/https?:\/\/[^\s]+/gu, value => endpoint(value));
      knowloom = { endpoint: endpoint(data.endpoint), reachable: data.reachable === true, serverName: string(data.serverName), serverVersion: string(data.serverVersion), tools: strings(data.tools), detail };
    } catch { if (current() && ticket === loadEpoch) knowloom = { reachable: false, detail: "连接检测失败，请重新测试。" }; }
  }
  async function load(renderPage = true) {
    if (!current()) return;
    const ticket = ++loadEpoch, target = category; loading = true;
    try {
      const data = record(await ctx.request("/" + target));
      if (!current() || ticket !== loadEpoch || target !== category) return;
      if (target === "models") {
        providers = Object.fromEntries(Object.entries(record(data.providers)).map(([id, value]) => { const p = record(value); return [id, { label: string(p.label), base_url: p.shared === true ? "" : string(p.base_url), api_format: string(p.api_format), credential_status: string(p.credential_status), shared: p.shared === true }]; }));
        catalog = Object.fromEntries(Object.entries(record(data.catalog)).map(([id, value]) => { const m = record(value); return [id, { provider: string(m.provider), model: string(m.model), label: string(m.label), api_format: string(m.api_format), ...(Array.isArray(m.capabilities) ? { capabilities: strings(m.capabilities) } : {}), coding_ready: m.coding_ready === true, shared: m.shared === true || providers[string(m.provider)]?.shared === true }]; }));
      } else {
        // Authenticated URLs are write-only drafts, never retained in page state.
        settings = { schemaVersion: data.schemaVersion, webAccessEnabled: data.webAccessEnabled === true, endpoint: endpoint(data.knowloomMcpUrl), maxConcurrentInbox: data.maxConcurrentInbox, codingBriefTimeoutMs: data.codingBriefTimeoutMs, codingBriefSettlementMarginMs: data.codingBriefSettlementMarginMs };
        const stale = new Map((Array.isArray(data.skillRootStatus) ? data.skillRootStatus : []).map(record).map(row => [string(row.id), row.ok === true ? "" : string(row.error)] as const));
        skillRoots = (Array.isArray(data.skillRoots) ? data.skillRoots : []).map(record).map(row => ({ id: string(row.id), label: string(row.label), path: string(row.path), error: stale.get(string(row.id)) ?? "" }));
        await readKnowloom(ticket);
      }
      if (!current() || ticket !== loadEpoch || target !== category) return;
      locked = false; message.textContent = ""; if (renderPage) render();
    } catch { if (current() && ticket === loadEpoch) { locked = true; message.textContent = "设置读取失败，请重新读取。"; } throw new Error("读取失败"); }
    finally { if (ticket === loadEpoch) loading = false; }
  }
  function open(definition: FeatureFormDefinition) {
    const epoch = editorEpoch; let completed = false;
    // Completion can replace the editor without cancelling save-and-leave.
    form = createFeatureForm({ ...ctx, isCurrent: () => current() && (completed || epoch === editorEpoch), guard: () => guard(epoch) }, { ...definition, async onSaved() {
      await load(false); if (!current() || epoch !== editorEpoch) return; completed = true; clearForm(); render();
    } }); editor.append(form.node);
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
    open({ id: "model", title: m ? "编辑模型 · " + id : "添加模型", fields: [
      { key: "modelId", label: "模型 ID", required: true, disabled: !!m }, { key: "providerId", label: "供应商", kind: "select", options: choices, required: true },
      { key: "upstreamModel", label: "上游模型名", required: true }, { key: "label", label: "显示名称" },
      { key: "apiFormat", label: "模型 API 格式", kind: "select", options: [["", "自动探测 / 保留已学习值"], ...formats], hint: "当前格式：" + (m?.api_format || "自动探测") + "；只有显式选择才覆盖，不改变已学习来源。" },
    ], initial: { modelId: id ?? "", providerId: m?.provider ?? "", upstreamModel: m?.model ?? "", label: m?.label ?? "", apiFormat: "" }, validate(v) {
      if (text(v, "modelId").length > 128 || text(v, "providerId").length > 128 || text(v, "upstreamModel").length > 500 || text(v, "label").length > 200) return "模型标识、上游名称或显示名称超过长度限制。";
      if (providers[text(v, "providerId")]?.shared || catalog[text(v, "modelId")]?.shared) return "平台共享模型及其供应商不可修改。";
      if (!choices.some(([key]) => key && key === v.providerId)) return "请选择有效的私人供应商。";
      if (v.apiFormat && !formats.some(([key]) => key === v.apiFormat)) return "请选择有效 API 格式。";
      return null;
    }, async submit(v) {
      await write("/models/" + encodeURIComponent(id ?? text(v, "modelId")), { providerId: text(v, "providerId"), upstreamModel: text(v, "upstreamModel"), label: text(v, "label"), ...(v.apiFormat ? { apiFormat: text(v, "apiFormat") } : {}), ...(m?.capabilities !== undefined ? { capabilities: [...m.capabilities] } : {}) }, "PUT", epoch);
    } });
  }
  function settingsForm() {
    const epoch = editorEpoch;
    open({ id: "settings", title: "运行设置", fields: [
      { key: "knowloomMcpUrl", label: "新的 KnowLoom MCP 地址", kind: "password", hint: "可填写含认证的地址；只写不回显。空白保留，使用单独按钮清除地址。最多 2000 字符。" },
      { key: "maxConcurrentInbox", label: "群聊并发数", kind: "number", required: true, min: "1", max: "32", step: "1", hint: "立即生效；同一人的连续提问仍按顺序处理。" },
      { key: "codingBriefTimeoutMs", label: "编程简报超时（毫秒）", kind: "number", required: true, min: "1000", max: "300000", step: "1" },
      { key: "codingBriefSettlementMarginMs", label: "编程简报结算余量（毫秒）", kind: "number", required: true, min: "0", max: "60000", step: "1" },
    ], initial: { maxConcurrentInbox: String(settings.maxConcurrentInbox ?? ""), codingBriefTimeoutMs: String(settings.codingBriefTimeoutMs ?? ""), codingBriefSettlementMarginMs: String(settings.codingBriefSettlementMarginMs ?? "") }, validate(v) {
      for (const [key, min, max] of [["maxConcurrentInbox", 1, 32], ["codingBriefTimeoutMs", 1000, 300000], ["codingBriefSettlementMarginMs", 0, 60000]] as const) { const n = Number(v[key]); if (!Number.isInteger(n) || n < min || n > max) return "请按字段范围填写整数。"; }
      return text(v, "knowloomMcpUrl").length > 2000 ? "MCP 地址不能超过 2000 字符。" : null;
    }, async submit(v) {
      await write("/settings", { maxConcurrentInbox: Number(v.maxConcurrentInbox), codingBriefTimeoutMs: Number(v.codingBriefTimeoutMs), codingBriefSettlementMarginMs: Number(v.codingBriefSettlementMarginMs), ...(text(v, "knowloomMcpUrl") ? { knowloomMcpUrl: text(v, "knowloomMcpUrl") } : {}) }, "PATCH", epoch);
    } });
  }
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
  async function importProvider(id: string, epoch: number) {
    let displayedEpoch = reportEpoch, received = false;
    try {
      // Explicit regeneration rereads uncertain state, never replays a decision.
      if (locked) await load(false);
      guard(epoch); if (!currentReport(displayedEpoch)) return;
      if (!privateProvider(id)) { unconfirmedImport(id, "供应商已变化或由平台共享，不能执行导入。请重新读取。"); return; }
      const response = await write("/models/providers/" + encodeURIComponent(id) + "/import", { refresh: false }, "POST", epoch);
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
    clearReport(); report.hidden = false; report.append(el("h2", "", title)); const data = record(result);
    if (kind === "test") {
      const outcome = string(data.status), labels: Record<string, string> = { ok: "通过", partial: "部分通过", failed: "失败" };
      report.append(note("探测状态：" + (labels[outcome] ?? "未知") + " · " + (labels[outcome] ? outcome : "unknown")), note("编程就绪：" + (data.coding_ready === true ? "是" : "否")), note("能力：" + (strings(data.capabilities).join("、") || "无")));
      const checks = record(data.checks), names = [["connectivity", "连接"], ["streaming", "流式输出"], ["tool_call", "工具调用"], ["parallel_tools", "并行工具"]] as const;
      for (const [key, label] of names) { const value = string(checks[key]); report.append(note(label + "：" + (["passed", "failed", "not_tested"].includes(value) ? value : "未知"))); }
      report.append(el("pre", "mono", string(data.sample).slice(0, 500)));
    } else {
      const rows = Array.isArray(data.models) ? data.models.map(record) : [];
      report.append(note("发现 " + rows.length + " 个模型"));
      for (const row of rows) report.append(note((string(row.label) || string(row.upstream_model)) + " · " + string(row.upstream_model), "mono"));
      if (!rows.length) report.append(note("服务未返回模型条目。"));
    }
    report.append(button("关闭结果", clearReport));
  }
  async function modelAction(kind: "provider" | "model", id: string, action: "delete" | "discover" | "import" | "test") {
    if (kind === "provider" ? providers[id]?.shared : catalog[id]?.shared && action !== "test") return;
    await transition(async () => {
      const epoch = editorEpoch; acting = true; let received = false;
      try {
        if (action === "import") { await importProvider(id, epoch); return; }
        const impact = action === "test" ? `确认测试模型 ${id}？此操作会实际调用模型，可能产生费用，并更新探测能力。` : action === "delete" ? `删除${kind === "provider" ? "供应商" : "模型"} ${id}？${kind === "provider" ? "名下模型和凭据将一并移除。" : "将从目录移除，影响引用此模型的 Agent。"}` : undefined;
        const response = await write("/models/" + (kind === "provider" ? "providers/" : "") + encodeURIComponent(id) + "/" + action, {}, "POST", epoch, impact);
        guard(epoch); received = true;
        if (action !== "delete") showReport((action === "test" ? "测试结果 · " : "发现结果 · ") + id, response, action);
        if (action !== "discover") await load(false);
        guard(epoch); render();
        if (action === "delete") message.textContent = "已删除。";
      } catch (error) { if (current()) message.textContent = error instanceof ApiError ? error.message : received ? "操作已返回，但重新读取失败；请核对已有结果，不要重复执行。" : "操作未完成，请重新读取并核对状态。"; }
      finally { acting = false; }
    });
  }
  async function clearSetting() {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write("/settings", { knowloomMcpUrl: "" }, "PATCH", epoch, "确认清除当前帐号的 MCP 地址？将改用帐号知识服务。");
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) { if (current()) { message.textContent = error instanceof ApiError ? error.message : "清除结果未确认，请重新读取。"; render(); } }
      finally { acting = false; }
    });
  }
  async function testConnection() {
    if (!current() || busy()) return; acting = true; const ticket = ++loadEpoch;
    try { await readKnowloom(ticket); if (current() && ticket === loadEpoch) renderStatus(); } finally { acting = false; }
  }
  const rootProblems: Record<string, string> = { skill_root_invalid_path: "路径必须是规范的绝对路径。", skill_root_missing: "目录不存在。", skill_root_not_directory: "该路径不是目录。", skill_root_symlink: "路径含符号链接，不允许使用。", skill_root_private: "不能使用 VoxLoom 私有数据目录或其子目录。", skill_root_duplicate: "ID 或路径与其他根目录重复。" };
  // Ids are lowercase ascii; a label without any (for example Chinese) falls back to "root", made unique by suffix.
  function deriveRootId(label: string) {
    const base = label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 28).replace(/-+$/u, "") || "root";
    let candidate = base, n = 2; while (skillRoots.some(row => row.id === candidate)) candidate = base + "-" + n++;
    return candidate;
  }
  // A 400 means the server rejected before writing anything; any other failure leaves the outcome unknown.
  async function saveSkillRoots(next: Array<{ id: string; label: string; path: string }>, adding: boolean) {
    if (!current() || busy() || locked) return; acting = true; const epoch = editorEpoch;
    skillRoots.forEach(row => { row.error = ""; }); rootDraftError = "";
    try {
      guard(epoch); await ctx.request("/settings", { method: "PATCH", body: { skillRoots: next } }); guard(epoch);
      if (adding) rootDraft = { label: "", id: "", path: "" };
      await load(false); guard(epoch); render();
    } catch (error) {
      if (!current()) return;
      const rejected = error as Partial<ApiError> | null;
      if (rejected?.status === 400 && typeof rejected.index === "number") {
        const { index, message: reason = "" } = rejected;
        // The index addresses the submitted list: the appended row is the new draft, others are listed rows.
        const existing = adding && index === next.length - 1 ? undefined : skillRoots.find(item => item.id === next[index]?.id);
        if (existing) existing.error = reason; else rootDraftError = reason;
      } else { locked = true; message.textContent = "操作结果未确认，请重新读取并核对；不会自动重发。"; }
      render();
    } finally { acting = false; }
  }
  function renderSkillRoots() {
    const panel = el("section", "panel"), title = el("div", "panel-title"); title.append(el("h2", "", "Skill 根目录"));
    panel.append(title, note("这里配置的目录会作为“授权来源”出现在每个 Agent 的 Skill 选择器中；仅限服务器上的非私有目录，最多 16 个。"));
    const table = el("table", "agents-table fluid"), head = el("tr"); for (const label of ["ID", "名称", "路径", "状态", "操作"]) head.append(el("th", "", label)); table.append(head);
    for (const row of skillRoots) {
      const actions = el("td"); actions.append(button("删除根目录 " + row.id, () => { void saveSkillRoots(skillRoots.filter(item => item.id !== row.id).map(({ id, label, path }) => ({ id, label, path })), false); }));
      const state = el("td", "", row.error ? (rootProblems[row.error] ?? row.error) : "可用"); if (row.error) state.setAttribute("role", "alert");
      const tr = el("tr"); tr.append(el("td", "mono", "cfg-" + row.id), el("td", "", row.label), el("td", "mono", row.path), state, actions); table.append(tr);
    }
    panel.append(tableScroll(table)); if (!skillRoots.length) panel.append(note("尚未配置 Skill 根目录。"));
    const label = input("skillroot-label", rootDraft.label), id = input("skillroot-id", rootDraft.id), path = input("skillroot-path", rootDraft.path);
    label.addEventListener("input", () => { rootDraft.label = label.value; }); id.addEventListener("input", () => { rootDraft.id = id.value; }); path.addEventListener("input", () => { rootDraft.path = path.value; });
    const error = el("p", "message", rootDraftError); error.setAttribute("role", "alert");
    panel.append(field("名称", label), field("ID（可留空，自动由名称生成）", id, "小写字母、数字和连字符，最多 32 位。"), field("绝对路径", path, "必须是已存在、规范的目录路径，不能含符号链接。"), error, button("添加根目录", () => {
      const l = rootDraft.label.trim(), p = rootDraft.path.trim(), i = rootDraft.id.trim() || deriveRootId(l);
      if (!l || l.length > 60 || !p || p.length > 1024) { rootDraftError = "请填写名称（最多 60 字）和路径。"; render(); return; }
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/u.test(i)) { rootDraftError = "ID 只能含小写字母、数字和连字符，最多 32 位。"; render(); return; }
      if (skillRoots.length >= 16) { rootDraftError = "最多配置 16 个根目录。"; render(); return; }
      void saveSkillRoots([...skillRoots.map(({ id: a, label: b, path: c }) => ({ id: a, label: b, path: c })), { id: i, label: l, path: p }], true);
    }, "button primary"));
    return panel;
  }
  const connection = el("section", "panel");
  function renderStatus() { const title = el("div", "panel-title"); title.append(el("h2", "", "KnowLoom 连接状态")); connection.replaceChildren(title, note("地址：" + (string(knowloom.endpoint) || string(settings.endpoint) || "帐号知识服务")), note(knowloom.reachable ? "可连接" : "不可连接"), note("服务：" + string(knowloom.serverName) + " " + string(knowloom.serverVersion)), note("工具：" + strings(knowloom.tools).join("、")), note("详情：" + string(knowloom.detail)), button("测试连接", () => { void testConnection(); })); }
  function render() {
    content.replaceChildren();
    if (category === "models") {
      const toolbar = el("div", "table-toolbar"); toolbar.append(button("添加供应商", () => { void transition(() => providerForm()); }, "button primary"), button("添加模型", () => { void transition(() => modelForm()); })); content.append(toolbar, sectionHeading("模型供应商"));
      const table = el("table", "agents-table fluid"), head = el("tr"); for (const label of ["供应商", "地址 / 格式", "凭据", "操作"]) head.append(el("th", "", label)); table.append(head);
      for (const [id, p] of Object.entries(providers)) {
        const row = el("tr"), actions = el("td"); if (!p.shared) actions.append(button("编辑供应商 " + id, () => { void transition(() => providerForm(id)); }), button("发现模型 " + id, () => { void modelAction("provider", id, "discover"); }), button("导入模型 " + id, () => { void modelAction("provider", id, "import"); }), button("删除供应商 " + id, () => { void modelAction("provider", id, "delete"); }));
        row.append(el("td", "", (p.label || id) + " · " + id), el("td", "mono", p.shared ? "平台共享 · 地址由平台管理" : (endpoint(p.base_url) || "默认地址") + " · " + (p.api_format || "openai")), el("td", "", p.shared ? "平台共享凭据" : p.credential_status === "available" ? "凭据已配置" : p.credential_status === "missing" ? "凭据缺失" : "未设置 API Key"), actions); table.append(row);
      }
      content.append(tableScroll(table)); if (!Object.keys(providers).length) content.append(note("尚无供应商，请先添加。")); content.append(sectionHeading("模型目录"));
      const modelTable = el("table", "agents-table fluid"), titles = el("tr"); for (const label of ["模型", "供应商 / 上游", "能力", "操作"]) titles.append(el("th", "", label)); modelTable.append(titles);
      for (const [id, m] of Object.entries(catalog)) {
        const row = el("tr"), actions = el("td"); if (!m.shared) actions.append(button("编辑模型 " + id, () => { void transition(() => modelForm(id)); })); actions.append(button("测试模型 " + id, () => { void modelAction("model", id, "test"); })); if (!m.shared) actions.append(button("删除模型 " + id, () => { void modelAction("model", id, "delete"); }));
        row.append(el("td", "", (m.label || m.model || id) + " · " + id), el("td", "mono", m.provider + " / " + m.model + (m.shared ? " · 平台共享（仅可测试）" : "")), el("td", "", (m.coding_ready ? "编程就绪 · " : "") + (m.capabilities ?? []).join("、")), actions); modelTable.append(row);
      }
      content.append(tableScroll(modelTable)); if (!Object.keys(catalog).length) content.append(note("模型目录为空，可发现并导入或手动添加模型。"));
    } else if (category === "settings") {
      content.append(note("配置版本：" + String(settings.schemaVersion ?? "未知") + " · 网页访问：" + (settings.webAccessEnabled ? "已启用（只读）" : "未启用（只读）")), button("清除 MCP 地址", () => { void clearSetting(); })); renderStatus(); content.append(connection, renderSkillRoots()); if (!form) settingsForm();
    }
  }
  async function refresh() { if (!current()) return; await transition(async () => { try { await load(); } catch { /* Read failure is shown locally. */ } }); }
  async function choose(target: Category) { await transition(async () => { category = target; content.replaceChildren(); try { await load(); } catch { /* Read failure is shown locally. */ } }); }
  tabs.append(button("模型与供应商", () => { void choose("models"); }), button("我的账号", () => { if (current()) ctx.navigate("#account"); }), button("运行设置", () => { void choose("settings"); }), button("重新读取", () => { void refresh(); }));
  return { node, isBusy: busy, isDirty: () => !!form?.isDirty(), refresh,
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
