import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, status, tableScroll } from "../../ui/dom.ts";
import { parseOperatorInstallationVisibleKbs } from "../../ui/kb-picker.ts";
import { createFeatureForm, type FeatureFormDefinition } from "../../ui/feature-form.ts";
import { ApiError } from "../../core/errors.ts";
import { openKnowledgeProvisionEditor, removeKnowledgeProvision, renderKnowledgeProvisions, requireKnowledgeRevision, type KnowledgeGroup, type KnowledgeProvision, type KnowledgeUser } from "./provision-editor.ts";

export function createPlatformKnowledgePage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page"), header = el("header", "page-head"), list = el("div"), editor = el("div"), message = status();
  node.dataset.design = "v2";
  let disposed = false, loading = false, acting = false, switching = false, loaded = false, locked = false;
  let loadEpoch = 0, actionEpoch = 0, editorEpoch = 0, revision = 0;
  let knowledge: KnowledgeProvision[] = [], users: KnowledgeUser[] = [], groups: KnowledgeGroup[] = [];
  let visible: NonNullable<ReturnType<typeof parseOperatorInstallationVisibleKbs>> = [], sources: Array<{ available: boolean }> = [];
  let form: ReturnType<typeof createFeatureForm> | undefined;
  const identity = ctx.session.user?.userId, operator = ctx.session.operator;
  function clearForm() { editorEpoch++; form?.dispose(); form = undefined; editor.replaceChildren(); }
  function dispose() { disposed = true; loadEpoch++; actionEpoch++; clearForm(); knowledge = []; users = []; groups = []; visible = []; node.replaceChildren(); }
  function current() {
    if (disposed) return false;
    if (!ctx.isCurrent() || operator !== ctx.session.operator || identity !== ctx.session.user?.userId) { dispose(); return false; }
    return operator;
  }
  const busy = () => loading || acting || switching || !!form?.isBusy();
  function guard(epoch?: number) { ctx.guard(); if (!current() || (epoch !== undefined && epoch !== editorEpoch)) throw new DOMException("页面已失效", "AbortError"); }
  async function transition(next: () => void | Promise<void>) {
    if (!current() || busy()) return;
    switching = true; const ticket = ++actionEpoch;
    try { if (form && !await form.beforeLeave()) return; if (!current() || ticket !== actionEpoch) return; clearForm(); await next(); }
    finally { switching = false; }
  }
  async function load() {
    if (!current()) return;
    const ticket = ++loadEpoch; loading = true;
    try {
      const [visibleValue, root, accountValue, groupValue] = await Promise.all([
        ctx.request("/knowledge/visible"), ctx.request("/provisions"), ctx.request("/users"), ctx.request("/groups"),
      ]) as [unknown, { revision: unknown; knowledge?: KnowledgeProvision[] }, unknown, unknown];
      guard();
      if (!current() || ticket !== loadEpoch) return;
      const rows = parseOperatorInstallationVisibleKbs(visibleValue);
      if (!rows || !Array.isArray(accountValue) || !Array.isArray(groupValue)) throw new Error("Invalid response");
      visible = rows;
      sources = (visibleValue as { sources?: Array<{ available: boolean }> }).sources ?? [];
      revision = requireKnowledgeRevision(root.revision);
      knowledge = (Array.isArray(root.knowledge) ? root.knowledge : []).map(item => ({
        knowledgeId: item.knowledgeId, label: item.label,
        ...(Object.prototype.hasOwnProperty.call(item, "source") ? { source: item.source } : {}),
        ...(Object.prototype.hasOwnProperty.call(item, "sourceAccountId") ? { sourceAccountId: item.sourceAccountId } : {}),
        kbIds: [...item.kbIds], groupIds: [...item.groupIds], distributedAccounts: item.distributedAccounts ?? 0,
        ...(item.distribution ? { distribution: { ...item.distribution } } : {}),
      }));
      users = accountValue as KnowledgeUser[]; groups = groupValue as KnowledgeGroup[];
      loaded = true; locked = false; message.textContent = ""; render();
    } catch (error) {
      if (current() && ticket === loadEpoch) {
        locked = true;
        message.textContent = error instanceof ApiError && error.code === "invalid_revision" ? error.message : "知识库共享读取失败，请重新读取；草稿仍保留。";
      }
      throw new Error("读取失败");
    } finally { if (ticket === loadEpoch) loading = false; }
  }
  async function confirm(text: string) { return await ctx.dialogs.ask("确认平台分发变更", text, [["cancel", "取消"], ["yes", "确认"]] as const, "cancel") === "yes"; }
  async function write(path: string, body: object, impact: string, epoch: number, method: "POST" | "PUT" = "POST") {
    guard(epoch);
    if (locked) throw new ApiError(0, "reload_required", "上次操作结果未确认，请先读取真实状态；不会自动重发。");
    if (!await confirm(impact)) throw new ApiError(0, "cancelled", "已取消，草稿已保留。");
    guard(epoch);
    try { return await ctx.request(path, { method, body }); }
    catch (error) {
      const code = (error as { status?: unknown } | null)?.status;
      if (typeof code === "number" && code >= 400 && code < 500) {
        if (code === 409 && current()) { locked = true; message.textContent = "版本冲突；草稿已保留，请读取并审阅最新状态。"; }
        throw error;
      }
      if (current()) { locked = true; message.textContent = "操作结果未确认，请读取真实状态；不会自动重发。"; }
      throw new Error("操作未确认");
    }
  }
  function open(definition: FeatureFormDefinition): ReturnType<typeof createFeatureForm> {
    const epoch = editorEpoch; let completed = false;
    const created = createFeatureForm({ ...ctx, isCurrent: () => current() && (completed || epoch === editorEpoch), guard: () => guard(epoch) }, {
      ...definition,
      async onSaved() {
        await load();
        if (current() && epoch === editorEpoch) { completed = true; clearForm(); message.textContent = "配置已保存；共享与撤权状态以列表为准。"; }
      },
    });
    form = created; editor.append(created.node); return created;
  }
  async function knowledgeForm(item?: KnowledgeProvision) {
    await openKnowledgeProvisionEditor(ctx, {
      get epoch() { return editorEpoch; }, users, groups,
      revision: () => revision, find: id => knowledge.find(entry => entry.knowledgeId === id),
      guard: value => guard(value), clear: clearForm, setLoading: value => { switching = value; },
      open, reload: load,
      write: (path, body, impact, epoch, method) => write(path, body, impact, epoch, method),
    }, item);
  }
  function openExisting(id?: string) {
    if (!loaded || busy()) return;
    void transition(async () => {
      if (locked) { message.textContent = "当前共享状态未确认，请重新读取后再打开编辑器。"; return; }
      if (!id) { await knowledgeForm(); return; }
      const item = knowledge.find(entry => entry.knowledgeId === id);
      if (!item) { message.textContent = "知识库供给 " + id + " 已不存在，请重新读取。"; return; }
      await knowledgeForm(item);
    });
  }
  function remove(id: string) {
    void transition(async () => {
      const epoch = editorEpoch; acting = true;
      try { await removeKnowledgeProvision(write, revision, id, epoch); guard(epoch); await load(); }
      catch (error) { if (current()) message.textContent = error instanceof ApiError ? error.message : "删除结果未确认，请读取真实状态。"; }
      finally { acting = false; }
    });
  }
  function render() {
    list.replaceChildren();
    const visiblePanel = el("section", "panel");
    visiblePanel.append(note("平台与个人知识库均为只读目录；Agent 内的个人共享绑定仍在「知识与技能」中配置。"));
    const table = el("table", "agents-table fluid dense"), head = el("tr"), body = el("tbody");
    for (const label of ["知识库", "文档", "状态", "来源"]) head.append(el("th", "", label));
    const thead = el("thead"); thead.append(head);
    for (const kb of visible) {
      const row = el("tr");
      row.append(el("td", "", kb.name), el("td", "", String(kb.docs)), el("td", "", kb.queryable ? "可查询" : "暂不可查询"), el("td", "", kb.source === "self" ? "平台" : kb.label));
      body.append(row);
    }
    table.append(thead, body); visiblePanel.append(tableScroll(table));
    visiblePanel.append(note(sources.some(source => !source.available) ? "部分知识来源暂不可用，请稍后刷新；已有绑定不受影响。" : visible.length ? "共 " + visible.length + " 个可见知识库" : "尚无可见知识库。"));
    list.append(visiblePanel, renderKnowledgeProvisions({ knowledge, users, groups, edit: openExisting, remove }));
  }
  async function refresh() { if (!current()) return; await transition(async () => { try { await load(); } catch { /* The local message owns read failures. */ } }); }
  const title = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "知识库")); title.append(titleLine, note("查看只读知识库目录，并配置平台或账号知识库的用户组共享。"));
  const actions = el("div", "buttons"), configure = el("a", "button", "配置 Agent"); configure.href = "#access/agents";
  actions.append(button("刷新列表", () => { void refresh(); }, "button small"), button("新增知识库供给", () => openExisting()), configure);
  header.append(title, actions); node.append(header, message, list, editor);
  return {
    node, isBusy: busy, isDirty: () => !!form?.isDirty(), refresh,
    async beforeLeave() { if (!ctx.isCurrent() || disposed) return true; if (busy()) return false; if (form && !await form.beforeLeave()) return false; actionEpoch++; clearForm(); return true; },
    dispose,
  };
}
