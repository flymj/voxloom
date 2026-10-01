import { expect, test } from "bun:test";
import { featureHarness, flush, deferred, type TestNode } from "./support/feature-harness.ts";
const a = "a".repeat(64), b = "b".repeat(64);
const plugin = { id: "p", rootId: "projects", relativePath: "kit", label: "Research kit", complete: true, entryIds: ["one", "two", "bad"] };
const one = { id: "one", rootId: "projects", relativePath: "kit/one", status: "valid", name: "search", description: "Find evidence", digest: a, plugin };
const two = { ...one, id: "two", name: "summarize", relativePath: "kit/two", description: "Summarize evidence" };
const bad = { id: "bad", rootId: "projects", relativePath: "kit/bad", status: "invalid", reason: "Invalid SKILL.md", plugin };
function scan(entries: any[] = [one, two, bad], extra = {}) { return { rootId: "projects", relativePath: "", status: "ready", complete: true, entries, plugins: [plugin], discoveredCount: entries.length, ...extra }; }
function response(path: string): unknown {
  const u = new URL(path, "https://local.invalid");
  if (u.pathname.endsWith("/skill-sources")) return { roots: [{ id: "projects", label: "Projects", status: "ready" }, { id: "empty", label: "Empty root", status: "empty" }, { id: "missing", label: "Missing root", status: "missing" }] };
  if (u.pathname.endsWith("/browse")) return { rootId: u.searchParams.get("rootId"), relativePath: u.searchParams.get("path"), status: "ready", complete: true, directories: u.searchParams.get("path") ? [] : [{ name: "kit", relativePath: "kit" }] };
  return scan(undefined, { rootId: u.searchParams.get("rootId"), relativePath: u.searchParams.get("path") });
}
async function setup(options: any = {}, handler = async (path: string): Promise<unknown> => response(path)) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/extensions/skill-picker.ts", import.meta.url)).exists()).toBe(true);
  return featureHarness("./features/extensions/skill-picker.ts", "createSkillPicker", handler, false, [{ agentId: "a/one", selected: [], ...options }]);
}
function check(h: Awaited<ReturnType<typeof setup>>, label: string, checked: boolean) {
  const c = h.page.node.querySelectorAll("input").find((n: TestNode) => n.getAttribute("aria-label") === label);
  expect(c).toBeDefined(); c.checked = checked; c.dispatch("change"); return c;
}
function input(h: Awaited<ReturnType<typeof setup>>, label: string) { return h.page.node.querySelectorAll("input").find((n: TestNode) => n.getAttribute("aria-label") === label); }
test("roots and folders are authorized relative GETs, never writes", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.load();
  expect(h.page.node.textContent).toContain("Missing root"); expect(h.page.node.textContent).toContain("不可用");
  h.button("打开文件夹 kit").click(); await flush();
  expect(h.calls.some(c => c.path === "/agents/a%2Fone/skill-sources/browse?rootId=projects&path=kit")).toBe(true);
  h.button("上一级").click(); await flush(); check(h, "选择 search", true);
  expect(h.calls.every(c => !c.options?.method || c.options.method === "GET")).toBe(true);
  expect(h.page.value.sources).toEqual([{ rootId: "projects", relativePath: "kit/one", digest: a }]);
});
test("local search preserves whole Plugin membership, mixed checkbox and invalid members", async () => {
  const h = await setup(); await h.page.load(); check(h, "选择 search", true);
  expect(input(h, "选择 Plugin Research kit").indeterminate).toBe(true);
  const before = h.calls.length; const search = input(h, "搜索 Skills"); search.value = "Find evidence"; search.dispatch("input");
  expect(input(h, "选择 summarize")).toBeUndefined(); check(h, "选择 Plugin Research kit", true);
  expect(h.page.value.skills.map((s: any) => s.name)).toEqual(["search", "summarize"]); expect(h.calls).toHaveLength(before);
  expect(input(h, "选择 Plugin Research kit").checked).toBe(true);
  check(h, "选择 Plugin Research kit", false); expect(h.page.value.skills).toEqual([]);
  search.value = ""; search.dispatch("input"); expect(h.page.node.textContent).toContain("无效成员"); expect(h.page.node.textContent).toContain("Invalid SKILL.md");
});
for (const extra of [{ complete: false }, { plugins: [{ ...plugin, complete: false }] }, { plugins: [{ ...plugin, entryIds: [...plugin.entryIds, "unknown"] }] }]) test("incomplete scan or Plugin cannot select all, but valid individuals remain selectable " + JSON.stringify(extra), async () => {
  const h = await setup({}, async path => path.includes("/scan?") ? scan(undefined, extra) : response(path)); await h.page.load();
  expect(input(h, "选择 Plugin Research kit").disabled).toBe(true); check(h, "选择 Plugin Research kit", true); expect(h.page.value.skills).toEqual([]);
  check(h, "选择 search", true); expect(h.page.isValid()).toBe(true); expect(h.page.value.skills).toHaveLength(1);
});
test("all known members in an incomplete Plugin still show partial, never checked", async () => {
  const h = await setup({}, async path => path.includes("/scan?") ? scan(undefined, { complete: false }) : response(path)); await h.page.load();
  check(h, "选择 search", true); check(h, "选择 summarize", true);
  expect(input(h, "选择 Plugin Research kit").checked).toBe(false); expect(input(h, "选择 Plugin Research kit").indeterminate).toBe(true);
});
test("unfiltered count mismatch cannot pretend complete Plugin membership", async () => {
  const h = await setup({}, async path => path.includes("/scan?") ? scan(undefined, { discoveredCount: 4 }) : response(path)); await h.page.load();
  expect(input(h, "选择 Plugin Research kit").disabled).toBe(true);
});
test("keyboard checkbox focus survives checklist rerenders and search keeps its control", async () => {
  const h = await setup(); await h.page.load(); const control = input(h, "选择 search"); control.focus(); check(h, "选择 search", true);
  expect(h.document.activeElement).toBe(input(h, "选择 search")); const search = input(h, "搜索 Skills"); search.focus(); search.value = "evidence"; search.dispatch("input");
  expect(h.document.activeElement).toBe(search);
});
test("source refresh rechecks picks outside the current folder without upgrading", async () => {
  let changed = false;
  const h = await setup({}, async path => {
    const u = new URL(path, "https://local.invalid");
    if (u.pathname.endsWith("/scan")) { const folder = u.searchParams.get("path"); return scan(folder === "other" ? [] : [{ ...one, digest: changed ? b : a }], { relativePath: folder, plugins: [] }); }
    if (u.pathname.endsWith("/browse")) return { rootId: "projects", relativePath: u.searchParams.get("path"), status: "ready", complete: true, directories: [{ name: "other", relativePath: "other" }] };
    return response(path);
  }); await h.page.load(); check(h, "选择 search", true); h.button("打开文件夹 other").click(); await flush(); changed = true; await h.page.refresh();
  expect(h.calls.some(c => c.path.endsWith("/scan?rootId=projects&path=kit%2Fone"))).toBe(true); expect(h.page.isValid()).toBe(false); expect(h.page.value.sources[0].digest).toBe(a);
});
test("metadata is plain text and digest has an accessible full value", async () => {
  const x = '<img src=x onerror="alert(1)">'; const h = await setup({}, async path => path.includes("/scan?") ? scan([{ ...one, description: x, plugin: { ...plugin, label: x } }], { plugins: [{ ...plugin, label: x, entryIds: ["one"] }] }) : response(path));
  await h.page.load(); expect(h.page.node.textContent).toContain(x); expect(h.page.node.querySelectorAll("img")).toHaveLength(0);
  expect(h.page.node.querySelectorAll("code").some((n: TestNode) => n.getAttribute("title") === a && n.getAttribute("aria-label") === a)).toBe(true);
});
test("refresh marks changed source without upgrading and requires explicit new digest", async () => {
  let digest = a; const h = await setup({}, async path => path.includes("/scan?") ? scan([{ ...one, digest }], { plugins: [] }) : response(path)); await h.page.load(); check(h, "选择 search", true);
  digest = b; await h.page.refresh(); expect(h.page.value.sources[0].digest).toBe(a); expect(h.page.isValid()).toBe(false); expect(h.page.node.textContent).toContain("来源已变化");
  h.button("采用新摘要 search").click(); expect(h.page.value.sources[0].digest).toBe(b); expect(h.page.isValid()).toBe(true);
});
test("missing or unverified sources block Apply while owned snapshots remain", async () => {
  let result = scan(); const h = await setup({ selected: [{ name: "old", digest: b }] }, async path => path.includes("/scan?") ? result : response(path)); await h.page.load(); check(h, "选择 search", true);
  result = scan([], { plugins: [] }); await h.page.refresh(); expect(h.page.node.textContent).toContain("来源已缺失"); expect(h.page.isValid()).toBe(false);
  expect(h.page.value.retained).toEqual([{ name: "old", digest: b }]); h.button("取消选择 search").click(); expect(h.page.isValid()).toBe(true); expect(h.page.isDirty()).toBe(false);
});
test("same name/digest dedupes but different digests conflict explicitly", async () => {
  const h = await setup({ selected: [{ name: "search", digest: a }] }, async path => path.includes("/scan?") ? scan([one, { ...one, id: "other", relativePath: "other", digest: b }], { plugins: [] }) : response(path));
  await h.page.load(); check(h, "选择 search", true); expect(h.page.value.skills).toHaveLength(1);
  const choices = h.page.node.querySelectorAll("input").filter((n: TestNode) => n.getAttribute("aria-label") === "选择 search"); const other = choices.at(-1); other.checked = true; other.dispatch("change");
  expect(h.page.value.skills).toHaveLength(2); expect(h.page.isValid()).toBe(false); expect(h.page.node.textContent).toContain("同名不同摘要");
});
test("64 cap is applied after dedupe, not by visible row count", async () => {
  const entries = Array.from({ length: 65 }, (_, i) => ({ ...one, id: String(i), name: `skill-${i}`, relativePath: `kit/${i}` }));
  const h = await setup({}, async path => path.includes("/scan?") ? scan(entries, { plugins: [{ ...plugin, entryIds: entries.map(e => e.id) }] }) : response(path)); await h.page.load(); check(h, "选择 Plugin Research kit", true);
  expect(h.page.value.skills).toHaveLength(65); expect(h.page.isValid()).toBe(false); expect(h.page.node.textContent).toContain("最多 64"); h.button("取消选择 skill-0").click(); expect(h.page.isValid()).toBe(true);
});
test("installed version is retained independently from an older selected snapshot", async () => {
  const h = await setup({ selected: [{ name: "search", digest: a }], installed: [{ name: "search", digest: b, description: "new install" }] }); await h.page.load();
  expect(h.page.value.retained).toEqual([{ name: "search", digest: a }]); expect(h.page.node.textContent).toContain("保留快照");
  h.button("取消选择 search").click(); check(h, "选择已安装 search", true); expect(h.page.value.retained).toEqual([{ name: "search", digest: b }]);
});
test("unchecking an old snapshot keeps it available to reselect without its source", async () => {
  const h = await setup({ selected: [{ name: "old", digest: b }] }); await h.page.load();
  h.button("取消选择 old").click(); check(h, "选择快照 old", true);
  expect(h.page.value.retained).toEqual([{ name: "old", digest: b }]); expect(h.page.isDirty()).toBe(false);
});
test("busy lock rejects programmatic changes and detached controls are inert", async () => {
  const h = await setup(); await h.page.load(); const c = input(h, "选择 search"); h.page.setBusy(true); check(h, "选择 search", true); expect(h.page.value.skills).toEqual([]);
  expect(h.button("刷新来源").disabled).toBe(true); expect(h.button("打开文件夹 kit").disabled).toBe(true);
  h.page.setBusy(false); check(h, "选择 search", true); const before = h.page.value; c.checked = false; c.dispatch("change"); expect(h.page.value).toEqual(before);
  h.page.node.remove(); h.button; const count = h.calls.length; await h.page.refresh(); expect(h.calls).toHaveLength(count);
});
for (const reject of [false, true]) test("late scan " + reject + " is ignored on supersession and dispose", async () => {
  const late = deferred<unknown>(); let reads = 0;
  const h = await setup({}, async path => path.includes("/scan?") && ++reads === 1 ? late.promise : response(path)); const loading = h.page.load(); await flush(); await h.page.refresh();
  if (reject) late.reject(new Error("old")); else late.resolve(scan([{ ...one, description: "OLD PRIVATE" }])); await loading;
  expect(h.page.node.textContent).not.toContain("OLD PRIVATE"); expect(h.page.isBusy()).toBe(false); const old = input(h, "选择 search"); h.dispose(); old.checked = true; old.dispatch("change"); expect(h.page.node.textContent).toBe(""); expect(h.page.value.skills).toEqual([]);
});
test("failed or malformed catalog stays unknown and never renders a false empty success", async () => {
  const h = await setup({}, async path => path.includes("/scan?") ? { bogus: [] } : response(path)); await h.page.load(); expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("没有可用 Skill");
});
