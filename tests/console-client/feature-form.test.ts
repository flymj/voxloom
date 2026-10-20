import { expect, spyOn, test } from "bun:test";
import { featureHarness, deferred, flush, TestNode } from "./support/feature-harness.ts";

// The browser implementation is bundled in the harness, never imported into
// the server TS program (even a type import would pull in its DOM dependencies).
interface FormTestOptions { autoScroll?: boolean; leaveBehavior?: "save_or_discard" | "discard_only"; validate?(values: Record<string, string | boolean>): string | null }
async function form(request: (path: string, options?: any) => Promise<unknown> = async () => ({}), onSaved?: () => void | Promise<void>, options: FormTestOptions = {}) {
  const definition = { id: "settings-form", title: "服务配置", fields: [
    { key: "label", label: "名称", required: true }, { key: "apiKey", label: "API Key", kind: "password" },
    { key: "enabled", label: "启用", kind: "checkbox" },
  ], initial: { label: "Original", apiKey: "must-not-appear", enabled: true },
    submit: async (values: unknown, context: any) => context.request("/settings-fixture", { method: "PATCH", body: values }), onSaved, ...options };
  return featureHarness("./ui/feature-form.ts", "createFeatureForm", request, false, [definition]);
}

for (const autoScroll of [undefined, true]) test(`a created form reveals itself after attachment (${autoScroll ?? "default"})`, async () => {
  // Real browsers place the editor after the page's list; on a long page an
  // un-revealed form opens entirely below the fold and reads as "the button
  // does nothing". The reveal must happen once the node is connected, because
  // scrolling a detached node is a silent no-op.
  const h = await form(undefined, undefined, autoScroll === undefined ? {} : { autoScroll });
  await flush();
  const calls = (h.page.node as TestNode).scrollIntoViewCalls;
  expect(calls).toEqual([{ connected: true, options: { block: "start", behavior: "smooth" } }]);
  h.dispose();
});

test("autoScroll false leaves the viewport alone without changing form saves", async () => {
  const h = await form(undefined, undefined, { autoScroll: false });
  await flush();
  expect((h.page.node as TestNode).isConnected).toBe(true);
  expect((h.page.node as TestNode).scrollIntoViewCalls).toEqual([]);
  h.input("settings-form-label", "Updated");
  expect(h.page.isDirty()).toBe(true); expect(await h.page.save()).toBe(true);
  expect(h.calls).toHaveLength(1); expect(h.page.isDirty()).toBe(false);
  expect((h.page.node as TestNode).scrollIntoViewCalls).toEqual([]);
  h.dispose();
});

test("manual settings editors open in a drawer and the runtime form is inline", async () => {
  // The auto-mounted integrations form moved to 设置 (secret drawers); account has none.
  const h = await featureHarness("./features/settings/index.ts", "createSettingsPage", async path => {
    if (path === "/models") return { providers: {}, catalog: {} };
    return {};
  }, true);
  const click = async (label: string) => { h.button(label).click(); await flush(); };
  await h.page.refresh(); await click("添加供应商");
  const drawerOf = () => h.document.body.querySelector(".vl-drawer");
  expect(drawerOf()!.querySelector("#provider")).not.toBeNull(); expect(h.byId("provider").scrollIntoViewCalls).toEqual([]);
  await click("添加模型");
  expect(drawerOf()!.querySelector("#model")).not.toBeNull(); expect(h.document.getElementById("provider")).toBeNull();
  await click("运行设置");
  expect(drawerOf()).toBeNull(); expect(h.page.node.querySelector("#settings")).not.toBeNull();
  h.dispose();
});


test("feature form keeps credentials write-only and submits one captured draft", async () => {
  const h = await form();
  expect(h.byId("settings-form-apiKey").value).toBe(""); expect(h.page.node.textContent).not.toContain("must-not-appear");
  h.input("settings-form-label", "Updated"); h.input("settings-form-apiKey", "fixture-secret");
  expect(h.page.isDirty()).toBe(true); expect(await h.page.save()).toBe(true);
  expect(h.calls).toEqual([{ path: "/settings-fixture", options: { method: "PATCH", body: { label: "Updated", apiKey: "fixture-secret", enabled: true } } }]);
  expect(h.byId("settings-form-apiKey").value).toBe(""); expect(h.page.isDirty()).toBe(false);
});

