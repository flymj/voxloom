import type { FeatureContext, FeaturePage } from "../types.ts";
import { button, el, note, tableScroll } from "../../ui/dom.ts";
import { parseVisibleKbs } from "../../ui/kb-picker.ts";

export function createPlatformKnowledgePage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "feature-page"), header = el("header", "page-head"), content = el("section", "panel");
  const message = note(""), list = el("div");
  let disposed = false, generation = 0;
  const current = () => !disposed && ctx.isCurrent();
  const refresh = button("刷新列表", () => { void load(); }, "button small");
  const configure = el("a", "button", "配置 Agent"); configure.href = "#access/agents";
  header.append(el("h1", "", "知识库"), refresh, configure);
  content.append(note("查看平台可用的知识库；在 Agent 的「知识与技能」中按名称勾选绑定。"), message, list);
  node.append(header, content);
  async function load() {
    const attempt = ++generation;
    refresh.disabled = true; message.textContent = "正在读取知识库…";
    try {
      ctx.guard(); const value = await ctx.request("/knowledge/visible"); ctx.guard();
      if (!current() || generation !== attempt) return;
      const rows = parseVisibleKbs(value);
      if (!rows) throw new Error("invalid catalog");
      const sources = (value as { sources?: Array<{ available: boolean }> }).sources;
      list.replaceChildren();
      const table = el("table", "agents-table fluid dense"), head = el("tr"), body = el("tbody");
      for (const label of ["知识库", "文档", "状态", "来源"]) head.append(el("th", "", label));
      const thead = el("thead"); thead.append(head);
      for (const kb of rows) {
        const row = el("tr");
        row.append(el("td", "", kb.name), el("td", "", String(kb.docs)), el("td", "", kb.queryable ? "可查询" : "暂不可查询"), el("td", "", kb.source === "self" ? "平台" : kb.label));
        body.append(row);
      }
      table.append(thead, body); list.append(tableScroll(table));
      message.textContent = sources?.some(source => !source.available) ? "部分知识来源暂不可用，请稍后刷新；已有绑定不受影响。" : rows.length ? "共 " + rows.length + " 个知识库" : "尚无可用知识库。";
    } catch {
      if (current() && generation === attempt) message.textContent = "知识库列表读取失败，请刷新重试。";
    } finally { if (current() && generation === attempt) refresh.disabled = false; }
  }
  return { node, refresh: load, isDirty: () => false, isBusy: () => false, beforeLeave: async () => true, dispose() { disposed = true; generation++; list.replaceChildren(); } };
}
