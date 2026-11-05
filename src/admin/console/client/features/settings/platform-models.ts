import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, icon, input, note, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FormValues } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";
import { describeError } from "../../ui/index.ts";

type Provider = { providerId: string; label: string; baseUrl: string; apiFormat: string; apiKeyConfigured: boolean; models: string[]; sharedModels: string[] };
type Provision = { revision: number; providers: Provider[]; defaultModel?: { providerId: string; model: string } | null; modelSync?: { state?: string } };
type Model = { provider: string; model: string; label?: string; capabilities?: string[]; capability_checks?: Record<string, string> };
type Preview = { providerId: string; revision: number; models: string[]; missingModels: string[]; selected: Set<string> };
const text = (v: FormValues, key: string) => String(v[key] ?? "").trim();
const labels: Record<string, string> = { text_generation: "文本", streaming: "流式", tool_use: "工具", parallel_tools: "并行工具", reasoning: "推理", image_input: "图片", image_generation: "生图", audio_input: "音频输入", audio_output: "音频输出", structured_output: "结构化", pdf_input: "PDF" };
const formats: Array<[string, string]> = [["openai", "OpenAI 兼容"], ["openai-responses", "OpenAI Responses"], ["anthropic", "Anthropic"]];
function safeEndpoint(value: string) {
  try { const url = new URL(value); return url.username || url.password || url.search || url.hash ? "已配置（认证地址不回显）" : value; }
  catch { return "已配置（地址不回显）"; }
}

