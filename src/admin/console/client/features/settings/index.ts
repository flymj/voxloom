import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, note, sectionHeading, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FeatureFormDefinition, type FormValues } from "../../ui/feature-form.ts";
import { createSecondaryPanel } from "../../ui/secondary-panel.ts";
import { ApiError } from "../../core/errors.ts";
import { providerLabel } from "../../ui/provider-label.ts";

type Provider = { label: string; base_url: string; api_format: string; credential_status: string; shared: boolean };
type Model = { provider: string; model: string; label: string; api_format: string; capabilities?: string[]; coding_ready: boolean; shared: boolean; capability_checks: RecordValue };
type RecordValue = Record<string, unknown>;
type Category = "models" | "settings";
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
const formats: Array<[string, string]> = [["openai", "OpenAI 兼容"], ["openai-responses", "OpenAI Responses"], ["anthropic", "Anthropic"]];
function endpoint(value: unknown) {
  const raw = string(value); if (!raw) return "";
  try { const url = new URL(raw); return url.username || url.password || url.search || url.hash ? "已配置（认证地址不回显）" : raw; }
  catch { return "已配置（地址不回显）"; }
}

export function createSettingsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), tabs = el("div", "table-toolbar"), content = el("div"), editor = el("div"), report = el("section", "panel"), message = status();
  node.dataset.design = "v2";
  const testPanel = createSecondaryPanel({ title: "模型测试" });
  const testResults = new Map<string, TestState>();
  let testingModel: string | undefined;
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "设置"));
  titleWrap.append(titleLine, note("模型目录与高级运行参数；凭据只写不回显。个人身份与授权请前往头像菜单的「我的账号」。"));
  // 重新读取 lives in the page header, not in the tab row.
  const reread = button("重新读取", () => { void refresh(); });
  header.append(titleWrap, reread);
  node.append(header, tabs, message, content, editor, report); report.hidden = true;
  let category: Category = "models", disposed = false, loading = false, acting = false, switching = false, locked = false;
  let loadEpoch = 0, actionEpoch = 0, editorEpoch = 0, reportEpoch = 0;
  let importPlan: ImportPlan | undefined;
  let providers: Record<string, Provider> = {}, catalog: Record<string, Model> = {}, settings: RecordValue = {}, knowloom: RecordValue = {};
  let form: ReturnType<typeof createFeatureForm> | undefined;
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  function dispose() { disposed = true; loadEpoch++; actionEpoch++; clearForm(); clearReport(); providers = {}; catalog = {}; settings = {}; knowloom = {}; testResults.clear(); node.replaceChildren(); }
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || identity !== ctx.session.user?.userId || operator !== ctx.session.operator) { dispose(); return false; }
    return true;
  }
  const busy = () => loading || acting || switching || !!form?.isBusy();
  function guard(epoch?: number) { ctx.guard(); if (!current() || (epoch !== undefined && epoch !== editorEpoch)) throw new DOMException("页面已失效", "AbortError"); }
  function clearForm() { editorEpoch++; form?.dispose(); form = undefined; editor.replaceChildren(); }
  function clearReport() {
    reportEpoch++; testPanel.close();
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
        catalog = Object.fromEntries(Object.entries(record(data.catalog)).map(([id, value]) => { const m = record(value); return [id, { provider: string(m.provider), model: string(m.model), label: string(m.label), api_format: string(m.api_format), ...(Array.isArray(m.capabilities) ? { capabilities: strings(m.capabilities) } : {}), capability_checks: record(m.capability_checks), coding_ready: m.coding_ready === true, shared: m.shared === true || providers[string(m.provider)]?.shared === true }]; }));
      } else {
        // Authenticated URLs are write-only drafts, never retained in page state.
        settings = { schemaVersion: data.schemaVersion, webAccessEnabled: data.webAccessEnabled === true, endpoint: endpoint(data.knowloomMcpUrl), maxConcurrentInbox: data.maxConcurrentInbox, codingBriefTimeoutMs: data.codingBriefTimeoutMs, codingBriefSettlementMarginMs: data.codingBriefSettlementMarginMs, workspaceWriteWithoutSandbox: data.workspaceWriteWithoutSandbox === true, workspaceSandbox: string(data.workspaceSandbox) };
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
    const capabilityChoices: Array<[string, string]> = [["text_generation", "文本生成"], ["streaming", "流式输出"], ["tool_use", "工具调用"], ["parallel_tools", "并行工具调用"], ["reasoning", "推理"], ["image_input", "图片输入"], ["image_generation", "图片生成"], ["audio_input", "音频输入"], ["audio_output", "音频输出"], ["pdf_input", "PDF 输入"], ["structured_output", "结构化输出"]];
    for (const capability of m?.capabilities ?? []) if (!capabilityChoices.some(([key]) => key === capability)) capabilityChoices.push([capability, capability]);
    const initialCapabilities = m?.capabilities ?? ["text_generation", "streaming", "tool_use"];
    open({ id: "model", title: m ? "编辑模型 · " + id : "添加模型", fields: [
      { key: "modelId", label: "模型 ID", required: true, disabled: !!m }, { key: "providerId", label: "供应商", kind: "select", options: choices, required: true },
      { key: "upstreamModel", label: "上游模型名", required: true }, { key: "label", label: "显示名称" },
      { key: "capabilities", label: "能力", kind: "multiselect", options: capabilityChoices },
      { key: "apiFormat", label: "模型 API 格式", kind: "select", options: [["", "自动探测 / 保留已学习值"], ...formats], hint: "当前格式：" + (m?.api_format || "自动探测") + "；只有显式选择才覆盖，不改变已学习来源。" },
    ], initial: { modelId: id ?? "", providerId: m?.provider ?? "", upstreamModel: m?.model ?? "", label: m?.label ?? "", apiFormat: "", capabilities: JSON.stringify(initialCapabilities) }, validate(v) {
      if (text(v, "modelId").length > 128 || text(v, "providerId").length > 128 || text(v, "upstreamModel").length > 500 || text(v, "label").length > 200) return "模型标识、上游名称或显示名称超过长度限制。";
      if (providers[text(v, "providerId")]?.shared || catalog[text(v, "modelId")]?.shared) return "平台共享模型及其供应商不可修改。";
      if (!choices.some(([key]) => key && key === v.providerId)) return "请选择有效的私人供应商。";
      if (v.apiFormat && !formats.some(([key]) => key === v.apiFormat)) return "请选择有效 API 格式。";
      return null;
    }, async submit(v) {
      await write("/models/" + encodeURIComponent(id ?? text(v, "modelId")), { providerId: text(v, "providerId"), upstreamModel: text(v, "upstreamModel"), label: text(v, "label"), ...(v.apiFormat ? { apiFormat: text(v, "apiFormat") } : {}), capabilities: JSON.parse(text(v, "capabilities")) as string[] }, "PUT", epoch);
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
  async function modelAction(kind: "provider" | "model", id: string, action: "delete" | "discover" | "import" | "test") {
    if (kind === "provider" ? providers[id]?.shared : catalog[id]?.shared && action !== "test") return;
    await transition(async () => {
      const epoch = editorEpoch; acting = true; let received = false;
      try {
        if (action === "import") { await importProvider(id, epoch); return; }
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
        message.textContent = error instanceof ApiError ? error.message : received ? "操作已返回，但重新读取失败；请核对已有结果，不要重复执行。" : "操作未完成，请重新读取并核对状态。";
        if (action === "test" && testingModel && !received) { testPanel.fill([note(id, "mono"), note("测试结果未确认，请重新读取核对；不会自动重试。", "status error")], [button("关闭结果", () => testPanel.close())]); }
      } }
      finally { acting = false; testingModel = undefined; if (current()) render(); }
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
  async function setWorkspaceWrite(next: boolean) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write("/settings", { workspaceWriteWithoutSandbox: next }, "PATCH", epoch, next ? "Agent 命令将以当前系统账号权限运行，可访问该账号能访问的一切。确认启用？" : undefined);
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) { if (current()) { message.textContent = error instanceof ApiError ? error.message : "操作结果未确认，请重新读取。"; render(); } }
      finally { acting = false; }
    });
  }
  async function setWebAccess(next: boolean) {
    await transition(async () => {
      const epoch = editorEpoch; acting = true;
      try {
        await write("/settings", { webAccessEnabled: next }, "PATCH", epoch, next ? "允许网页搜索和访问外网；查询可能发送至外部服务。确认启用？" : undefined);
        guard(epoch); await load(false); guard(epoch); render();
      } catch (error) { if (current()) { message.textContent = error instanceof ApiError ? error.message : "操作结果未确认，请重新读取。"; render(); } }
      finally { acting = false; }
    });
  }
  function webAccessRow() {
    const box = el("div", "settings-web-access");
    box.append(check("setting-web-access", "允许网页搜索和访问外网", settings.webAccessEnabled === true, value => { void setWebAccess(value); }), note("保存后需重启服务（个人账号需重启账号工作进程）生效；钉钉会话还需在「会话 → 管理」中启用网页访问。"));
    return box;
  }
  const sandboxLabels: Record<string, string> = { active: "已启用", available: "可用未启用", unavailable: "不可用", off: "未启用" };
  function workspaceWriteRow() {
    const box = el("div", "settings-workspace-write");
    const row = check("setting-workspace-write", "无沙箱时允许写入 Agent 工作目录", settings.workspaceWriteWithoutSandbox === true, value => { void setWorkspaceWrite(value); });
    const state = sandboxLabels[string(settings.workspaceSandbox)];
    box.append(row, note("沙箱：" + (state ?? "未知") + "。未启用沙箱时，Agent 命令将以当前系统账号权限运行；默认关闭，Agent 工作目录按只读生效。"));
    return box;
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
      const modelTable = el("table", "agents-table fluid model-table"), titles = el("tr"); for (const label of ["模型", "供应商 / 上游", "能力", "测试状态", "操作"]) titles.append(el("th", "", label)); modelTable.append(titles);
      for (const [id, m] of Object.entries(catalog)) {
        const row = el("tr"), actions = el("td", "model-actions"); row.dataset.modelId = id; if (!m.shared) actions.append(button("编辑", () => { void transition(() => modelForm(id)); })); actions.append(button("测试", () => { void modelAction("model", id, "test"); })); if (!m.shared) actions.append(button("删除", () => { void modelAction("model", id, "delete"); }));
        const name = el("td", "model-name", m.label || m.model || id); name.title = id;
        const upstream = el("td", "mono", providerLabel(m.provider, providers[m.provider]?.label) + " / " + m.model + (m.shared ? " · 平台共享" : "")); upstream.title = m.provider + " / " + m.model + (m.shared ? " · 平台共享（仅可测试）" : "");
        const capabilities = el("td", "model-capabilities", (m.capabilities ?? []).map(key => capabilityLabels[key] || key).join("、")); capabilities.title = (m.capabilities ?? []).join("、");
        const state = testResults.get(id) ?? checkedState(m.capability_checks), stateCell = el("td");
        stateCell.append(el("span", "model-test-state " + state, testingModel === id ? "测试中…" : { untested: "— 未测试", passed: "✓ 通过", failed: "✕ 失败" }[state]));
        row.append(name, upstream, capabilities, stateCell, actions); modelTable.append(row);
      }
      content.append(tableScroll(modelTable)); if (!Object.keys(catalog).length) content.append(note("模型目录为空，可发现并导入或手动添加模型。"));
    } else if (category === "settings") {
      content.append(note("配置版本：" + String(settings.schemaVersion ?? "未知")), button("清除 MCP 地址", () => { void clearSetting(); })); content.append(operator ? webAccessRow() : note("网页搜索和网页读取为基础能力；在会话绑定中启用或关闭该会话的网页访问。"), workspaceWriteRow()); renderStatus(); content.append(connection); if (!form) settingsForm();
    }
  }
  async function refresh() { if (!current()) return; await transition(async () => { try { await load(); } catch { /* Read failure is shown locally. */ } }); }
  async function choose(target: Category) { await transition(async () => { category = target; content.replaceChildren(); try { await load(); } catch { /* Read failure is shown locally. */ } }); }
  // Two tabs only (spec §6.13); 我的账号 moved to the avatar menu.
  tabs.append(button("模型与供应商", () => { void choose("models"); }), button("运行设置", () => { void choose("settings"); }));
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
