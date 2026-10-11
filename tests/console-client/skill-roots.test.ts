import { expect, test } from "bun:test";
import { responseError } from "../../src/admin/console/client/core/errors.ts";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const team = { id: "team", label: "团队", path: "/shared/team-skills" };
type Root = typeof team;
const listing = (path = "/shared") => ({ path, parentPath: path === "/shared" ? "/" : "/shared", roots: [{ label: "共享目录", path: "/shared" }], directories: path === "/shared" ? [{ name: "personal-skills", path: "/shared/personal-skills" }] : [], status: path === "/shared" ? "ready" : "empty", complete: true });
async function setup(handler?: (path: string, options: any) => Promise<unknown>, options: Record<string, unknown> = {}, operator = true) {
  let roots: Root[] = [team];
  return featureHarness("./features/extensions/skill-roots.ts", "createSkillRoots", async (path, init) => {
    if (handler) return handler(path, init);
    if (path.startsWith("/settings/skill-roots/browse")) return listing(new URL(path, "http://test").searchParams.get("path") ?? undefined);
    if (init?.method === "PATCH") roots = init.body.skillRoots;
    return { skillRoots: roots, skillRootStatus: roots.map(row => ({ id: row.id, ok: true })) };
  }, operator, [options]);
}
const writes = (h: Awaited<ReturnType<typeof setup>>) => h.calls.filter(call => call.options?.method === "PATCH");
async function choose(h: Awaited<ReturnType<typeof setup>>) {
  h.button("添加目录").click(); await flush();
  h.button("打开 personal-skills").click(); await flush();
}

test("operator browses and saves in one dialog; confirmed directory immediately refreshes Skills", async () => {
  let saved = 0;
  const h = await setup(undefined, { onSaved: () => saved++ }); await h.page.load();
  expect(h.page.node.querySelector("input")).toBeNull();
  await choose(h); const dialog = h.document.body.querySelector("dialog")!;
  expect(dialog.open).toBe(true); expect(dialog.textContent).toContain("常用位置");
  expect(h.byId("skill-root-label").value).toBe("personal-skills"); expect(writes(h)).toHaveLength(0);
  h.input("skill-root-label", "个人 Skills"); h.button("添加并保存").click(); await flush();
  expect(writes(h)).toHaveLength(1); const body = writes(h)[0]!.options.body;
  expect(body.skillRoots[0]).toEqual(team); expect(body.skillRoots[1]).toMatchObject({ label: "个人 Skills", path: "/shared/personal-skills" });
  expect(Object.keys(body)).toEqual(["skillRoots"]); expect(saved).toBe(1);
  expect(h.document.body.querySelector("dialog")).toBeNull(); expect(dialog.textContent).toBe("");
  expect(h.document.activeElement).toBe(h.button("添加目录"));
  expect(h.page.node.textContent).toContain("/shared/personal-skills"); await h.page.load(); expect(h.page.node.textContent).toContain("/shared/personal-skills");
  h.button("删除目录 团队").click(); await flush(); expect(writes(h)[1]!.options.body.skillRoots).toHaveLength(1); expect(saved).toBe(2);
});

test("participant sees operator shared roots and legacy own roots without any directory management controls", async () => {
  const h = await setup(async () => ({ skillRoots: [{ id: "legacy", label: "旧目录", path: "/own/projects/skills" }], sharedSkillRoots: [team] }), {}, false);
  await h.page.load(); expect(h.page.node.textContent).toContain(team.path); expect(h.page.node.textContent).toContain("/own/projects/skills");
  expect(h.page.node.textContent).toContain("operator"); expect(h.page.node.querySelector("input")).toBeNull();
  expect(h.document.body.querySelectorAll("button").map((node: any) => node.textContent)).toEqual(["刷新目录"]);
  expect(writes(h)).toHaveLength(0);
});

test("server validation stays in the dialog and permits a corrected retry with the same generated ID", async () => {
  let reject = true, roots: Root[] = [team];
  const h = await setup(async (path, init) => {
    if (path.includes("/browse")) return listing(new URL(path, "http://test").searchParams.get("path") ?? undefined);
    if (init?.method === "PATCH") { if (reject) throw responseError(400, { code: "skill_root_missing", index: 1 }); roots = init.body.skillRoots; }
    return { skillRoots: roots };
  });
  await h.page.load(); await choose(h); h.button("添加并保存").click(); await flush();
  expect(h.document.body.querySelector("dialog")?.textContent).toContain("目录不存在");
  expect(h.byId("skill-root-label").value).toBe("personal-skills"); expect(h.button("添加并保存").disabled).toBe(false);
  reject = false; h.button("添加并保存").click(); await flush();
  expect(writes(h)[0]!.options.body).toEqual(writes(h)[1]!.options.body); expect(h.document.body.querySelector("dialog")).toBeNull();
});

