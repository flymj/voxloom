import type { FeatureContext } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import { button, el, note, status } from "../../ui/dom.ts";
import { createFeatureForm } from "../../ui/feature-form.ts";
import { parseVisibleKbs, type VisibleKb } from "../../ui/kb-picker.ts";

export interface KbSource { sourceId: string; label: string; url: string; tokenConfigured: boolean }
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REASONS: Record<string, string> = { unauthorized: "令牌被拒绝", unreachable: "无法连接", invalid_response: "响应无效" };
const SAVE_ERRORS: Record<string, string> = { token_required: "新建来源必须填写令牌。", invalid_request: "来源标识、名称、地址或令牌无效，请检查后重试。", limit_reached: "自加来源数量已达上限。" };

export function parseSources(value: unknown): KbSource[] | null {
  const raw = (value as { sources?: unknown } | null)?.sources;
  if (!Array.isArray(raw)) return null;
  const out: KbSource[] = [];
  for (const item of raw) {
    const r = item as Record<string, unknown> | null;
    if (!r || typeof r.sourceId !== "string" || !r.sourceId) return null;
    out.push({ sourceId: r.sourceId, label: String(r.label ?? r.sourceId), url: String(r.url ?? ""), tokenConfigured: r.tokenConfigured === true });
  }
  return out;
}
function hostOf(url: string): string { try { return new URL(url).host || url; } catch { return url; } }