test("feature form clears secrets when required-field validation rejects a draft", async () => {
  const h = await form(); h.input("settings-form-label", " "); h.input("settings-form-apiKey", "fixture-secret");
  expect(await h.page.save()).toBe(false); expect(h.calls).toHaveLength(0); expect(h.page.node.textContent).toContain("名称");
  expect(h.byId("settings-form-apiKey").value).toBe(""); expect(h.byId("settings-form-label").value).toBe(" ");
  expect(h.page.isDirty()).toBe(true); expect(h.page.isBusy()).toBe(false);
});

test("feature form clears secrets when custom validation rejects a draft", async () => {
  const h = await form(undefined, undefined, { validate: values => values.label === "Keep me" ? "名称不可用。" : null });
  h.input("settings-form-label", "Keep me"); h.input("settings-form-apiKey", "fixture-secret");
  expect(await h.page.save()).toBe(false); expect(h.calls).toHaveLength(0); expect(h.page.node.textContent).toContain("名称不可用。");
  expect(h.byId("settings-form-apiKey").value).toBe(""); expect(h.byId("settings-form-label").value).toBe("Keep me");
  expect(h.page.isDirty()).toBe(true); expect(h.page.isBusy()).toBe(false);
});

test("feature form clears secrets when native reportValidity returns false", async () => {
  const h = await form(); h.input("settings-form-label", "Keep me"); h.input("settings-form-apiKey", "fixture-secret");
  // The DOM harness normally reports every form valid, so exercise this branch explicitly.
  h.page.node.reportValidity = () => false;
  expect(await h.page.save()).toBe(false); expect(h.calls).toHaveLength(0);
  expect(h.byId("settings-form-apiKey").value).toBe(""); expect(h.byId("settings-form-label").value).toBe("Keep me");
  expect(h.page.isDirty()).toBe(true); expect(h.page.isBusy()).toBe(false);
});

test("feature form captures invalid events to clear secrets when the browser blocks submit", async () => {
  const listener = spyOn(TestNode.prototype, "addEventListener");
  try {
    const h = await form(); h.input("settings-form-label", "Keep me"); h.input("settings-form-apiKey", "fixture-secret");
    const event = h.byId("settings-form-label").dispatch("invalid", { bubbles: false });
    expect(h.byId("settings-form-apiKey").value).toBe(""); expect(h.byId("settings-form-label").value).toBe("Keep me");
    expect(h.calls).toHaveLength(0); expect(h.page.isDirty()).toBe(true); expect(h.page.isBusy()).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    // Harness events bubble regardless; require capture registration for real non-bubbling invalid events.
    const invalidRegistrations: unknown[][] = listener.mock.calls.filter(([type]) => type === "invalid");
    expect(invalidRegistrations).toEqual([["invalid", expect.any(Function), true]]);
  } finally { listener.mockRestore(); }
});

test("feature form failures clear secrets but retain editable nonsecret values", async () => {
  const h = await form(async () => { throw new Error("private-server-secret"); });
  h.input("settings-form-label", "Keep me"); h.input("settings-form-apiKey", "fixture-secret");
  expect(await h.page.save()).toBe(false);
  expect(h.byId("settings-form-label").value).toBe("Keep me"); expect(h.byId("settings-form-apiKey").value).toBe("");
  expect(h.page.node.textContent).not.toContain("private-server-secret"); expect(h.page.isDirty()).toBe(true);
});

for (const succeeds of [true, false]) test(`feature form disposed during save ignores late result ${succeeds}`, async () => {
  const pending = deferred<unknown>(); const h = await form(() => pending.promise);
  h.input("settings-form-apiKey", "fixture-secret"); const saving = h.page.save();
  expect(h.page.isBusy()).toBe(true); expect(await h.page.save()).toBe(false);
  h.dispose(); if (succeeds) pending.resolve({}); else pending.reject(new Error("private-old-error"));
  expect(await saving).toBe(false); expect(h.byId("settings-form-apiKey").value).toBe(""); expect(h.notices).toEqual([]);
});

test("feature form leave choices preserve, discard or save the same draft", async () => {
  const h = await form(); h.input("settings-form-label", "Draft");
  const stay = h.page.beforeLeave(); await flush(); h.button("继续编辑").click(); expect(await stay).toBe(false);
  expect(h.byId("settings-form-label").value).toBe("Draft");
  const save = h.page.beforeLeave(); await flush(); h.button("保存并离开").click(); expect(await save).toBe(true); expect(h.calls).toHaveLength(1);
  h.input("settings-form-label", "Discard"); const discard = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click(); expect(await discard).toBe(true);
  expect(h.calls).toHaveLength(1);
});