test("echoed settings without persisted readback remain locked and never announce success", async () => {
  let saved = 0;
  const h = await setup(async (path, init) => path.includes("/browse") ? listing(new URL(path, "http://test").searchParams.get("path") ?? undefined) : init?.method === "PATCH" ? { skillRoots: init.body.skillRoots } : { skillRoots: [team] }, { onSaved: () => saved++ });
  await h.page.load(); await choose(h); h.button("添加并保存").click(); await flush();
  expect(h.calls.filter(call => !call.path.includes("/browse")).map(call => call.options?.method ?? "GET")).toEqual(["GET", "PATCH", "GET"]);
  expect(saved).toBe(0); expect(h.notices).toHaveLength(0); expect(h.button("添加并保存").disabled).toBe(true);
  expect(h.byId("skill-root-label").value).toBe("personal-skills"); expect(h.document.body.querySelector("dialog")?.textContent).toContain("结果未确认");
  h.button("取消").click(); await flush(); h.button("刷新目录").click(); await flush(); expect(writes(h)).toHaveLength(1);
});

test("save waits for catalog refresh, fences duplicate writes and blocks leaving", async () => {
  const pending = deferred<unknown>(), callback = deferred<void>(); let roots: Root[] = [team];
  const h = await setup(async (path, init) => {
    if (path.includes("/browse")) return listing(new URL(path, "http://test").searchParams.get("path") ?? undefined);
    if (init?.method === "PATCH") { await pending.promise; roots = init.body.skillRoots; }
    return { skillRoots: roots };
  }, { onSaved: () => callback.promise });
  await h.page.load(); const stale = h.button("删除目录 团队"); await choose(h);
  h.button("添加并保存").click(); await flush(); expect(await h.page.beforeLeave()).toBe(false);
  h.button("添加并保存").click(); h.button("取消").click(); stale.click(); await h.page.load(); expect(writes(h)).toHaveLength(1);
  pending.resolve(null); await flush(); expect(h.document.body.querySelector("dialog")?.open).toBe(true); expect(h.page.isBusy()).toBe(true);
  callback.resolve(); await flush(); expect(h.document.body.querySelector("dialog")).toBeNull(); expect(h.page.isBusy()).toBe(false); stale.click(); expect(writes(h)).toHaveLength(1);
});

test("pasted location navigates the browser and uses the folder name by default", async () => {
  const h = await setup(); await h.page.load(); h.button("添加目录").click(); await flush();
  h.input("skill-root-location", "/shared/personal-skills"); h.button("前往").click(); await flush();
  expect(h.document.activeElement).toBe(h.byId("skill-root-location"));
  expect(h.byId("skill-root-label").value).toBe("personal-skills"); h.button("添加并保存").click(); await flush(); expect(writes(h)[0]!.options.body.skillRoots[1].label).toBe("personal-skills");
});

test("editing the location cannot accidentally add the previously selected directory", async () => {
  const h = await setup(); await h.page.load(); h.button("添加目录").click(); await flush();
  h.input("skill-root-location", "/shared/personal-skills");
  expect(h.button("添加并保存").disabled).toBe(true); h.button("添加并保存").click(); expect(writes(h)).toHaveLength(0);
  h.button("前往").click(); await flush(); expect(h.button("添加并保存").disabled).toBe(false);
});

test("cancel and dispose scrub directory metadata and reject late browse responses", async () => {
  const pending = deferred<unknown>();
  const h = await setup(async path => path.includes("/browse") ? pending.promise : { skillRoots: [] });
  await h.page.load(); h.button("添加目录").click(); await flush(); const dialog = h.document.body.querySelector("dialog")!;
  expect(await h.page.beforeLeave()).toBe(false); h.button("取消").click(); await flush();
  pending.resolve(listing("/private/late")); await flush(); expect(dialog.textContent).toBe(""); expect(writes(h)).toHaveLength(0);
  h.button("添加目录").click(); await flush(); const old = h.document.body.querySelector("dialog")!; const path = h.byId("skill-root-location");
  h.dispose(); expect(old.textContent).toBe(""); expect(path.value).toBe(""); expect(h.document.body.querySelector("dialog")).toBeNull();
});

test("external locks, malformed settings and stale page loads cannot enable directory changes", async () => {
  let canWrite = false; const h = await setup(undefined, { canWrite: () => canWrite }); await h.page.load();
  expect(h.button("添加目录").disabled).toBe(true); canWrite = true; h.page.updateControls(); expect(h.button("添加目录").disabled).toBe(false); expect(h.calls).toHaveLength(1);
  const late = deferred<unknown>(), old = await setup(async () => late.promise); const load = old.page.load(); old.dispose(); late.resolve({ skillRoots: [team] }); await load; expect(old.page.node.textContent).toBe("");
  const bad = await setup(async () => ({ skillRoots: "unknown" })); await bad.page.load(); expect(bad.button("添加目录").disabled).toBe(true); expect(writes(bad)).toHaveLength(0);
});