/** "我的 KB 来源" + read-only "平台共享给我的" for the personal knowledge page. */
export function createSourcesSection(ctx: FeatureContext, visible: () => boolean) {
  const node = el("section", "panel config-section"); node.id = "managed-sources"; node.dataset.feature = "kb-sources";
  const message = status(), listHost = el("div"), formHost = el("div"), sharedHost = el("div");
  const addButton = button("添加来源", () => { void openForm(null); });
  node.append(el("h2", "", "我的 KB 来源"), note("接入你自己的 KnowLoom 知识库服务；令牌仅保存在服务端，不会回显。"), message, listHost, addButton, formHost, el("h2", "", "平台共享给我的"), sharedHost);
  let sources: KbSource[] | null = null, shared: VisibleKb[] | null = null, form: ReturnType<typeof createFeatureForm> | null = null;
  let busy = false, disposed = false, epoch = 0;
  const current = () => !disposed && ctx.isCurrent() && node.isConnected && visible();
  const guarded = () => { const scope = epoch; return () => { ctx.guard(); if (!current() || scope !== epoch) throw new DOMException("Stale sources scope", "AbortError"); }; };

  function renderShared() {
    sharedHost.replaceChildren();
    if (shared === null) { sharedHost.append(note("共享列表读取失败；状态未知。")); return; }
    const rows = shared.filter(kb => kb.source === "provisioned");
    if (!rows.length) { sharedHost.append(note("平台暂未向你共享知识库。")); return; }
    const groups = new Map<string, VisibleKb[]>();
    for (const kb of rows) groups.set(kb.label, [...(groups.get(kb.label) ?? []), kb]);
    for (const [label, items] of groups) {
      const block = el("div", "kb-group"); block.append(el("h4", "", label));
      for (const kb of items) block.append(el("p", "kb-shared-row", kb.name + " · " + kb.docs + " 篇" + (kb.queryable ? "" : " · 不可检索")));
      sharedHost.append(block);
    }
  }
  function renderList() {
    listHost.replaceChildren();
    if (sources === null) { listHost.append(note("来源列表读取失败；状态未知。")); addButton.disabled = true; return; }
    addButton.disabled = busy;
    if (!sources.length) listHost.append(note("尚未添加自己的知识库来源。"));
    for (const source of sources) {
      const row = el("div", "kb-source-row"); row.setAttribute("data-source-id", source.sourceId);
      const result = el("div", "kb-source-result"); result.setAttribute("role", "status");
      row.append(el("strong", "", source.label), el("span", "mono muted", source.sourceId), el("span", "muted", hostOf(source.url)), el("span", "tag", source.tokenConfigured ? "令牌已配置" : "未配置令牌"));
      const actions = el("div", "buttons");
      const test = button("测试连接", () => { void probe(source, result); }, "button small");
      const edit = button("编辑", () => { void openForm(source); }, "button small");
      const remove = button("删除", () => { void del(source); }, "button small");
      for (const b of [test, edit, remove]) b.disabled = busy;
      actions.append(test, edit, remove); row.append(actions, result); listHost.append(row);
    }
  }
  function paint() { renderList(); renderShared(); }

  async function probe(source: KbSource, result: HTMLElement) {
    if (!current() || busy) return;
    const check = guarded(); busy = true; paint(); result.textContent = "正在测试…";
    try {
      const raw = await ctx.request("/knowledge/sources/" + encodeURIComponent(source.sourceId) + "/test", { method: "POST" }); check();
      const r = raw as { ok?: unknown; reason?: unknown; kbs?: unknown } | null;
      if (r?.ok === true && Array.isArray(r.kbs)) {
        const names = r.kbs.map(kb => { const k = kb as Record<string, unknown>; return String(k.name ?? k.kbId) + "（" + (typeof k.docs === "number" ? k.docs : 0) + " 篇" + (k.queryable === false ? "，不可检索" : "") + "）"; });
        result.textContent = "连接成功，" + (names.length ? "可见知识库：" + names.join("、") : "没有可见知识库。");
      } else result.textContent = r?.ok === false ? (REASONS[String(r.reason)] ?? "测试失败") : "响应无效";
    } catch { if (current()) result.textContent = "测试未完成；请稍后重试。"; }
    finally { busy = false; if (current()) { const text = result.textContent; paint(); const again = Array.from(listHost.querySelectorAll(".kb-source-row")).find(r => r.getAttribute("data-source-id") === source.sourceId)?.querySelector(".kb-source-result"); if (again) again.textContent = text; } }
  }
  async function del(source: KbSource) {
    if (!current() || busy) return;
    busy = true; paint();
    let yes = "cancel";
    try { yes = await ctx.dialogs.ask("删除知识库来源", "删除「" + source.label + "」（" + source.sourceId + "）后，绑定它的 Agent 将无法使用其中的知识库。", [["cancel", "取消"], ["yes", "确认删除"]] as const, "cancel"); } catch { /* treated as cancel */ }
    if (!current() || yes !== "yes") { busy = false; if (current()) paint(); return; }
    const check = guarded();
    try { await ctx.request("/knowledge/sources/" + encodeURIComponent(source.sourceId), { method: "DELETE" }); check(); message.textContent = "已删除来源。"; }
    catch { if (current()) message.textContent = "删除未完成；请重新读取后核对。"; }
    busy = false; if (current()) await load();
  }
  async function openForm(source: KbSource | null) {
    if (!current() || busy) return;
    if (form && !(await form.beforeLeave())) return;
    if (!current()) return;
    form?.dispose(); formHost.replaceChildren();
    const edit = source !== null;
    const created = createFeatureForm({ ...ctx, isCurrent: current, guard() { ctx.guard(); if (!current()) throw new DOMException("Stale sources scope", "AbortError"); } }, {
      id: "managed-source-form", title: edit ? "编辑来源" : "添加来源", saveLabel: "保存来源", leaveBehavior: "discard_only", autoScroll: false,
      initial: { sourceId: source?.sourceId ?? "", label: source?.label ?? "", url: source?.url ?? "", token: "" },
      fields: [
        { key: "sourceId", label: "来源标识", required: true, disabled: edit, hint: edit ? "标识创建后不可修改。" : "小写字母、数字和连字符，最长 64 个字符。" },
        { key: "label", label: "名称", required: true },
        { key: "url", label: "KnowLoom MCP 地址", kind: "url", required: true },
        { key: "token", label: "访问令牌", kind: "password", required: !edit, hint: edit ? "留空则保持不变" : "仅保存在服务端。" },
      ],
      validate: v => !ID.test(String(v.sourceId).trim()) ? "来源标识格式无效。" : String(v.label).trim().length > 200 ? "名称过长。" : (!edit && !String(v.token)) ? SAVE_ERRORS.token_required! : null,
      async submit(v) {
        const body: Record<string, string> = { label: String(v.label).trim(), url: String(v.url).trim() };
        if (String(v.token)) body.token = String(v.token);
        try { await ctx.request("/knowledge/sources/" + encodeURIComponent(String(v.sourceId).trim()), { method: "PUT", body }); }
        catch (error) { if (error instanceof ApiError && SAVE_ERRORS[error.code]) throw new ApiError(error.status, error.code, SAVE_ERRORS[error.code]!); throw error; }
      },
      async onSaved() { created.dispose(); if (form === created) { form = null; formHost.replaceChildren(); } message.textContent = "来源已保存。"; await load(); },
    });
    form = created; formHost.append(created.node);
    formHost.append(button("取消", () => { void closeForm(); }, "button small"));
  }
  async function closeForm() { if (form && !(await form.beforeLeave())) return; form?.dispose(); form = null; formHost.replaceChildren(); }
  async function load() {
    if (!current()) return;
    epoch++; const check = guarded();
    const [a, b] = await Promise.allSettled([ctx.request("/knowledge/sources"), ctx.request("/knowledge/visible")]);
    try { check(); } catch { return; }
    sources = a.status === "fulfilled" ? parseSources(a.value) : null;
    shared = b.status === "fulfilled" ? parseVisibleKbs(b.value) : null;
    paint();
  }
  paint();
  return {
    node, load, isBusy: () => busy || !!form?.isBusy(), isDirty: () => !!form?.isDirty(),
    beforeLeave: async () => form ? form.beforeLeave() : true,
    dispose() { disposed = true; epoch++; form?.dispose(); form = null; node.replaceChildren(); },
  };
}