test("discard-only feature form offers stay or discard without executing the action", async () => {
  const h = await form(undefined, undefined, { leaveBehavior: "discard_only" });
  expect(await h.page.beforeLeave()).toBe(true);
  h.input("settings-form-label", "Action draft"); h.input("settings-form-apiKey", "fixture-secret");
  const stay = h.page.beforeLeave(); await flush();
  const dialog = h.document.querySelector("dialog");
  expect(dialog.querySelectorAll("button").map((button: { textContent: string }) => button.textContent)).toEqual(["继续编辑", "放弃并离开"]);
  expect(dialog.textContent).not.toContain("保存后离开");
  h.button("继续编辑").click(); expect(await stay).toBe(false);
  expect(h.byId("settings-form-label").value).toBe("Action draft"); expect(h.byId("settings-form-apiKey").value).toBe("fixture-secret");
  expect(h.page.isDirty()).toBe(true);
  const discard = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click();
  expect(await discard).toBe(true); expect(h.byId("settings-form-apiKey").value).toBe("");
  expect(h.page.isDirty()).toBe(false); expect(h.calls).toHaveLength(0);
});

for (const leaveBehavior of ["save_or_discard", "discard_only"] as const) test(`feature form discard restores the initial controls without submitting (${leaveBehavior})`, async () => {
  const h = await form(undefined, undefined, { leaveBehavior });
  h.input("settings-form-label", "Unsaved draft"); h.input("settings-form-apiKey", "fixture-secret");
  const enabled = h.byId("settings-form-enabled"); enabled.checked = false; enabled.dispatch("change");
  const leave = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click();
  expect(await leave).toBe(true);
  expect(h.byId("settings-form-label").value).toBe("Original"); expect(enabled.checked).toBe(true);
  expect(h.byId("settings-form-apiKey").value).toBe(""); expect(h.page.isDirty()).toBe(false); expect(h.calls).toHaveLength(0);
  h.input("settings-form-label", "Unsaved draft"); expect(h.page.isDirty()).toBe(true);
});

for (const leaveBehavior of ["save_or_discard", "discard_only"] as const) test(`feature form discard restores the last successful save rather than initial values (${leaveBehavior})`, async () => {
  const h = await form(undefined, undefined, { leaveBehavior });
  h.input("settings-form-label", "Saved label"); h.input("settings-form-apiKey", "saved-secret");
  const enabled = h.byId("settings-form-enabled"); enabled.checked = false; enabled.dispatch("change");
  expect(await h.page.save()).toBe(true); expect(h.calls).toHaveLength(1);
  h.input("settings-form-label", "Unsaved label"); h.input("settings-form-apiKey", "unsaved-secret");
  enabled.checked = true; enabled.dispatch("change");
  const leave = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click();
  expect(await leave).toBe(true);
  expect(h.byId("settings-form-label").value).toBe("Saved label"); expect(enabled.checked).toBe(false);
  expect(h.byId("settings-form-apiKey").value).toBe(""); expect(h.page.isDirty()).toBe(false); expect(h.calls).toHaveLength(1);
});

test("feature form discard invalidates another confirmation captured at the same revision", async () => {
  const h = await form(); h.input("settings-form-label", "Unsaved draft");
  const firstDecision = deferred<string>(), secondDecision = deferred<string>();
  let questions = 0; h.context.dialogs.ask = () => (++questions === 1 ? firstDecision.promise : secondDecision.promise);
  const firstLeave = h.page.beforeLeave(), secondLeave = h.page.beforeLeave();
  firstDecision.resolve("discard"); expect(await firstLeave).toBe(true);
  secondDecision.resolve("save"); expect(await secondLeave).toBe(false);
  expect(h.byId("settings-form-label").value).toBe("Original"); expect(h.calls).toHaveLength(0);
});

test("discard-only feature form never executes an unexpected save dialog decision", async () => {
  const h = await form(undefined, undefined, { leaveBehavior: "discard_only" });
  h.input("settings-form-label", "Action draft"); h.context.dialogs.ask = async () => "save";
  expect(await h.page.beforeLeave()).toBe(false); expect(h.calls).toHaveLength(0); expect(h.page.isDirty()).toBe(true);
});

