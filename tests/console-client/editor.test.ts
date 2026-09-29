import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { ApiError } from "../../src/admin/console/client/core/errors.ts";
import type { EditorDocument } from "../../src/admin/console/client/core/editor.ts";

type Draft = { name: string; items: string[] };
const document = (id = "agent-a", revision = 1): EditorDocument<Draft> => ({ objectId: id, revision, value: { name: "Agent", items: ["one"] } });
async function make(save: (input: EditorDocument<Draft>) => Promise<EditorDocument<Draft>> = async input => ({ ...input, objectId: input.objectId ?? "created", revision: (input.revision ?? 0) + 1 })) {
  expect(await Bun.file(resolve(import.meta.dir, "../../src/admin/console/client/core/editor.ts")).exists()).toBe(true);
  const { createEditor } = await import("../../src/admin/console/client/core/editor.ts");
  return createEditor<Draft>({ save, validate: value => value.name.trim() ? null : "请填写名称" });
}
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

test("editor clones inputs and snapshots without losing drafts between reads", async () => {
  const editor = await make(); const source = document();
  expect(editor.open(source)).toBe(true); source.value.items.push("external");
  const view = editor.view(); view.draft!.items.push("snapshot");
  expect(editor.view().draft!.items).toEqual(["one"]);
  editor.change({ name: "Changed", items: ["two"] });
  expect(editor.view()).toMatchObject({ dirty: true, objectId: "agent-a", revision: 1 });
  expect(editor.view().draft).toEqual({ name: "Changed", items: ["two"] });
  expect(editor.open(document("agent-b"))).toBe(false);
  expect(editor.view().objectId).toBe("agent-a");
});

test("editor reversion clears dirty and saves with captured id and revision", async () => {
  const writes: EditorDocument<Draft>[] = [];
  const editor = await make(async input => { writes.push(input); return { ...input, revision: 2 }; });
  editor.open(document()); editor.change({ name: "Changed", items: ["one"] });
  editor.change({ name: "Agent", items: ["one"] }); expect(editor.view().dirty).toBe(false);
  editor.change({ name: "Changed", items: ["one"] }); expect(await editor.save()).toBe(true);
  expect(writes).toEqual([{ objectId: "agent-a", revision: 1, value: { name: "Changed", items: ["one"] } }]);
  expect(editor.view()).toMatchObject({ revision: 2, dirty: false, status: "editing" });
});

test("editor validates before writing and retains the invalid draft", async () => {
  let writes = 0; const editor = await make(async input => { writes++; return input; });
  editor.open(document()); editor.change({ name: "", items: [] });
  expect(await editor.save()).toBe(false); expect(writes).toBe(0);
  expect(editor.view()).toMatchObject({ status: "error", error: "请填写名称", dirty: true });
});

test("editor prevents duplicate saves and edits while a save is pending", async () => {
  const pending = deferred<EditorDocument<Draft>>(); let writes = 0;
  const editor = await make(() => { writes++; return pending.promise; });
  editor.open(document()); editor.change({ name: "Changed", items: [] });
  const saving = editor.save(); expect(editor.view().status).toBe("saving");
  expect(editor.change({ name: "Late", items: [] })).toBe(false); expect(await editor.save()).toBe(false);
  pending.resolve({ objectId: "agent-a", revision: 2, value: { name: "Changed", items: [] } });
  expect(await saving).toBe(true); expect(writes).toBe(1);
});

for (const outcome of ["success", "failure"] as const) test(`editor reset rejects a late ${outcome} without contaminating the next object`, async () => {
  const pending = deferred<EditorDocument<Draft>>(); const editor = await make(() => pending.promise);
  editor.open(document()); editor.change({ name: "Old private draft", items: [] });
  const saving = editor.save(); editor.reset(); editor.open(document("agent-b", 7));
  if (outcome === "success") pending.resolve({ objectId: "agent-a", revision: 2, value: { name: "Old", items: [] } });
  else pending.reject(new Error("Old private error"));
  expect(await saving).toBe(false);
  expect(editor.view()).toMatchObject({ objectId: "agent-b", revision: 7, status: "editing", error: "", dirty: false });
});

