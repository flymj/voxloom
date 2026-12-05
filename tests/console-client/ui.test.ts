import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ApiError } from "../../src/admin/console/client/core/errors.ts";
// Loaded dynamically (non-literal specifier) so the DOM-typed client sources stay out of the root tsc program, like the
// feature harness does for feature modules.
const UI_MODULE = new URL("../../src/admin/console/client/ui/index.ts", import.meta.url).href;
const { confirmCheckbox, dataTable, describeError, drawer, emptyState, errorBar, conflictBar, fieldError, foldSection, levelBadge, masterDetail, pageShell, relativeTime, statusBadge, stepper, toast }: any = await import(UI_MODULE);
import { TestNode } from "./support/feature-harness.ts";

const g = globalThis as any;
let doc: any, win: any;
beforeEach(() => {
  doc = { activeElement: null };
  doc.createElement = (tag: string) => new TestNode(tag.toUpperCase(), doc);
  doc.createTextNode = (text: string) => { const n = new TestNode("#text", doc); n.textContent = text; return n; };
  doc.body = doc.createElement("body");
  const listen = new TestNode("DOC", doc);
  doc.addEventListener = (t: string, cb: any) => listen.addEventListener(t, cb);
  doc.removeEventListener = (t: string, cb: any) => listen.removeEventListener(t, cb);
  doc.fire = (t: string, extra: any) => listen.dispatch(t, extra);
  win = new TestNode("WINDOW", doc); win.innerWidth = 1280;
  g.document = doc; g.window = win;
});
const key = (node: TestNode, k: string) => node.dispatch("keydown", { key: k });

describe("badges", () => {
  test("statusBadge classes and text", () => {
    for (const kind of ["ok", "warn", "error", "neutral"] as const) {
      const b = statusBadge(kind, "文字") as any;
      expect(b.textContent).toBe("文字"); expect(b.classList.contains(`vl-badge-${kind}`)).toBe(true);
    }
  });
  test("levelBadge shows 读/写/高 with the high-risk tooltip", () => {
    expect(levelBadge("read").textContent).toBe("读"); expect(levelBadge("write").textContent).toBe("写");
    const high = levelBadge("high", "destructive");
    expect(high.textContent).toBe("高"); expect(high.title).toContain("高风险：破坏性");
    expect(levelBadge("high", "external_send").title).toContain("对外发送");
    expect((levelBadge("high") as any).classList.contains("vl-level-high")).toBe(true);
  });
});

describe("dataTable", () => {
  const rows = [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }];
  const make = (extra: any = {}) => {
    const picked: string[] = [], opened: string[] = [];
    const t = dataTable({ columns: [{ key: "name", label: "名称" }, { key: "id", label: "ID" }], rows, rowId: (r: { id: string }) => r.id,
      onSelect: (id: string) => picked.push(id), onOpen: (id: string) => opened.push(id), empty: emptyState({ message: "还没有条目" }), ...extra });
    doc.body.append(t.el);
    return { t, picked, opened };
  };
  test("sticky header in a scroll container", () => {
    const { t } = make() as any;
    expect(t.el.querySelector(".vl-scroll")).toBeTruthy(); expect(t.el.querySelector("thead").classList.contains("vl-thead-sticky")).toBe(true);
    expect(readFileSync("src/admin/console/client/styles/ui.css", "utf8")).toMatch(/\.vl-grid th \{[^}]*position: sticky/);
    expect(t.el.querySelectorAll(".vl-row").length).toBe(3);
  });
  test("arrow keys move selection and Enter opens", () => {
    const { t, picked, opened } = make();
    const scroll = (t.el as any).querySelector(".vl-scroll");
    key(scroll, "ArrowDown"); key(scroll, "ArrowDown"); key(scroll, "ArrowDown"); key(scroll, "ArrowDown"); key(scroll, "ArrowUp");
    expect(picked).toEqual(["a", "b", "c", "c", "b"]); expect(t.selectedId()).toBe("b");
    expect((t.el as any).querySelector(".selected").dataset.rowId).toBe("b");
    key(scroll, "Enter"); expect(opened).toEqual(["b"]);
  });
  test("empty rows show the empty state, not a bare header", () => {
    const { t } = make({ rows: [] }) as any;
    expect(t.el.querySelector("table").hidden).toBe(true); expect(t.el.querySelector(".vl-table-empty").hidden).toBe(false);
    expect(t.el.textContent).toContain("还没有条目");
    t.setRows(rows); expect(t.el.querySelector("table").hidden).toBe(false);
  });
  test("row menu opens a menu and runs the item; too many columns throw", () => {
    let ran = 0;
    const { t } = make({ rowMenu: () => [{ label: "删除", danger: true, onClick: () => { ran++; } }] }) as any;
    t.el.querySelector(".vl-row-menu").click();
    const item = t.el.querySelector(".vl-menu-item"); expect(item.textContent).toBe("删除");
    item.click(); expect(ran).toBe(1); expect(t.el.querySelector(".vl-menu")).toBeNull();
    expect(() => dataTable({ columns: Array.from({ length: 7 }, (_, i) => ({ key: String(i), label: "x" })), rows: [], rowId: () => "", empty: emptyState({ message: "m" }) })).toThrow();
  });
  test("filter bar wires search, filters and counts", () => {
    const seen: string[] = [];
    const { t } = make({ filterBar: { search: { placeholder: "搜索", onChange: (v: string) => seen.push(v) }, filters: [{ key: "s", label: "状态", options: [{ value: "", label: "全部" }], onChange: (v: string) => seen.push("f" + v) }], counts: "3 个 · 1 需处理" } }) as any;
    const input = t.el.querySelector("input"); input.value = "x"; input.dispatch("input");
    expect(seen).toEqual(["x"]); expect(t.el.querySelector(".vl-counts").textContent).toBe("3 个 · 1 需处理");
    t.setCounts("1 个"); expect(t.el.querySelector(".vl-counts").textContent).toBe("1 个");
  });
});

