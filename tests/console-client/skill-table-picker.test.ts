import { expect, test } from "bun:test";
import { deferred, featureHarness, flush, type TestNode } from "./support/feature-harness.ts";

const a = "a".repeat(64), b = "b".repeat(64);
const root = (id: string, extra = {}) => ({ id, label: id === "cfg-shared" ? "Shared directory" : id, status: "ready", ...extra });
const entry = (rootId = "cfg-shared", name = "search", digest = a, extra = {}) => ({ id: name + digest, rootId, relativePath: "kit/" + name, status: "valid", name, description: "Find evidence", digest, ...extra });
const scan = (rootId: string, entries: unknown[] = [entry(rootId)], extra = {}) => ({ rootId, relativePath: "", status: "ready", complete: true, entries, plugins: [], discoveredCount: entries.length, ...extra });
function response(path: string): unknown {
  const u = new URL(path, "https://local.invalid");
  if (u.pathname.endsWith("/skill-sources")) return { roots: [root("projects"), root("home"), root("cfg-shared", { source: "configured" }), root("empty", { status: "empty" }), root("missing", { status: "missing" })] };
  const id = u.searchParams.get("rootId")!;
  return scan(id, id === "empty" ? [] : [entry(id, id === "projects" ? "summarize" : "search")], id === "empty" ? { status: "empty" } : {});
}
async function setup(options: any = {}, handler = async (path: string): Promise<unknown> => response(path)) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/extensions/skill-table-picker.ts", import.meta.url)).exists()).toBe(true);
  return featureHarness("./features/extensions/skill-table-picker.ts", "createSkillTablePicker", handler, false, [{ agentId: "a/one", selected: [], ...options }]);
}
type Harness = Awaited<ReturnType<typeof setup>>;
function control(h: Harness, label: string, tag = "input"): TestNode | undefined { return h.page.node.querySelectorAll(tag).find((n: TestNode) => n.getAttribute("aria-label") === label); }
function check(h: Harness, label: string, value: boolean) { const c = control(h, label); expect(c).toBeDefined(); c!.checked = value; c!.dispatch("change"); return c!; }