test("editor conflict retains the original revision and draft until explicit discard", async () => {
  const editor = await make(async () => { throw new ApiError(409, "revision_conflict", "内容已变化，请核对最新版本。"); });
  editor.open(document()); editor.change({ name: "Draft", items: [] });
  expect(await editor.save()).toBe(false);
  expect(editor.view()).toMatchObject({ status: "conflict", revision: 1, dirty: true, draft: { name: "Draft" } });
  expect(editor.open(document("agent-a", 2))).toBe(false);
  expect(editor.open(document("agent-a", 2), true)).toBe(true);
  expect(editor.view()).toMatchObject({ status: "editing", revision: 2, dirty: false });
});

test("editor unknown failures and mismatched save results cannot become success", async () => {
  const editor = await make(async () => { throw new Error("private-token-error"); });
  editor.open(document()); editor.change({ name: "Draft", items: [] });
  expect(await editor.save()).toBe(false); expect(editor.view().error).not.toContain("private-token-error");
  const other = await make(async () => document("agent-b", 2)); other.open(document()); other.change({ name: "Draft", items: [] });
  expect(await other.save()).toBe(false); expect(other.view().objectId).toBe("agent-a"); expect(other.view().dirty).toBe(true);
});

test("editor new object obtains its created identity without a fake default selection", async () => {
  const editor = await make(); editor.open({ objectId: null, revision: null, value: { name: "New", items: [] } });
  expect(await editor.save()).toBe(true); expect(editor.view()).toMatchObject({ objectId: "created", revision: 1, dirty: false });
});

for (const decision of ["stay", "discard", "save"] as const) test(`editor leaving respects explicit ${decision}`, async () => {
  let writes = 0; const editor = await make(async value => { writes++; return { ...value, revision: 2 }; });
  editor.open(document()); editor.change({ name: "Draft", items: [] });
  expect(await editor.leave(async () => decision)).toBe(decision !== "stay");
  expect(writes).toBe(decision === "save" ? 1 : 0);
  expect(editor.view().status).toBe(decision === "stay" ? "editing" : "closed");
});

test("editor stale leave confirmation cannot discard a newly edited draft", async () => {
  const choice = deferred<"discard">(); const editor = await make(); editor.open(document()); editor.change({ name: "Draft", items: [] });
  const leaving = editor.leave(() => choice.promise); editor.change({ name: "Newer", items: [] }); choice.resolve("discard");
  expect(await leaving).toBe(false); expect(editor.view().draft!.name).toBe("Newer");
});

test("editor failed save prevents navigation and reset purges both copies", async () => {
  const editor = await make(async () => { throw new ApiError(409, "revision_conflict", "冲突"); });
  editor.open(document()); editor.change({ name: "private draft", items: ["secret"] });
  expect(await editor.leave(async () => "save")).toBe(false); expect(editor.view().dirty).toBe(true);
  editor.reset(); expect(editor.view()).toMatchObject({ status: "closed", original: null, draft: null, error: "", objectId: null, revision: null });
});

test("editor save-and-leave does not discard a draft changed by a completion observer", async () => {
  const editor = await make(); editor.open(document()); editor.change({ name: "Draft", items: [] });
  let changed = false;
  editor.subscribe(view => {
    if (!changed && view.status === "editing" && view.revision === 2) {
      changed = true; editor.change({ name: "New edit", items: [] });
    }
  });
  expect(await editor.leave(async () => "save")).toBe(false);
  expect(editor.view()).toMatchObject({ draft: { name: "New edit" }, dirty: true });
});

test("editor observers cannot mutate internal state and unsubscribe stops notifications", async () => {
  const editor = await make(); const calls: string[] = [];
  const off = editor.subscribe(view => { calls.push(view.status); if (view.draft) view.draft.name = "tampered"; });
  editor.open(document()); expect(editor.view().draft!.name).toBe("Agent");
  off(); editor.reset(); expect(calls).toEqual(["closed", "editing"]);
});
