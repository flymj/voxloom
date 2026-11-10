import { readCatalog } from "./catalog-read.ts";
import type { FeatureContext } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import { button, el, field, input, note } from "../../ui/dom.ts";
import { describeError, drawer, fieldError, stepper, toast, type Drawer } from "../../ui/index.ts";
import { mergeVisibleCatalog, parseVisibleCatalog, staleVisibleCatalog, type VisibleCatalog } from "../../ui/kb-picker.ts";
import { ID_TAKEN_TEXT, REASON_TEXT } from "../mcp/messages.ts";
import { hostLabel, suggestId } from "../mcp/model.ts";

export interface KbSource { sourceId: string; label: string; url: string; tokenConfigured: boolean }
/** Outcome of the last 测试连接 for one source; kept in memory only. */
export interface SourceTest { ok: boolean; text: string }
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAVE_ERRORS: Record<string, string> = { token_required: "新建来源必须填写令牌。", invalid_request: "来源标识、名称、地址或令牌无效，请检查后重试。", limit_reached: "自加来源数量已达上限。" };
const CONNECT_FAILED = "来源已保存，但连接未通过；可修改后重试，也可先关闭，稍后在列表中处理。";
const MAX_SOURCE_URL_LENGTH = 2_000;

/** Browser-side application of config/settings.ts normalizeKnowledgeSourceUrl and its schema length limit. */
export function knowledgeSourceUrlError(raw: string): string | null {
  if (raw.length > MAX_SOURCE_URL_LENGTH) return "地址最多 2000 个字符";
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return "请填写完整的服务地址，例如 https://example.com/mcp"; }
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (url.protocol === "http:") {
    if (!loopback) return "地址须为 https（回环地址除外）";
  } else if (url.protocol !== "https:") return "地址须为 https（回环地址除外）";
  if (url.username !== "" || url.password !== "") return "地址不能包含账号或密码";
  if (url.search !== "" || url.hash !== "") return "地址不能包含查询参数或片段";
  if (!/\/mcp\/?$/u.test(url.pathname)) return "地址路径必须以 /mcp 结尾";
  return null;
}

export function parseSources(value: unknown): KbSource[] | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = (value as { sources?: unknown }).sources;
  if (!Array.isArray(raw)) return null;
  const out: KbSource[] = [], seen = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    const r = item as Record<string, unknown>;
    if (typeof r.sourceId !== "string" || !ID.test(r.sourceId) || seen.has(r.sourceId)
      || typeof r.label !== "string" || !r.label.trim() || r.label.length > 200
      || typeof r.url !== "string" || knowledgeSourceUrlError(r.url) !== null || typeof r.tokenConfigured !== "boolean") return null;
    seen.add(r.sourceId);
    out.push({ sourceId: r.sourceId, label: r.label, url: r.url, tokenConfigured: r.tokenConfigured });
  }
  return out;
}
export function hostOf(url: string): string { try { return new URL(url).host || url; } catch { return url; } }
export function testSummary(raw: unknown): SourceTest {
  const r = raw as { ok?: unknown; reason?: unknown; kbs?: unknown } | null;
  if (r?.ok === true && Array.isArray(r.kbs)) {
    const names = r.kbs.map(kb => { const k = kb as Record<string, unknown>; return String(k.name ?? k.kbId) + "（" + (typeof k.docs === "number" ? k.docs : 0) + " 篇" + (k.queryable === false ? "，不可检索" : "") + "）"; });
    return { ok: true, text: "连接成功，" + (names.length ? "可见知识库：" + names.join("、") : "没有可见知识库。") };
  }
  if (r?.ok === false) return { ok: false, text: REASON_TEXT[String(r.reason)] ?? "测试失败，请稍后重试" };
  return { ok: false, text: REASON_TEXT["invalid_response"]! };
}

export interface SourcesHooks {
  /** The page is the live, personal scope. */
  visible: () => boolean;
  /** Source data, availability or test results changed: repaint rows and detail. */
  changed: () => void;
  /** A source finished saving: select its row. */
  saved: (sourceId: string) => void;
}
/** Own KnowLoom sources + the platform-shared view of /knowledge/visible, with the add / edit / rotate drawers
 *  (spec §6.9). No DOM of its own besides drawers: the library page renders rows and detail from these data. */