test("discard-only feature form still allows explicit action submission", async () => {
  const h = await form(undefined, undefined, { leaveBehavior: "discard_only" });
  h.input("settings-form-label", "Action draft");
  expect(await h.page.save()).toBe(true); expect(h.calls).toHaveLength(1);
});

test("feature form waits for asynchronous completion before releasing its busy lifecycle", async () => {
  const completion = deferred<void>(); const h = await form(async () => ({}), () => completion.promise);
  h.input("settings-form-label", "Changed"); const saving = h.page.save(); await flush();
  expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
  completion.resolve(); expect(await saving).toBe(true); expect(h.page.isBusy()).toBe(false);
});

test("feature form handles asynchronous completion rejection after disposal", async () => {
  const completion = deferred<void>(); void completion.promise.catch(() => {});
  const h = await form(async () => ({}), () => completion.promise);
  const saving = h.page.save(); await flush(); h.dispose(); completion.reject(new Error("old-secret"));
  expect(await saving).toBe(false); expect(h.notices).toEqual([]);
});

test("feature form does not misreport a confirmed save as failure when its refresh callback fails", async () => {
  const h = await form(async () => ({}), async () => { throw new Error("private-refresh-error"); });
  h.input("settings-form-label", "Saved"); expect(await h.page.save()).toBe(true);
  expect(h.page.isDirty()).toBe(false); expect(h.page.node.textContent).toContain("已保存");
  expect(h.page.node.textContent).not.toContain("private-refresh-error"); expect(h.calls).toHaveLength(1);
});

for (const leaveBehavior of [undefined, "discard_only"] as const) test(`feature form stale confirmation cannot discard a newer draft (${leaveBehavior ?? "default"})`, async () => {
  const h = await form(undefined, undefined, leaveBehavior ? { leaveBehavior } : {}); h.input("settings-form-label", "Old");
  const leave = h.page.beforeLeave(); await flush(); h.input("settings-form-label", "New"); h.input("settings-form-apiKey", "new-secret"); h.button("放弃并离开").click();
  expect(await leave).toBe(false); expect(h.byId("settings-form-label").value).toBe("New");
  expect(h.byId("settings-form-apiKey").value).toBe("new-secret"); expect(h.page.isDirty()).toBe(true); expect(h.calls).toHaveLength(0);
});

// A catalog of dozens of options must not become dozens of stacked fields; the
// section renderer keeps one shared explanation and one dense row per option.
async function checksForm() {
  const definition = { id: "checks-form", title: "知识作用域", fields: [
    { key: "kb-kb1", label: "CUDA 手册", meta: "kb1", kind: "checkbox", section: "kbs" },
    { key: "kb-kb2", label: "专利库", meta: "kb2", kind: "checkbox", section: "kbs", tag: "不可查询" },
    { key: "kb-kb3", label: "周报摘要", meta: "kb3", kind: "checkbox", section: "kbs" },
  ], sections: { kbs: { title: "知识库", hint: "勾选即写入所选 Agent 的知识作用域。", filterable: true } },
    initial: { "kb-kb1": true },
    submit: async (values: unknown, context: any) => context.request("/checks-fixture", { method: "POST", body: values }) };
  return featureHarness("./ui/feature-form.ts", "createFeatureForm", async () => ({}), false, [definition]);
}
type ChecksHarness = Awaited<ReturnType<typeof checksForm>>;
const cells = (h: ChecksHarness): TestNode[] => h.page.node.querySelectorAll(".check-cell");
const boxOf = (cell: TestNode): TestNode => cell.querySelectorAll("input")[0]!;
const selected = (h: ChecksHarness) => cells(h).filter(cell => boxOf(cell).checked).map(cell => boxOf(cell).id);
const countText = (h: ChecksHarness) => h.page.node.querySelectorAll(".section-count")[0]!.textContent;
const check = (h: ChecksHarness, key: string, value: boolean) => { const box = h.byId("checks-form-" + key) as TestNode; box.checked = value; box.dispatch("change"); };