describe("masterDetail and drawer", () => {
  test("select / onSelect in split mode", () => {
    const detail = doc.createElement("div"), list = doc.createElement("div");
    const md = masterDetail({ list, detail, minListWidth: 400 }) as any;
    const seen: Array<string | null> = []; md.onSelect((id: string | null) => seen.push(id));
    expect(md.el.dataset.selected).toBe("0"); expect(md.el.dataset.mode).toBe("split");
    md.select("x"); md.select("x"); md.select(null);
    expect(seen).toEqual(["x", null]); expect(md.el.dataset.selected).toBe("0");
    expect(md.el.style.gridTemplateColumns).toContain("400px");
  });
  test("narrow viewport moves the detail into a drawer and closing deselects", () => {
    win.innerWidth = 700;
    const detail = doc.createElement("div"), list = doc.createElement("div");
    doc.body.append(masterDetail({ list, detail }).el);
    const md = masterDetail({ list: doc.createElement("div"), detail }) as any;
    const seen: Array<string | null> = []; md.onSelect((id: string | null) => seen.push(id));
    expect(md.el.dataset.mode).toBe("drawer");
    md.select("r1");
    const panel = doc.body.querySelector(".vl-drawer"); expect(panel).toBeTruthy(); expect(detail.parentNode.className).toContain("vl-drawer-body");
    key(panel, "Escape");
    expect(doc.body.querySelector(".vl-drawer")).toBeNull(); expect(md.selected()).toBeNull(); expect(seen).toEqual(["r1", null]);
    expect(detail.parentNode.className).toContain("vl-md-detail");
  });
  test("explicit drawer mode and resize back to split", () => {
    const detail = doc.createElement("div");
    const forced = masterDetail({ list: doc.createElement("div"), detail, mode: "drawer" }) as any;
    forced.select("a"); expect(doc.body.querySelector(".vl-drawer")).toBeTruthy(); forced.select(null); expect(doc.body.querySelector(".vl-drawer")).toBeNull();
    const auto = masterDetail({ list: doc.createElement("div"), detail: doc.createElement("div") }) as any;
    win.innerWidth = 500; auto.select("z"); expect(doc.body.querySelector(".vl-drawer")).toBeTruthy();
    win.innerWidth = 1400; win.dispatch("resize"); expect(doc.body.querySelector(".vl-drawer")).toBeNull();
  });
  test("drawer: ESC closes once, setBusy disables footer, stepper/fieldError/confirmCheckbox", () => {
    let closed = 0;
    const d = drawer({ title: "添加", width: 480, onClose: () => { closed++; } }) as any;
    const b = doc.createElement("button"); d.footer.append(b);
    d.setBusy(true); expect(b.disabled).toBe(true); d.setBusy(false); expect(b.disabled).toBe(false);
    const s = stepper(["填写", "验证", "确认", "保存"]); s.set(2);
    expect(s.el.children.map((c: any) => c.className)).toEqual(["vl-step done", "vl-step done", "vl-step current", "vl-step"]);
    const input = doc.createElement("input"); input.id = "u"; const wrap = doc.createElement("div"); wrap.append(input); d.body.append(wrap);
    fieldError(input, "地址无效"); fieldError(input, "地址无效2");
    expect(wrap.querySelectorAll(".vl-field-error").length).toBe(1); expect(wrap.textContent).toContain("地址无效2");
    fieldError(input, ""); expect(wrap.querySelectorAll(".vl-field-error").length).toBe(0);
    const c = confirmCheckbox("我确认"); expect(c.checked()).toBe(false);
    doc.fire("keydown", { key: "Escape" }); doc.fire("keydown", { key: "Escape" });
    expect(closed).toBe(1); expect(doc.body.querySelector(".vl-drawer")).toBeNull();
  });
});