/** Platform source editor. The Runtime model catalog is only a capability projection. */
export function createPlatformModelsPanel(ctx: FeatureContext): FeaturePage {
  const node = el("section", "platform-models"), message = status(), workspace = el("div", "provider-workspace");
  const editor = el("div", "provider-editor"), previewHost = el("div", "provider-sync-preview");
  let data: Provision = { revision: 0, providers: [] }, catalog: Record<string, Model> = {};
  let selected = "", disposed = false, working = false, locked = false, generation = 0, editorEpoch = 0;
  let preview: Preview | undefined, form: ReturnType<typeof createFeatureForm> | undefined;
  const identity = ctx.session.user?.userId;
  const current = () => !disposed && ctx.isCurrent() && ctx.session.operator && identity === ctx.session.user?.userId;
  const busy = () => working || !!form?.isBusy();
  const provider = () => data.providers.find(p => p.providerId === selected);
  const path = (id: string, action: string) => "/provisions/providers/" + encodeURIComponent(id) + "/" + action;
  const guard = () => { ctx.guard(); if (!current()) throw new DOMException("页面已失效", "AbortError"); };
  function closeEditor() { editorEpoch++; form?.dispose(); form = undefined; editor.replaceChildren(); }
  function clearPreview() { preview = undefined; previewHost.replaceChildren(); }
  async function leaveEditor() { return !form || await form.beforeLeave(); }
  function errorMessage(error: unknown) {
    if (error instanceof ApiError) {
      if (error.code === "platform_model_in_use") {
        const refs = error.extra?.references;
        const names: Record<string, string> = { agent: "Agent", session: "会话", queued_attempt: "排队任务" };
        const detail = Array.isArray(refs) ? refs.map((r: { modelId?: string; kind?: string; id?: string }) => `${r.modelId ?? "模型"} → ${names[r.kind ?? ""] ?? "引用"} ${r.id ?? ""}`).join("；") : "";
        return "仍有模型正在被引用，请先调整后再删除。" + (detail || error.message);
      }
      if (error.code === "provider_discovery_failed") return "无法读取上游模型列表。请检查上游地址、API Key 及模型列表接口；现有模型未改变，也可手动添加。";
      if (error.code === "provider_discovery_empty") return "上游没有返回可识别的模型，现有模型未改变；可手动添加。";
      return describeError(error).message;
    }
    return "操作结果未确认，请重新读取后核对；不会自动重发。";
  }
  async function confirm(impact: string) {
    return await ctx.dialogs.ask("确认模型配置变更", impact, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel") === "yes";
  }
  async function write(url: string, body: object) {
    guard(); if (locked) throw new ApiError(0, "reload_required", "请先重新读取。");
    try { return await ctx.request(url, { method: "POST", body }); }
    catch (error) {
      if (!(error instanceof ApiError) || error.status === 0 || error.status >= 500) locked = true;
      throw error;
    }
  }
  async function load() {
    const ticket = ++generation;
    const [provisions, models] = await Promise.all([ctx.request("/provisions"), ctx.request("/models")]);
    if (!current() || ticket !== generation) return;
    const next = provisions as Provision;
    if (!Number.isInteger(next?.revision) || !Array.isArray(next?.providers)) throw new Error("Invalid provision response");
    data = next; catalog = (models as { catalog?: Record<string, Model> })?.catalog ?? {};
    if (!data.providers.some(p => p.providerId === selected)) selected = data.providers[0]?.providerId ?? "";
    locked = false; render();
  }
  async function run(task: () => Promise<void>, protectDraft = true) {
    if (!current() || busy()) return;
    working = true;
    try {
      if (protectDraft && !await leaveEditor()) return;
      guard(); if (protectDraft) closeEditor();
      message.textContent = ""; render();
      await task();
    } catch (error) { if (current()) message.textContent = errorMessage(error); }
    finally { working = false; if (current()) { render(); if (preview) renderPreview(); } }
  }
  async function refresh() { await run(async () => { clearPreview(); await load(); }); }
  function formContext(epoch: number, completed: () => boolean) {
    return { ...ctx, isCurrent: () => current() && (completed() || epoch === editorEpoch),
      guard: () => { guard(); if (epoch !== editorEpoch) throw new DOMException("编辑已失效", "AbortError"); } };
  }
  function editProvider(p?: Provider) {
    void run(async () => {
      if (p) { p = data.providers.find(item => item.providerId === p!.providerId); if (!p) throw new ApiError(404, "not_found", "供应商已不存在。"); }
      clearPreview(); const epoch = editorEpoch, revision = data.revision; let completed = false;
      form = createFeatureForm(formContext(epoch, () => completed), {
        id: "platform-provider", title: p ? "编辑连接 · " + p.label : "添加供应商",
        fields: [
          { key: "providerId", label: "供应商 ID", required: true, disabled: !!p, hint: "字母、数字、点、下划线或连字符；创建后不可修改。" },
          { key: "label", label: "显示名称", required: true },
          { key: "baseUrl", label: "上游地址", kind: "url", required: true },
          { key: "apiFormat", label: "API 格式", kind: "select", options: formats },
          { key: "apiKey", label: "API Key", kind: "password", hint: "留空保留已有密钥；无需鉴权时可不填。密钥不会回显。" },
        ], initial: { providerId: p?.providerId ?? "", label: p?.label ?? "", baseUrl: p && safeEndpoint(p.baseUrl) === p.baseUrl ? p.baseUrl : "", apiFormat: p?.apiFormat ?? "openai" },
        validate(v) {
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(text(v, "providerId"))) return "供应商 ID 格式无效。";
          if (!p && data.providers.some(p => p.providerId === text(v, "providerId"))) return "供应商已存在，请选择后编辑。";
          if (text(v, "label").length > 200 || text(v, "baseUrl").length > 2000 || String(v.apiKey ?? "").length > 4096) return "名称、地址或密钥超过长度限制。";
          try { const url = new URL(text(v, "baseUrl")); if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return "请使用不含认证信息或查询参数的 HTTP(S) 地址。"; } catch { return "请输入有效的上游地址。"; }
          return null;
        }, async submit(v) {
          await write("/provisions/providers", { revision, providerId: p?.providerId ?? text(v, "providerId"), label: text(v, "label"), baseUrl: text(v, "baseUrl"), apiFormat: text(v, "apiFormat"), models: p?.models ?? [], sharedModels: p?.sharedModels ?? [], ...(String(v.apiKey ?? "").trim() ? { apiKey: String(v.apiKey) } : {}) });
          selected = p?.providerId ?? text(v, "providerId");
        }, async onSaved() { await load(); if (current()) { completed = true; closeEditor(); render(); message.textContent = "连接配置已保存。"; } },
      });
      editor.replaceChildren(form.node, button("取消编辑", () => { if (!busy()) void run(async () => {}); }));
    });
  }
  function addModel(p: Provider) {
    void run(async () => {
      const latest = data.providers.find(item => item.providerId === p.providerId); if (!latest) throw new ApiError(404, "not_found", "供应商已不存在。"); p = latest;
      clearPreview(); const revision = data.revision, epoch = editorEpoch; let completed = false;
      form = createFeatureForm(formContext(epoch, () => completed), {
        id: "platform-model", title: "手动添加模型 · " + p.label,
        fields: [{ key: "model", label: "上游模型 ID", required: true, hint: "须与上游接受的模型 ID 完全一致。新增模型默认不授权给其他账号。" }],
        validate(v) { return text(v, "model").length > 200 ? "模型 ID 最多 200 字符。" : p.models.includes(text(v, "model")) ? "该模型已登记。" : p.models.length >= 128 ? "每个供应商最多登记 128 个模型。" : null; },
        async submit(v) { await write(path(p.providerId, "sync"), { revision, models: [...p.models, text(v, "model")] }); },
        async onSaved() { await load(); if (current()) { completed = true; closeEditor(); render(); message.textContent = "模型已添加，可进行测试。"; } },
      });
      editor.replaceChildren(form.node, button("取消编辑", () => { if (!busy()) void run(async () => {}); }));
    });
  }
  function discover(p: Provider) {
    void run(async () => {
      const latest = data.providers.find(item => item.providerId === p.providerId); if (!latest) throw new ApiError(404, "not_found", "供应商已不存在。"); p = latest;
      if (locked) { message.textContent = "请先重新读取，核对上次操作结果。"; return; }
      clearPreview(); message.textContent = "正在读取上游模型列表…";
      const result = await ctx.request(path(p.providerId, "discover"), { method: "POST", body: {} }) as Omit<Preview, "selected">;
      guard();
      if (result.providerId !== p.providerId || result.revision !== data.revision || !Array.isArray(result.models) || result.models.some(m => typeof m !== "string") || !Array.isArray(result.missingModels)) throw new ApiError(409, "revision_conflict", "目录已变化，请重新读取。");
      const chosen = new Set(p.models);
      for (const model of result.models) if (chosen.size < 128) chosen.add(model);
      preview = { ...result, selected: chosen }; message.textContent = ""; renderPreview();
    });
  }
  function renderPreview() {
    previewHost.replaceChildren(); const plan = preview, p = provider(); if (!plan || !p) return;
    const list = el("div", "provider-sync-options"), count = note("", "provider-preview-count");
    const apply = button("应用同步", () => { void run(async () => {
      if (preview !== plan || plan.providerId !== selected || plan.revision !== data.revision) return;
      const removed = p.models.filter(m => !plan.selected.has(m));
      const lostShares = p.sharedModels.filter(m => removed.includes(m));
      if (!await confirm(`同步 ${p.label}：登记 ${plan.selected.size} 个模型。${removed.length ? "移除：" + removed.join("、") + "。" : "保留全部旧模型。"}${lostShares.length ? "同时收回授权：" + lostShares.join("、") + "。" : "保留已有授权范围。"}`)) return;
      guard(); await write(path(p.providerId, "sync"), { revision: plan.revision, models: [...plan.selected] });
      guard(); clearPreview(); await load(); message.textContent = "模型同步完成。新增模型默认未授权。";
    }, false); }, "button primary");
    const update = () => { count.textContent = `已选 ${plan.selected.size} / 128 · 上游返回 ${plan.models.length} 个`; apply.disabled = working || plan.selected.size > 128 || locked; };
    previewHost.append(el("h3", "", "同步预览"), note("勾选要登记的模型。上游已缺失的旧模型默认保留；新增模型不会自动扩大授权范围。"));
    for (const model of [...new Set([...p.models, ...plan.models])]) {
      const existing = p.models.includes(model), missing = !plan.models.includes(model);
      list.append(check("sync-model-" + list.children.length, model + (missing ? " · 上游已缺失，保留旧模型" : existing ? " · 已登记" : " · 新增"), plan.selected.has(model), value => {
        if (!current() || preview !== plan || working) return;
        if (value) plan.selected.add(model); else plan.selected.delete(model); update();
      }));
    }
    const actions = el("div", "provider-actions"); actions.append(count, button("取消同步", () => { if (!busy()) clearPreview(); }), apply);
    previewHost.append(list, actions); update();
  }
  function removeProvider(p: Provider) {
    void run(async () => {
      const latest = data.providers.find(item => item.providerId === p.providerId); if (!latest) throw new ApiError(404, "not_found", "供应商已不存在。"); p = latest;
      clearPreview();
      const defaultWarning = data.defaultModel?.providerId === p.providerId ? `平台默认模型 ${data.defaultModel.model} 也将清除。` : "";
      if (!await confirm(`删除供应商 ${p.label}？将移除 ${p.models.length} 个模型和连接凭据，收回 ${p.sharedModels.length} 个模型的授权。${defaultWarning}仍被 Agent、会话或排队任务引用时，删除会被阻止。`)) return;
      guard(); await write(path(p.providerId, "delete"), { revision: data.revision }); guard(); await load(); message.textContent = "供应商已删除。";
    });
  }
  function removeModel(p: Provider, model: string) {
    void run(async () => {
      const latest = data.providers.find(item => item.providerId === p.providerId); if (!latest) throw new ApiError(404, "not_found", "供应商已不存在。"); p = latest;
      clearPreview(); if (!await confirm(`从 ${p.label} 移除模型 ${model}？${p.sharedModels.includes(model) ? "同时收回该模型授权。" : ""}存在引用时会阻止删除。`)) return;
      guard(); await write(path(p.providerId, "sync"), { revision: data.revision, models: p.models.filter(m => m !== model) }); guard(); await load(); message.textContent = "模型已移除。";
    });
  }
  function testModel(id: string) {
    void run(async () => {
      if (!await confirm("测试会实际调用模型，可能产生费用。确认测试？")) return;
      guard(); message.textContent = "正在测试模型…";
      const result = await ctx.request("/models/" + encodeURIComponent(id) + "/test", { method: "POST", body: {} }) as { test?: { status?: string; checks?: Record<string, string> }; status?: string; checks?: Record<string, string> };
      guard(); const test = result.test ?? result;
      await load(); message.textContent = test.status === "ok" && !Object.values(test.checks ?? {}).includes("failed") ? "模型测试通过。" : "模型测试未通过，请检查连接配置与模型能力。";
    });
  }
  function action(label: string, onClick: () => void, primary = false) {
    const b = button(label, onClick, primary ? "button primary" : "button"); b.disabled = busy() || locked; return b;
  }
  function render() {
    workspace.replaceChildren();
    const rail = el("aside", "provider-sidebar"), railHead = el("div", "provider-sidebar-heading");
    railHead.append(el("strong", "", "供应商"), el("span", "provider-count", String(data.providers.length)));
    const search = input("provider-filter", ""); search.placeholder = "搜索供应商"; search.setAttribute("aria-label", "搜索供应商");
    const choices = el("div", "provider-list"); choices.setAttribute("aria-label", "供应商列表");
    for (const p of data.providers) {
      const choice = button("", () => { void run(async () => { clearPreview(); selected = p.providerId; render(); }); }, "provider-choice");
      choice.dataset.providerId = p.providerId; choice.setAttribute("aria-pressed", String(p.providerId === selected)); choice.disabled = working;
      const monogram = el("span", "provider-monogram", p.label.slice(0, 1).toUpperCase());
      const name = el("span", "provider-choice-copy"); name.append(el("strong", "", p.label), el("span", "", `${p.models.length} 个模型 · ${p.sharedModels.length} 个已授权`));
      choice.append(monogram, name); choice.title = p.providerId; choices.append(choice);
    }
    const emptyFilter = note("没有匹配的供应商。", "provider-empty-filter"); emptyFilter.hidden = true;
    search.addEventListener("input", () => { const query = search.value.trim().toLowerCase(); let count = 0;
      for (const child of Array.from(choices.children) as HTMLElement[]) { child.hidden = !((child.textContent ?? "") + child.dataset.providerId).toLowerCase().includes(query); if (!child.hidden) count++; }
      emptyFilter.hidden = count !== 0;
    });
    const add = action("添加供应商", () => editProvider(), true); add.prepend?.(icon("model"));
    rail.append(railHead, search, choices, emptyFilter, add);
    const detail = el("section", "provider-detail"), p = provider();
    if (!p) {
      detail.append(el("h2", "", "接入第一个模型供应商"), note("配置上游地址和凭据，然后同步模型或手动添加。"));
    } else {
      const heading = el("div", "provider-detail-heading"), title = el("div");
      title.append(note("模型连接", "provider-eyebrow"), el("h2", "", p.label), note(p.providerId, "provider-id mono"));
      const actions = el("div", "provider-actions"); actions.append(action("编辑连接", () => editProvider(p)), action("删除供应商", () => removeProvider(p)));
      actions.lastElementChild?.classList.add("provider-danger"); heading.append(title, actions);
      const info = el("div", "provider-connection"), address = el("div");
      address.append(note("上游地址", "provider-meta-label"), el("code", "provider-endpoint", safeEndpoint(p.baseUrl)));
      const meta = el("div", "provider-connection-meta");
      meta.append(el("span", "provider-badge", formats.find(([key]) => key === p.apiFormat)?.[1] ?? p.apiFormat), el("span", "provider-badge " + (p.apiKeyConfigured ? "ready" : ""), p.apiKeyConfigured ? "密钥已配置" : "未设置密钥"));
      info.append(address, meta);
      const modelHeading = el("div", "provider-model-heading"), modelTitle = el("div");
      modelTitle.append(el("h3", "", "模型目录"), note(`${p.models.length} 个模型 · ${p.sharedModels.length} 个已授权`, "provider-meta-label"));
      const modelActions = el("div", "provider-actions"); modelActions.append(action("手动添加", () => addModel(p)), action("同步模型", () => discover(p), true)); modelHeading.append(modelTitle, modelActions);
      const filter = input("provider-model-filter", ""); filter.placeholder = "搜索模型名称或 ID"; filter.setAttribute("aria-label", "搜索模型");
      const table = el("table", "provider-model-table"), head = el("thead"), header = el("tr");
      for (const name of ["模型", "能力 / 测试", "授权", "操作"]) header.append(el("th", "", name)); head.append(header); table.append(head);
      const body = el("tbody");
      for (const model of p.models) {
        const found = Object.entries(catalog).find(([, m]) => m.provider === p.providerId && m.model === model);
        const row = el("tr"); row.dataset.modelId = found?.[0] ?? model;
        const name = el("td", "provider-model-name"); name.append(el("strong", "", found?.[1].label || model)); if (found?.[1].label && found[1].label !== model) name.append(note(model, "mono"));
        const capabilities = el("td", "provider-model-capabilities");
        for (const capability of found?.[1].capabilities ?? []) capabilities.append(el("span", "provider-capability", labels[capability] ?? capability));
        const checks = Object.values(found?.[1].capability_checks ?? {}), passed = ["connectivity", "streaming", "tool_call"].every(key => found?.[1].capability_checks?.[key] === "passed");
        capabilities.append(el("span", "provider-test " + (checks.includes("failed") ? "error" : passed ? "ready" : ""), checks.includes("failed") ? "测试失败" : passed ? "测试通过" : "未测试"));
        const share = el("td"); share.append(el("span", "provider-badge " + (p.sharedModels.includes(model) ? "ready" : ""), p.sharedModels.includes(model) ? "已授权" : "未授权"));
        const operations = el("td", "provider-model-actions"), probe = action("测试", () => { if (found) testModel(found[0]); }); probe.disabled ||= !found;
        operations.append(probe, action("移除", () => removeModel(p, model))); row.append(name, capabilities, share, operations); body.append(row);
      }
      table.append(body); const noMatch = note(p.models.length ? "没有匹配的模型。" : "还没有模型。同步上游列表，或手动添加模型 ID。", "provider-empty-models"); noMatch.hidden = p.models.length > 0;
      filter.addEventListener("input", () => { let count = 0; for (const row of Array.from(body.children) as HTMLElement[]) { row.hidden = !(row.textContent ?? "").toLowerCase().includes(filter.value.trim().toLowerCase()); if (!row.hidden) count++; } noMatch.hidden = count !== 0; });
      detail.append(heading, info, editor, previewHost, modelHeading, filter, tableScroll(table), noMatch);
      const footer = el("div", "provider-detail-footer"); footer.append(note("模型接入在这里维护；账号能否使用，在供给页授权。"), button("管理模型授权 →", () => { if (!busy()) ctx.navigate("#supply/offer"); }, "text-btn")); detail.append(footer);
    }
    workspace.append(rail, detail);
    if (!p) node.append(editor);
    node.setAttribute("aria-busy", String(working));
  }
  const toolbar = el("div", "provider-page-intro"), copy = el("div");
  copy.append(el("h2", "", "模型连接"), note("接入供应商，维护模型目录。"));
  const reread = button("重新读取", () => { void refresh(); }); toolbar.append(copy, reread); node.append(toolbar, message, workspace);
  return { node, refresh, isBusy: busy, isDirty: () => !!form?.isDirty(),
    async beforeLeave() { if (!current()) return true; if (busy() || !await leaveEditor()) return false; closeEditor(); clearPreview(); return true; },
    dispose() { disposed = true; generation++; closeEditor(); clearPreview(); data = { revision: 0, providers: [] }; catalog = {}; node.replaceChildren(); },
  };
}