test("one scrollable table discovers all available roots, prioritizes configured directories and avoids broad home scans", async () => {
  const h = await setup(); await h.page.load();
  expect(h.page.node.querySelectorAll("table")).toHaveLength(1); expect(h.page.node.querySelectorAll(".skill-table-scroll")).toHaveLength(1);
  expect(control(h, "选择 search")).toBeDefined(); expect(control(h, "选择 summarize")).toBeDefined();
  expect(h.calls.slice(1).map(c => c.path)).toEqual([
    "/agents/a%2Fone/skill-sources/scan?rootId=cfg-shared&path=",
    "/agents/a%2Fone/skill-sources/scan?rootId=projects&path=",
    "/agents/a%2Fone/skill-sources/scan?rootId=empty&path=",
  ]);
  expect(h.page.node.textContent).toContain("missing"); expect(h.page.node.textContent).toContain("不可用");
  check(h, "选择 search", true);
  expect(h.page.value.sources).toEqual([{ rootId: "cfg-shared", relativePath: "kit/search", digest: a }]);
  expect(h.calls.every(c => !c.options?.method || c.options.method === "GET")).toBe(true);
});
test("search and source filters remain local and preserve the hidden selection", async () => {
  let notified: unknown;
  const h = await setup({ onChange: (draft: unknown) => { notified = draft; } }); await h.page.load();
  check(h, "选择 search", true); expect(notified).toEqual({ retained: [], sources: [{ name: "search", description: "Find evidence", digest: a, rootId: "cfg-shared", relativePath: "kit/search", kind: "source", sourceState: "current" }] });
  const before = h.calls.length, search = control(h, "搜索 Skills")!;
  search.value = "summarize"; search.dispatch("input"); expect(control(h, "选择 search")).toBeUndefined(); expect(control(h, "选择 summarize")).toBeDefined();
  search.value = ""; search.dispatch("input"); const source = control(h, "筛选 Skill 来源", "select")!; source.value = "projects"; source.dispatch("change");
  expect(control(h, "选择 search")).toBeUndefined(); expect(h.page.value.skills).toEqual([{ name: "search", digest: a }]); expect(h.calls).toHaveLength(before);
  source.value = ""; source.dispatch("change"); expect(control(h, "选择 search")!.checked).toBe(true);
});
test("duplicate references share one row while distinct versions remain explicit conflicts", async () => {
  const h = await setup({}, async path => {
    if (path.endsWith("/skill-sources")) return { roots: [root("cfg-shared", { source: "configured" }), root("projects")] };
    const id = new URL(path, "https://local.invalid").searchParams.get("rootId")!;
    return scan(id, [entry(id), ...(id === "projects" ? [entry(id, "search", b)] : [])]);
  }); await h.page.load();
  const choices = h.page.node.querySelectorAll("input").filter((n: TestNode) => n.getAttribute("aria-label") === "选择 search"); expect(choices).toHaveLength(2);
  check(h, "选择 search", true);
  const other = h.page.node.querySelectorAll("input").filter((n: TestNode) => n.getAttribute("aria-label") === "选择 search").at(-1)!; other.checked = true; other.dispatch("change");
  expect(h.page.value.skills).toHaveLength(2); expect(h.page.isValid()).toBe(false); expect(h.page.node.textContent).toContain("同名不同摘要");
  expect(h.page.value.sources[0].rootId).toBe("cfg-shared");
});
test("installed skills and retained snapshots can be selected without any discovery source", async () => {
  const h = await setup({ selected: [{ name: "old", digest: a }], installed: [{ name: "current", digest: b, description: "Installed copy" }] }, async () => ({ roots: [] })); await h.page.load();
  expect(control(h, "选择快照 old")!.checked).toBe(true); check(h, "选择已安装 current", true); check(h, "选择快照 old", false);
  expect(h.page.value.retained).toEqual([{ name: "current", digest: b }]); check(h, "选择快照 old", true); expect(h.page.value.retained).toHaveLength(2);
});
test("refresh verifies changed and missing selected sources without upgrading their pins", async () => {
  let mode = "current";
  const h = await setup({}, async path => {
    if (path.endsWith("/skill-sources")) return { roots: [root("cfg-shared", { source: "configured" })] };
    return scan("cfg-shared", mode === "missing" ? [] : [entry("cfg-shared", "search", mode === "changed" ? b : a)]);
  }); await h.page.load(); check(h, "选择 search", true); mode = "changed"; await h.page.refresh();
  expect(h.page.value.sources[0].digest).toBe(a); expect(h.page.isValid()).toBe(false); expect(h.page.node.textContent).toContain("来源已变化");
  h.button("采用新摘要 search").click(); expect(h.page.value.sources[0].digest).toBe(b); expect(h.page.isValid()).toBe(true);
  mode = "missing"; await h.page.refresh(); expect(h.page.isValid()).toBe(false); expect(h.page.node.textContent).toContain("来源已缺失"); h.button("取消选择 search").click(); expect(h.page.isValid()).toBe(true);
});
test("a malformed or mismatched root cannot poison valid roots or verify a selected source", async () => {
  let broken = false;
  const h = await setup({}, async path => {
    if (path.endsWith("/skill-sources")) return { roots: [root("cfg-shared", { source: "configured" }), root("projects")] };
    const id = new URL(path, "https://local.invalid").searchParams.get("rootId")!;
    return broken && id === "cfg-shared" ? scan("projects") : scan(id, [entry(id, id === "projects" ? "other" : "search")]);
  }); await h.page.load(); check(h, "选择 search", true); broken = true; await h.page.refresh();
  expect(control(h, "选择 other")).toBeDefined(); expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).toContain("来源未确认"); expect(h.page.isValid()).toBe(false);
});
test("an incomplete empty scan stays unknown instead of claiming there are no skills", async () => {
  const h = await setup({}, async path => path.endsWith("/skill-sources") ? { roots: [root("cfg-shared", { source: "configured" })] } : scan("cfg-shared", [], { complete: false, reason: "inspection_limit" })); await h.page.load();
  expect(h.page.node.textContent).toContain("扫描不完整"); expect(h.page.node.textContent).not.toContain("暂无可用 Skill");
});
test("the 64 skill limit counts selections across the whole catalog", async () => {
  const entries = Array.from({ length: 65 }, (_, i) => entry("cfg-shared", "skill-" + i));
  const h = await setup({}, async path => path.endsWith("/skill-sources") ? { roots: [root("cfg-shared", { source: "configured" })] } : scan("cfg-shared", entries)); await h.page.load();
  for (let i = 0; i < 65; i++) check(h, "选择 skill-" + i, true);
  expect(h.page.value.skills).toHaveLength(65); expect(h.page.isValid()).toBe(false); expect(h.page.node.textContent).toContain("最多 64"); check(h, "选择 skill-0", false); expect(h.page.isValid()).toBe(true);
});
test("metadata stays plain text and keyboard focus survives row updates", async () => {
  const text = '<img src=x onerror="alert(1)">';
  const h = await setup({}, async path => path.endsWith("/skill-sources") ? { roots: [root("cfg-shared", { source: "configured" })] } : scan("cfg-shared", [entry("cfg-shared", "search", a, { description: text })])); await h.page.load();
  const c = control(h, "选择 search")!; c.focus(); check(h, "选择 search", true); expect(h.document.activeElement).toBe(control(h, "选择 search"));
  expect(h.page.node.textContent).toContain(text); expect(h.page.node.querySelectorAll("img")).toHaveLength(0); expect(h.page.node.querySelectorAll("code").some((n: TestNode) => n.getAttribute("aria-label") === a)).toBe(true);
});
test("busy and detached controls cannot change the draft or issue requests", async () => {
  const h = await setup(); await h.page.load(); const old = control(h, "选择 search")!;
  h.page.setBusy(true); check(h, "选择 search", true); expect(h.page.value.skills).toEqual([]); expect(h.button("刷新来源").disabled).toBe(true);
  h.page.setBusy(false); old.checked = true; old.dispatch("change"); expect(h.page.value.skills).toEqual([]);
  h.page.node.remove(); const count = h.calls.length; await h.page.refresh(); expect(h.calls).toHaveLength(count);
});
for (const reject of [false, true]) test("superseded responses are ignored and disposal scrubs detached metadata " + reject, async () => {
  const late = deferred<unknown>(); let first = true;
  const h = await setup({}, async path => {
    if (path.endsWith("/skill-sources")) return { roots: [root("cfg-shared", { source: "configured" })] };
    if (first) { first = false; return late.promise; }
    return scan("cfg-shared");
  }); const pending = h.page.load(); await flush(); await h.page.refresh();
  if (reject) late.reject(new Error("old")); else late.resolve(scan("cfg-shared", [entry("cfg-shared", "search", a, { description: "OLD PRIVATE" })])); await pending;
  expect(h.page.node.textContent).not.toContain("OLD PRIVATE"); expect(h.page.isBusy()).toBe(false);
  const old = control(h, "选择 search")!, description = h.page.node.querySelectorAll("code")[0]; h.dispose(); old.checked = true; old.dispatch("change");
  expect(h.page.node.textContent).toBe(""); expect(old.getAttribute("aria-label")).toBeNull(); expect(description.getAttribute("title")).toBeNull(); expect(h.page.value.skills).toEqual([]);
});