describe("feedback", () => {
  test("describeError maps known codes, never leaks English or request_failed", () => {
    expect(describeError(new ApiError(409, "revision_conflict", "x")).message).toBe("内容已变化，请核对最新版本。");
    const odd = describeError(new ApiError(500, "weird_code", "Internal Server Error"));
    expect(odd.message).toBe("操作失败，请重试"); expect(odd.detail).toBe("weird_code");
    const generic = describeError(new ApiError(500, "request_failed", "request_failed"));
    expect(generic.message).toBe("操作失败，请重试"); expect(generic.detail).toBe("request_failed");
    expect(describeError(new TypeError("Failed to fetch")).message).toBe("操作失败，请重试");
    expect(describeError(new ApiError(422, "x_y", "凭证验证失败，请检查后重试。")).message).toBe("凭证验证失败，请检查后重试。");
    const bar = errorBar({ code: odd.code, message: odd.message, retry: () => {} }) as any;
    expect(bar.title).toBe("weird_code"); expect(bar.querySelectorAll("button").length).toBe(1);
  });
  test("conflictBar, toast retry and emptyState", () => {
    let v = 0, r = 0, t = 0;
    const bar = conflictBar({ onView: () => v++, onReload: () => r++ }) as any;
    expect(bar.textContent).toBe("内容已在别处更新查看差异载入最新");
    bar.querySelectorAll("button")[0].click(); bar.querySelectorAll("button")[1].click(); expect([v, r]).toEqual([1, 1]);
    const dismiss = toast("error", "保存失败", { retry: () => t++ });
    const node = doc.body.querySelector(".vl-toast") as any; expect(node.getAttribute("role")).toBe("alert");
    node.querySelectorAll("button")[0].click(); expect(t).toBe(1); expect(doc.body.querySelector(".vl-toast")).toBeNull(); dismiss();
    let clicked = 0;
    const e = emptyState({ message: "没有 MCP", action: { label: "添加", onClick: () => clicked++ }, learnMore: "/docs" }) as any;
    e.querySelectorAll("button")[0].click(); expect(clicked).toBe(1); expect(e.querySelector("a").getAttribute("href")).toBe("/docs");
  });
  test("pageShell header: buttons and refresh text", () => {
    let refreshed = 0, at: number | null = Date.now() - 3 * 60_000;
    const s = pageShell({ title: "MCP", subtitle: "说明", primary: { label: "添加", onClick: () => {} }, secondary: { label: "检查", onClick: () => {} }, refresh: { onClick: () => refreshed++, updatedAt: () => at } }) as any;
    expect(s.el.textContent).toContain("更新于 3 分钟前");
    expect(s.el.querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["⟳", "检查", "添加"]);
    s.el.querySelector(".vl-refresh").click(); expect(refreshed).toBe(1);
    at = null; s.tick(); expect(s.el.querySelector(".vl-updated").textContent).toBe(""); s.dispose();
  });
});

describe("foldSection and relativeTime", () => {
  test("summary shows on the closed header only", () => {
    let n = 2;
    const f = foldSection({ title: "高级", summary: () => (n ? `已改 ${n} 项` : "") }) as any;
    expect(f.el.textContent).toBe("▸高级 · 已改 2 项"); expect(f.body.hidden).toBe(true);
    f.el.querySelector("button").click(); expect(f.isOpen()).toBe(true); expect(f.body.hidden).toBe(false); expect(f.el.querySelector("button").textContent).toBe("▸高级");
    n = 0; f.toggle(false); expect(f.el.querySelector("button").textContent).toBe("▸高级");
  });
  test("relativeTime table", () => {
    const now = new Date(2026, 9, 17, 15, 0, 0).getTime();
    const ago = (ms: number) => relativeTime(now - ms, now);
    expect(ago(10_000)).toBe("刚刚"); expect(ago(3 * 60_000)).toBe("3 分钟前"); expect(ago(2 * 3_600_000)).toBe("2 小时前");
    expect(relativeTime(new Date(2026, 9, 16, 23, 0).getTime(), now)).toBe("昨天");
    expect(relativeTime(new Date(2026, 9, 10, 9, 0).getTime(), now)).toBe("10/10");
    expect(relativeTime(now + 5000, now)).toBe("刚刚");
  });
});
