import { expect, spyOn, test } from "bun:test";
import { featureHarness, deferred, flush, TestNode } from "./support/feature-harness.ts";

// The browser implementation is bundled in the harness, never imported into
// the server TS program (even a type import would pull in its DOM dependencies).
interface FormTestOptions { leaveBehavior?: "save_or_discard" | "discard_only"; validate?(values: Record<string, string | boolean>): string | null }
async function form(request: (path: string, options?: any) => Promise<unknown> = async () => ({}), onSaved?: () => void | Promise<void>, options: FormTestOptions = {}) {
  const definition = { id: "settings-form", title: "服务配置", fields: [
    { key: "label", label: "名称", required: true }, { key: "apiKey", label: "API Key", kind: "password" },
    { key: "enabled", label: "启用", kind: "checkbox" },
  ], initial: { label: "Original", apiKey: "must-not-appear", enabled: true },
    submit: async (values: unknown, context: any) => context.request("/settings-fixture", { method: "PATCH", body: values }), onSaved, ...options };
  return featureHarness("./ui/feature-form.ts", "createFeatureForm", request, false, [definition]);
}

test("a created form reveals itself after attachment so long pages cannot hide it", async () => {
  // Real browsers place the editor after the page's list; on a long page an
  // un-revealed form opens entirely below the fold and reads as "the button
  // does nothing". The reveal must happen once the node is connected, because
  // scrolling a detached node is a silent no-op.
  const h = await form();
  await flush();
  const calls = (h.page.node as TestNode).scrollIntoViewCalls;
  expect(calls).toHaveLength(1);
  expect(calls[0]?.connected).toBe(true);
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
