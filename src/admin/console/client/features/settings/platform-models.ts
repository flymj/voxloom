import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, check, el, field, icon, input, note, select, status, tableScroll } from "../../ui/dom.ts";
import { createFeatureForm, type FormValues } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";
import { describeError } from "../../ui/index.ts";

type Provider = { providerId: string; label: string; baseUrl: string; apiFormat: string; apiKeyConfigured: boolean; models: string[]; sharedModels: string[] };
type Provision = { revision: number; providers: Provider[]; defaultModel?: { providerId: string; model: string } | null; modelSync?: { state?: string } };
type Model = { provider: string; model?: string; upstream_model?: string; label?: string; capabilities?: string[]; capability_checks?: Record<string, string> };
const upstream = (model: Model) => model.model ?? model.upstream_model ?? "";
type Usage = { modelId: string; upstreamModel: string; globalDefault?: boolean; needsDefaultReplacement?: boolean; agents: Array<{ agentId: string; displayName: string; fields: string[]; modelId: string; backupModelId: string | null }> };
type Preview = { providerId: string; revision: number; models: string[]; missingModels: string[]; syncToken: string; usages: Usage[]; blockers?: Array<{ modelId: string; upstreamModel: string; kind: string; id: string }>; selected: Set<string>; replacements: Map<string, string>; deleting?: boolean };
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
        const names: Record<string, string> = { agent: "Agent", queued_attempt: "未结束任务或持续任务", pinned_agent_revision: "固定 Agent 版本", tenant_agent: "其他账号引用" };
        const detail = Array.isArray(refs) ? refs.map((r: { modelId?: string; kind?: string; id?: string }) => `${r.modelId ?? "模型"} → ${names[r.kind ?? ""] ?? "引用"} ${r.id ?? ""}`).join("；") : "";
        return detail ? "以下模型引用需要先调整：" + detail : error.message;
      }
      if (error.code === "provider_discovery_failed") return "无法读取上游模型列表。请检查上游地址、API Key 及模型列表接口；现有模型未改变，也可手动添加。";
      if (error.code === "provider_discovery_empty") return "上游没有返回可识别的模型，现有模型未改变；可手动添加。";
      if (error.code === "provider_sync_stale") return "引用或模型目录已变化，请重新读取并预览后再应用。";
      if (error.code === "provider_sync_replacement_required") return "请为所有受影响的模型选择替代模型。";
      if (error.code === "provider_sync_invalid_replacement") return "替代模型不可用，或与 Agent 的主模型、备用模型冲突，请重新选择。";
      if (error.code === "platform_default_backup_collision") return "新的平台默认模型与已有备用模型冲突。请选择其他模型，或先由所属账号调整备用模型、核对会话使用的 Agent 版本，再重新同步。";
      if (error.code === "provider_sync_partial") return "Agent 引用已切换，但旧模型删除尚未完成。请重新读取核对后再同步。";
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
      if (!(error instanceof ApiError) || error.status === 0 || error.status >= 500 || error.code === "provider_sync_partial") locked = true;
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
  function discover(p: Provider, deleting = false) {
    void run(async () => {
      const latest = data.providers.find(item => item.providerId === p.providerId); if (!latest) throw new ApiError(404, "not_found", "供应商已不存在。"); p = latest;
      if (locked) { message.textContent = "请先重新读取，核对上次操作结果。"; return; }
      clearPreview(); message.textContent = deleting ? "正在核对受影响的引用…" : "正在读取上游模型列表…";
      const result = await ctx.request(path(p.providerId, deleting ? "delete-preview" : "discover"), { method: "POST", body: {} }) as Omit<Preview, "selected" | "replacements">;
      guard();
      if (result.providerId !== p.providerId || result.revision !== data.revision || !Array.isArray(result.models) || result.models.some(m => typeof m !== "string") || !Array.isArray(result.missingModels)
        || typeof result.syncToken !== "string" || !/^[a-f0-9]{64}$/u.test(result.syncToken) || !Array.isArray(result.usages)
        || result.usages.some(u => !u || typeof u.modelId !== "string" || typeof u.upstreamModel !== "string" || !Array.isArray(u.agents)
          || u.agents.some(a => !a || typeof a.agentId !== "string" || typeof a.displayName !== "string" || typeof a.modelId !== "string" || (a.backupModelId !== null && typeof a.backupModelId !== "string") || !Array.isArray(a.fields) || a.fields.some(f => typeof f !== "string")))) throw new ApiError(409, "revision_conflict", "目录已变化，请重新读取。");
      const chosen = new Set(deleting ? [] : p.models.filter(model => result.models.includes(model)));
      if (!deleting) for (const model of result.models) if (chosen.size < 128) chosen.add(model);
      preview = { ...result, deleting, selected: chosen, replacements: new Map() }; message.textContent = ""; renderPreview();
    });
  }
  function renderPreview() {
    previewHost.replaceChildren(); const plan = preview, p = provider(); if (!plan || !p) return;
    const list = el("div", "provider-sync-options"), count = note("", "provider-preview-count"), replacementsHost = el("div", "provider-sync-replacements"), pairWarning = note("", "hint warning");
    const required = () => plan.usages.filter(usage => !plan.selected.has(usage.upstreamModel)).flatMap(usage => {
      const rows: Array<{ key: string; usage: Usage; agent?: Usage["agents"][number] }> = usage.agents.filter(agent => agent.fields.some(f => f !== "defaultModel"))
        .map(agent => ({ key: usage.modelId + "\0" + agent.agentId, usage, agent }));
      if (usage.needsDefaultReplacement || usage.globalDefault || !usage.agents.length) rows.push({ key: usage.modelId + "\0default", usage });
      return rows;
    });
    const blockers = () => (plan.blockers ?? []).filter(usage => !plan.selected.has(usage.upstreamModel));
    const conflictingAgents = () => {
      const defaultId = Object.keys(catalog).find(id => catalog[id]!.provider === data.defaultModel?.providerId && upstream(catalog[id]!) === data.defaultModel?.model);
      const changed = (id: string, agentId?: string) => {
        const usage = plan.usages.find(u => u.modelId === id && !plan.selected.has(u.upstreamModel));
        return usage ? plan.replacements.get(id + "\0" + (agentId ?? "default")) : id;
      };
      const same = (a: string, b: string) => a === b || catalog[a] && catalog[b] && catalog[a]!.provider === catalog[b]!.provider && upstream(catalog[a]!) === upstream(catalog[b]!);
      const agents = new Map(plan.usages.flatMap(u => u.agents).map(agent => [agent.agentId, agent]));
      return [...agents.values()].filter(agent => {
        const primary = agent.modelId === "platform:default" ? defaultId ? changed(defaultId) : undefined : changed(agent.modelId, agent.agentId);
        const backup = agent.backupModelId ? changed(agent.backupModelId, agent.agentId) : undefined;
        return primary && backup && same(primary, backup);
      });
    };
    const candidates = () => Object.entries(catalog).filter(([, model]) => data.providers.some(source => source.providerId === model.provider && source.models.includes(upstream(model)))
      && (model.provider !== plan.providerId || plan.selected.has(upstream(model))));
    const apply = button(plan.deleting ? "迁移并删除供应商" : "应用同步", () => { void run(async () => {
      if (preview !== plan || plan.providerId !== selected || plan.revision !== data.revision) return;
      const removed = p.models.filter(m => !plan.selected.has(m));
      const lostShares = p.sharedModels.filter(m => removed.includes(m));
      const replacements = required().map(row => ({ fromModelId: row.usage.modelId, toModelId: plan.replacements.get(row.key)!, ...(row.agent ? { agentId: row.agent.agentId } : {}) }));
      if (replacements.some(item => !item.toModelId) || blockers().length || conflictingAgents().length) return;
      const primaryChanged = required().some(row => row.agent?.fields.includes("modelId") || !row.agent && row.usage.globalDefault);
      if (!await confirm(`${plan.deleting ? `删除供应商 ${p.label}：移除 ${p.models.length} 个模型和连接凭据。` : `同步 ${p.label}：登记 ${plan.selected.size} 个模型。`}${removed.length ? "移除：" + removed.join("、") + "。" : "保留全部旧模型。"}${replacements.length ? "替换引用：" + replacements.map(item => (item.agentId ? plan.usages.flatMap(u => u.agents).find(a => a.agentId === item.agentId)?.displayName + " · " : "") + item.fromModelId + " → " + item.toModelId).join("；") + "。" : ""}${primaryChanged ? "更换主模型时恢复模型默认思考等级（自动档保留）。" : ""}${lostShares.length ? "同时收回授权：" + lostShares.join("、") + "。" : "保留已有授权范围。"}`)) return;
      guard(); await write(path(p.providerId, plan.deleting ? "delete" : "sync"), { revision: plan.revision, ...(!plan.deleting ? { models: [...plan.selected] } : {}), syncToken: plan.syncToken, replacements });
      guard(); clearPreview(); await load(); message.textContent = plan.deleting ? "引用已迁移，供应商已删除。" : "模型同步完成。新增模型默认未授权。";
    }, false); }, "button primary");
    const update = () => { count.textContent = plan.deleting ? `删除 ${p.models.length} 个模型 · 收回 ${p.sharedModels.length} 个模型的授权` : `已选 ${plan.selected.size} / 128 · 上游返回 ${plan.models.length} 个 · 移除 ${p.models.filter(m => !plan.selected.has(m)).length} 个`;
      const conflicts = conflictingAgents(); pairWarning.hidden = !conflicts.length;
      pairWarning.textContent = conflicts.length ? "主模型与备用模型不能相同，请为以下 Agent 重新选择：" + conflicts.map(a => a.displayName).join("、") : "";
      apply.disabled = working || plan.selected.size > 128 || locked || blockers().length > 0 || conflicts.length > 0 || required().some(row => !plan.replacements.get(row.key)); };
    const renderReplacements = () => {
      replacementsHost.replaceChildren();
      const rows = required(), available = candidates();
      const roles: Record<string, string> = { modelId: "主模型", backupModelId: "备用模型", memoryModelId: "记忆模型", defaultModel: "平台默认模型" };
      if (rows.length) replacementsHost.append(el("h4", "", "选择替代模型"), note("先切换以下引用，再删除旧模型。新发现但尚未登记的模型不能作为本次替代项。"));
      rows.forEach(({ key, usage, agent }, index) => {
        const options = usage.globalDefault && !agent ? available.filter(([, model]) => data.providers.some(source => source.providerId === model.provider && source.sharedModels.includes(upstream(model)))) : available;
        const selected = plan.replacements.get(key);
        if (selected && !options.some(([id]) => id === selected)) plan.replacements.delete(key);
        const control = select("sync-replacement-" + index, [["", "请选择替代模型"], ...options.map(([id, model]) => [id, (model.label || upstream(model)) + " · " + model.provider] as [string, string])], plan.replacements.get(key) ?? "");
        control.disabled = working || locked;
        control.addEventListener("change", () => {
          if (!current() || working || preview !== plan) return;
          if (options.some(([id]) => id === control.value)) plan.replacements.set(key, control.value); else plan.replacements.delete(key);
          update();
        });
        const affected = agent ? agent.agentId + " · " + agent.fields.filter(f => f !== "defaultModel").map(f => roles[f] ?? f).join("、")
          : usage.globalDefault ? "平台默认模型；" + usage.agents.filter(a => a.fields.includes("defaultModel")).map(a => a.displayName).join("、") : "会话默认模型";
        replacementsHost.append(field((agent ? agent.displayName + " · " : "") + usage.modelId + " →", control, affected));
        if (!options.length) replacementsHost.append(note(usage.globalDefault && !agent ? "暂无可用的已授权平台默认模型，请先配置模型授权，再重新同步。" : "暂无可用替代模型，请先登记其他模型，再重新同步。", "hint warning"));
      });
      for (const blocked of blockers()) {
        const hint = blocked.kind === "queued_attempt" ? "任务或持续任务仍在使用旧模型，结束或取消后请重新预览："
          : blocked.kind === "tenant_agent" ? "其他账号的配置或任务仍在使用旧模型，请由所属账号调整后重新预览："
          : "安装配置固定的 Agent 版本仍引用旧模型，请切换固定版本后重新预览：";
        replacementsHost.append(note(blocked.modelId + " · " + hint + blocked.id, "hint warning"));
      }
    };
    previewHost.append(el("h3", "", plan.deleting ? "删除预览" : "同步预览"), note(plan.deleting ? "仅列出该供应商受影响的配置和未结束任务。请选择替代模型；闲置会话不会阻止删除，新一轮执行读取 Agent 当前模型配置。" : "远端已不存在的模型将从本地移除；被 Agent 使用的模型须先选择替代项。新增模型不会自动扩大授权范围。"));
    if (plan.deleting && !required().length && !blockers().length) previewHost.append(note("没有需要迁移的引用，可以直接删除。"));
    if (!plan.deleting) for (const model of p.models.filter(model => !plan.models.includes(model))) list.append(note(model + " · 远端已不存在，将移除", "hint warning"));
    for (const model of plan.deleting ? [] : plan.models) {
      const existing = p.models.includes(model);
      list.append(check("sync-model-" + list.children.length, model + (existing ? " · 已登记" : " · 新增"), plan.selected.has(model), value => {
        if (!current() || preview !== plan || working) return;
        if (value) plan.selected.add(model); else plan.selected.delete(model); renderReplacements(); update();
      }));
    }
    const actions = el("div", "provider-actions"); actions.append(count, button(plan.deleting ? "取消删除" : "取消同步", () => { if (!busy()) clearPreview(); }), apply);
    previewHost.append(list, replacementsHost, pairWarning, actions); renderReplacements(); update();
  }
  function removeProvider(p: Provider) {
    discover(p, true);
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
        const found = Object.entries(catalog).find(([, m]) => m.provider === p.providerId && upstream(m) === model);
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