export function createSourcesController(ctx: FeatureContext, hooks: SourcesHooks) {
  let sources: KbSource[] | null = null, catalog: VisibleCatalog | null = null;
  let sourcesFailed = false, visibleFailed = false;
  let busy = false, disposed = false, epoch = 0, loaded = false;
  const tests = new Map<string, SourceTest>(), testing = new Set<string>();
  let panel: Drawer | null = null, dirty = () => false, drawerBusy = false;
  const current = () => !disposed && ctx.isCurrent() && hooks.visible();
  const guarded = () => { const scope = epoch; return () => { ctx.guard(); if (!current() || scope !== epoch) throw new DOMException("Stale sources scope", "AbortError"); }; };

  async function load() {
    if (!current()) return;
    epoch++; const check = guarded();
    const [a, b] = await Promise.allSettled([readCatalog(ctx, "/knowledge/sources", check), readCatalog(ctx, "/knowledge/visible", check)]);
    try { check(); } catch { return; }
    if (a.status === "fulfilled") {
      const parsed = parseSources(a.value);
      if (parsed) { sources = parsed; sourcesFailed = false; } else sourcesFailed = true;
    } else sourcesFailed = true;
    if (b.status === "fulfilled") {
      const parsed = parseVisibleCatalog(b.value);
      if (parsed) { catalog = mergeVisibleCatalog(catalog, parsed); visibleFailed = false; }
      else { visibleFailed = true; if (catalog) catalog = staleVisibleCatalog(catalog); }
    } else { visibleFailed = true; if (catalog) catalog = staleVisibleCatalog(catalog); }
    loaded = true; hooks.changed();
  }
  function say(kind: "ok" | "error", text: string, retry?: () => void) { if (current()) toast(kind, text, retry ? { retry } : {}); }

  async function test(source: KbSource): Promise<SourceTest | null> {
    if (!current() || testing.has(source.sourceId)) return null;
    const check = guarded(); testing.add(source.sourceId); hooks.changed();
    let result: SourceTest | null = null;
    try {
      const raw = await ctx.request("/knowledge/sources/" + encodeURIComponent(source.sourceId) + "/test", { method: "POST" }); check();
      result = testSummary(raw); tests.set(source.sourceId, result);
    } catch (error) {
      try { check(); } catch { testing.delete(source.sourceId); return null; }
      result = { ok: false, text: "测试未完成：" + describeError(error).message }; tests.set(source.sourceId, result);
    }
    testing.delete(source.sourceId);
    if (current()) { hooks.changed(); say(result.ok ? "ok" : "error", source.label + "：" + result.text, result.ok ? undefined : () => { void test(source); }); }
    return result;
  }
  async function remove(source: KbSource) {
    if (!current() || busy) return;
    busy = true; hooks.changed();
    let yes = "cancel";
    try { yes = await ctx.dialogs.ask("删除知识库来源", "删除「" + source.label + "」后，绑定它的 Agent 将无法使用其中的知识库。", [["cancel", "取消"], ["yes", "确认删除"]] as const, "cancel"); } catch { /* treated as cancel */ }
    if (!current() || yes !== "yes") { busy = false; if (current()) hooks.changed(); return; }
    const check = guarded();
    try { await ctx.request("/knowledge/sources/" + encodeURIComponent(source.sourceId), { method: "DELETE" }); check(); tests.delete(source.sourceId); say("ok", "已删除来源「" + source.label + "」。"); }
    catch (error) { if (current()) say("error", "删除未完成：" + describeError(error).message + " 请刷新后核对。"); }
    busy = false; if (current()) await load();
  }

  async function closePanel(force = false) {
    if (!panel) return;
    if (!force && dirty() && !(await confirmDiscard())) return;
    const closing = panel; panel = null; dirty = () => false; closing.close();
  }
  async function confirmDiscard(): Promise<boolean> {
    try { return (await ctx.dialogs.ask("放弃未保存的输入", "来源表单中的输入还没有保存，关闭后将丢失。", [["keep", "继续编辑"], ["discard", "放弃输入"]] as const, "keep")) === "discard"; } catch { return false; }
  }

  /** mode "add": address + name + token; "edit": same minus immutable id; "rotate": token only. */
  async function openDrawer(mode: "add" | "edit" | "rotate", source: KbSource | null) {
    if (!current() || busy || drawerBusy) return;
    if (panel) { await closePanel(); if (panel) return; }
    if (!current()) return;
    const title = mode === "add" ? "添加来源" : mode === "edit" ? "编辑来源" : "轮换令牌";
    const created = drawer({ title, width: 520, confirmClose: async () => !dirty() || confirmDiscard(), onClose: () => { if (panel === created) { panel = null; dirty = () => false; } } });
    panel = created;
    const steps = stepper(["填写", "测试连接", "完成"]);
    const rotate = mode === "rotate";
    const label = input("kb-source-label", source?.label ?? ""), url = input("kb-source-url", source?.url ?? "", "url"), token = input("kb-source-token", "", "password");
    url.placeholder = "https://example.com/mcp"; token.autocomplete = "off";
    const idInput = input("kb-source-id", source?.sourceId ?? ""); idInput.disabled = mode !== "add";
    let idTouched = mode !== "add", labelTouched = mode !== "add", savedId: string | null = mode === "add" ? null : source!.sourceId;
    const taken = (id: string) => (sources ?? []).some(item => item.sourceId === id && item.sourceId !== savedId);
    const autoId = () => { let base = suggestId(label.value, url.value); if (!ID.test(base)) base = "kb-" + base; for (let n = 2; taken(base); n++) base = suggestId(label.value, url.value) + "-" + n; return base; };
    url.addEventListener("input", () => { if (!labelTouched) label.value = hostLabel(url.value); if (!idTouched) idInput.value = autoId(); });
    label.addEventListener("input", () => { labelTouched = true; if (!idTouched) idInput.value = autoId(); });
    idInput.addEventListener("input", () => { idTouched = true; });
    const tokenHint = mode === "add" ? "仅保存在服务端，不会回显。" : "留空则保持不变；填写后替换原令牌，不会回显。";
    const body = el("div", "vk-form");
    if (rotate) body.append(note("「" + source!.label + "」的令牌将被替换；原值不会显示，保存后立即用新令牌连接。"), field("新令牌", token, "仅保存在服务端，不会回显。"));
    else {
      body.append(field("KnowLoom MCP 地址", url, "https 地址；回环地址可用 http。"), field("名称", label, "默认取主机名。"), field("访问令牌", token, tokenHint));
      const advanced = el("details", "vk-advanced"); advanced.append(el("summary", "", "高级：来源标识"), field("来源标识", idInput, mode === "add" ? "从名称自动生成，小写字母、数字和连字符，创建后不可修改。" : "标识创建后不可修改。"));
      body.append(advanced);
    }
    const result = el("p", "vk-result"); result.setAttribute("role", "status");
    created.body.append(steps.el, body, result);
    const initial = () => [label.value, url.value, token.value].join("\n");
    let start = initial();
    dirty = () => !drawerBusy && initial() !== start;
    if (mode === "add") idInput.value = autoId();
    const cancel = button("取消", () => { void closePanel(); }, "button");
    const save = button("保存并测试连接", () => { void submit(); }, "button primary");
    created.footer.append(cancel, save);
    function fail(target: HTMLElement, text: string) { fieldError(target, text); result.textContent = ""; steps.set(0); }
    function clearErrors() { for (const control of [url, label, token, idInput]) fieldError(control, ""); result.textContent = ""; }
    function validate(): boolean {
      clearErrors();
      if (!rotate) {
        const addressError = knowledgeSourceUrlError(url.value); if (addressError) { fail(url, addressError); return false; }
        if (!label.value.trim() || label.value.trim().length > 200) { fail(label, label.value.trim() ? "名称过长" : "请填写名称"); return false; }
        if (!ID.test(idInput.value.trim())) { fail(idInput, "来源标识格式无效"); return false; }
        if (mode === "add" && taken(idInput.value.trim())) { fail(idInput, ID_TAKEN_TEXT); return false; }
      }
      if (mode === "add" && !token.value) { fail(token, SAVE_ERRORS["token_required"]!); return false; }
      if (rotate && !token.value) { fail(token, "请填写新令牌"); return false; }
      return true;
    }
    async function submit() {
      if (!current() || drawerBusy || panel !== created || !validate()) return;
      drawerBusy = true; created.setBusy(true); steps.set(1); result.textContent = "正在保存并测试连接…";
      const check = guarded();
      const id = rotate ? source!.sourceId : (savedId ?? idInput.value.trim());
      const data: Record<string, string> = rotate ? { label: source!.label, url: source!.url } : { label: label.value.trim(), url: url.value.trim() };
      if (token.value) data["token"] = token.value;
      let probe: SourceTest | null = null, wrote = false;
      try {
        try { await ctx.request("/knowledge/sources/" + encodeURIComponent(id), { method: "PUT", body: data }); check(); wrote = true; savedId = id; }
        catch (error) {
          check();
          const known = error instanceof ApiError && SAVE_ERRORS[error.code] ? SAVE_ERRORS[error.code]! : describeError(error).message;
          fail(error instanceof ApiError && error.code === "token_required" ? token : error instanceof ApiError && error.code === "invalid_request" ? url : rotate ? token : url, known);
          return;
        }
        idInput.disabled = true; if (!rotate) { token.value = ""; }
        const raw = await ctx.request("/knowledge/sources/" + encodeURIComponent(id) + "/test", { method: "POST" }); check();
        probe = testSummary(raw); tests.set(id, probe);
      } catch (error) {
        try { check(); } catch { return; }
        probe = { ok: false, text: "测试未完成：" + describeError(error).message }; if (wrote) tests.set(id, probe);
      } finally { drawerBusy = false; if (panel === created) created.setBusy(false); }
      if (!current()) return;
      await load();
      if (!current() || panel !== created) return;
      if (probe && probe.ok) {
        steps.set(3); const closing = created; panel = null; dirty = () => false; closing.close();
        say("ok", (rotate ? "令牌已更新。" : "来源已保存。") + probe.text); hooks.saved(id);
      } else if (probe) {
        steps.set(1); fieldError(rotate ? token : url, probe.text); result.textContent = CONNECT_FAILED; token.value = rotate ? token.value : "";
        start = initial(); hooks.saved(id);
      }
    }
    (rotate ? token : url).focus();
  }

  return {
    load, test, remove,
    openAdd: () => openDrawer("add", null), openEdit: (source: KbSource) => openDrawer("edit", source), openRotate: (source: KbSource) => openDrawer("rotate", source),
    items: () => sources, visibleKbs: () => catalog?.kbs ?? null,
    availability: () => catalog ? new Map(catalog.sources.map(source => [source.sourceId, source.available])) : null,
    sourceStale: (id: string) => visibleFailed || (id !== "self" && sourcesFailed) || catalog?.sources.find(source => source.sourceId === id)?.stale === true,
    tested: (id: string) => tests.get(id) ?? null, testing: (id: string) => testing.has(id),
    loaded: () => loaded,
    failed: () => loaded && (sourcesFailed || visibleFailed || sources === null || catalog === null),
    metadataFailed: () => sourcesFailed,
    stale: () => (sourcesFailed && sources !== null) || (visibleFailed && catalog !== null),
    partial: () => catalog !== null && catalog.sources.some(source => !source.available),
    isBusy: () => busy || drawerBusy, isDirty: () => panel !== null && dirty(),
    async beforeLeave() { if (drawerBusy) return false; if (panel && dirty() && !(await confirmDiscard())) return false; if (panel) await closePanel(true); return true; },
    dispose() { disposed = true; epoch++; const closing = panel; panel = null; closing?.close(); sources = null; catalog = null; sourcesFailed = false; visibleFailed = false; tests.clear(); },
  };
}