test("a check section renders one dense cell per option instead of a stacked field per option", async () => {
  const h = await checksForm();
  const list = cells(h);
  expect(list).toHaveLength(3);
  // Checkbox, name and identifier share one line; nothing is repeated per option.
  expect(list[0]!.querySelectorAll("input")).toHaveLength(1);
  expect(boxOf(list[0]!).checked).toBe(true);
  expect(list[0]!.textContent).toBe("CUDA 手册kb1");
  expect(list[1]!.textContent).toBe("专利库kb2不可查询");
  expect(h.page.node.querySelectorAll(".field")).toHaveLength(0);
  // Stated once for the group; no option carries its own copy of the explanation.
  const hints: string[] = h.page.node.querySelectorAll(".hint").map((node: TestNode) => node.textContent);
  expect(hints.filter(text => text === "勾选即写入所选 Agent 的知识作用域。")).toHaveLength(1);
  expect(list.flatMap(cell => cell.querySelectorAll(".hint"))).toHaveLength(0);
  expect(countText(h)).toBe("已选 1 / 3");
  h.dispose();
});

test("check section options stay individual values with their own dirty tracking", async () => {
  const h = await checksForm();
  expect(h.page.isDirty()).toBe(false);
  check(h, "kb-kb2", true);
  expect(h.page.isDirty()).toBe(true);
  expect(countText(h)).toBe("已选 2 / 3");
  expect(await h.page.save()).toBe(true);
  expect(h.calls[0]?.options.body).toEqual({ "kb-kb1": true, "kb-kb2": true, "kb-kb3": false });
  h.dispose();
});

test("a section filter narrows the visible options and select-all follows the filter", async () => {
  const h = await checksForm();
  h.input("checks-form-kbs-filter", "专利");
  expect(cells(h).map(cell => cell.hidden)).toEqual([true, false, true]);
  h.button("全选").click();
  // Select-all acts on what is visible, so a filtered family can be picked at once.
  expect(selected(h)).toEqual(["checks-form-kb-kb1", "checks-form-kb-kb2"]);
  expect(countText(h)).toBe("已选 2 / 3");
  h.button("清空").click();
  // Clearing is total: it also drops selections the filter currently hides.
  expect(selected(h)).toHaveLength(0);
  expect(h.page.isDirty()).toBe(true);
  expect(await h.page.save()).toBe(true);
  expect(h.calls[0]?.options.body).toEqual({ "kb-kb1": false, "kb-kb2": false, "kb-kb3": false });
  h.dispose();
});

test("a section filter with no match says so instead of showing an empty grid", async () => {
  const h = await checksForm();
  const empty = h.page.node.querySelectorAll(".section-empty")[0]!;
  expect(empty.hidden).toBe(true);
  h.input("checks-form-kbs-filter", "zzz");
  expect(cells(h).every(cell => cell.hidden)).toBe(true);
  expect(empty.hidden).toBe(false);
  expect(empty.textContent).toBe("没有匹配项。");
  expect(countText(h)).toBe("已选 1 / 3");
  h.input("checks-form-kbs-filter", "");
  expect(empty.hidden).toBe(true);
  h.dispose();
});

test("syncSections refreshes counters after a page reseeds checkboxes directly", async () => {
  const h = await checksForm();
  (h.byId("checks-form-kb-kb3") as TestNode).checked = true;
  expect(countText(h)).toBe("已选 1 / 3");
  h.page.syncSections();
  expect(countText(h)).toBe("已选 2 / 3");
  h.dispose();
});

test("discarding a draft restores check section options and their counter", async () => {
  const h = await checksForm();
  check(h, "kb-kb3", true);
  const leave = h.page.beforeLeave(); await flush();
  h.button("放弃并离开").click();
  expect(await leave).toBe(true);
  expect((h.byId("checks-form-kb-kb3") as TestNode).checked).toBe(false);
  expect(countText(h)).toBe("已选 1 / 3");
  h.dispose();
});

// Repository grants are per-repo choices, not yes/no boxes, but they deserve the
// same dense treatment: one line per repository instead of a stacked field each.
async function repoForm() {
  const modes: Array<[string, string]> = [["off", "不授权"], ["read_only", "只读"], ["controlled_write", "受控写入"]];
  const definition = { id: "repo-form", title: "仓库授权", fields: [
    { key: "repository-w1", label: "voxloom", kind: "select", section: "repos", options: modes, selectedValues: ["read_only", "controlled_write"] },
    { key: "repository-w2", label: "aerie", kind: "select", section: "repos", options: modes, selectedValues: ["read_only", "controlled_write"], tag: "原授权不可用" },
  ], sections: { repos: { title: "代码仓库", hint: "每个仓库独立授权。", countLabel: "已授权" } },
    initial: { "repository-w1": "read_only", "repository-w2": "off" },
    submit: async (values: unknown, context: any) => context.request("/repo-fixture", { method: "POST", body: values }) };
  return featureHarness("./ui/feature-form.ts", "createFeatureForm", async () => ({}), false, [definition]);
}
const repoCells = (h: Awaited<ReturnType<typeof repoForm>>): TestNode[] => h.page.node.querySelectorAll(".check-cell");
const repoCount = (h: Awaited<ReturnType<typeof repoForm>>) => h.page.node.querySelectorAll(".section-count")[0]!.textContent;

test("a select section renders one dense line per option with a granted counter", async () => {
  const h = await repoForm();
  const list = repoCells(h);
  expect(list).toHaveLength(2);
  // The control sits on the same line as its name; nothing stacks vertically.
  expect(list[0]!.querySelectorAll("select")).toHaveLength(1);
  expect(list[0]!.querySelectorAll(".check-name")[0]!.textContent).toBe("voxloom");
  expect((list[0]!.querySelectorAll("select")[0] as TestNode).value).toBe("read_only");
  expect(list[1]!.textContent).toContain("原授权不可用");
  expect(h.page.node.querySelectorAll(".field")).toHaveLength(0);
  expect(repoCount(h)).toBe("已授权 1 / 2");
  h.dispose();
});

test("a select section counter follows grants and submits every choice", async () => {
  const h = await repoForm();
  h.input("repo-form-repository-w2", "controlled_write", "change");
  expect(repoCount(h)).toBe("已授权 2 / 2");
  expect(h.page.isDirty()).toBe(true);
  expect(await h.page.save()).toBe(true);
  expect(h.calls[0]?.options.body).toEqual({ "repository-w1": "read_only", "repository-w2": "controlled_write" });
  h.dispose();
});

test("a section without checkboxes offers no bulk actions and no filter", async () => {
  const h = await repoForm();
  // Select-all has no honest meaning for tri-state grants; the counter still does.
  expect(h.page.node.querySelectorAll("button").filter((b: TestNode) => b.textContent === "全选" || b.textContent === "清空")).toHaveLength(0);
  expect(h.page.node.querySelectorAll("input[type=search]")).toHaveLength(0);
  expect(repoCount(h)).toBe("已授权 1 / 2");
  h.dispose();
});

test("fold groups the marked fields in one collapsed section placed after the plain ones; its summary follows the values and a save error opens it", async () => {
  const definition = { id: "fold-form", title: "折叠", fields: [
    { key: "name", label: "名称", required: true }, { key: "mode", label: "模式", kind: "select", options: [["a", "甲"], ["b", "乙"]], fold: "advanced" },
    { key: "note", label: "备注", fold: "advanced" }, { key: "last", label: "最后" },
  ], folds: { advanced: { title: "高级", summary: (v: Record<string, string>) => `模式 ${v.mode} · ${v.note || "无备注"}` } },
    initial: { name: "n", mode: "a", note: "", last: "l" }, validate: (v: Record<string, string>) => v.note === "bad" ? "备注无效" : null, submit: async () => ({}) };
  const h = await featureHarness("./ui/feature-form.ts", "createFeatureForm", async () => ({}), false, [definition]);
  await flush();
  const fold = h.page.node.querySelectorAll(".vl-fold")[0] as TestNode;
  expect(h.page.node.querySelectorAll(".vl-fold")).toHaveLength(1);
  expect(fold.className).not.toContain("open");
  const inside = (id: string) => fold.querySelectorAll("*").some((n: TestNode) => n.id === id);
  expect(inside("fold-form-mode")).toBe(true); expect(inside("fold-form-note")).toBe(true);
  expect(inside("fold-form-name")).toBe(false); expect(inside("fold-form-last")).toBe(false);
  expect(fold.querySelectorAll(".vl-fold-head")[0]!.textContent).toContain("高级 · 模式 a · 无备注");
  h.input("fold-form-note", "bad");
  expect(fold.querySelectorAll(".vl-fold-head")[0]!.textContent).toContain("模式 a · bad");
  h.button("保存").click(); await flush();
  expect(fold.className).toContain("open"); expect(h.page.node.textContent).toContain("备注无效");
  h.dispose();
});
