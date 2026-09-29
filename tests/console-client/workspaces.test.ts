import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
const modulePath = "./features/workspaces/index.ts";
const row = { codingWorkspaceId: "w/a", displayName: "Project", rootPath: "/account/projects/repo", enabled: true, revision: 3 };
async function setup(handler?: (path: string, options: any) => Promise<unknown>) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/workspaces/index.ts", import.meta.url)).exists()).toBe(true);
  return featureHarness(modulePath, "createWorkspacesPage", handler ?? (async path => path === "/workspace-root" ? { rootPath: "/account/projects" } : [row]));
}
test("workspace controls load allowed root without selecting or authorizing a directory", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh();
  expect(h.page.node.textContent).toContain("登记不授权"); expect(h.page.node.textContent).toContain("/account/projects");
  expect(h.byId("workspace-create-rootPath").value).toBe("");
  h.button("前往会话绑定").click(); expect(h.navigations).toEqual(["#installations"]);
  expect(h.calls.every(call => !call.options?.method)).toBe(true);
});
test("workspace create validates boundaries and posts only real schema fields", async () => {
  const h = await setup(async (path, options) => path === "/workspace-root" ? { rootPath: "/account/projects" } : options?.method ? { ...row, ...options.body } : [row]); await h.page.refresh();
  h.input("workspace-create-displayName", " New "); h.input("workspace-create-rootPath", "/other/private"); h.button("登记工作区").click(); await flush();
  expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
  h.input("workspace-create-rootPath", "/account/projects/../private"); h.button("登记工作区").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
  h.input("workspace-create-rootPath", "/account/projects/new"); h.button("登记工作区").click(); await flush();
  expect(h.calls.find(c => c.options?.method)).toEqual({ path: "/coding-workspaces", options: { method: "POST", body: { displayName: "New", rootPath: "/account/projects/new" } } });
});
test("workspace enable disable require confirmation and CAS acknowledgement survives refresh", async () => {
  let current = { ...row }, conflict = true;
  const h = await setup(async (path, options) => {
    if (path === "/workspace-root") return { rootPath: "/account/projects" };
    if (options?.method) { if (conflict) { conflict = false; current.revision = 4; throw { status: 409 }; } current = { ...current, revision: current.revision + 1, enabled: !current.enabled }; return current; }
    return [current];
  }); await h.page.refresh(); const old = h.button("停用 Project"); old.click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
  h.button("确认操作").click(); await flush(); expect(h.calls.at(-1)?.options.body).toEqual({ expectedRevision: 3 });
  await h.page.refresh(); h.button("停用 Project").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(1);
  h.button("读取最新版本").click(); await flush(); h.button("接受最新版本").click(); await flush();
  h.button("停用 Project").click(); await flush(); h.button("确认操作").click(); await flush();
  expect(h.calls.filter(c => c.options?.method).at(-1)).toEqual({ path: "/coding-workspaces/w%2Fa/disable", options: { method: "POST", body: { expectedRevision: 4 } } });
  h.button("启用 Project").click(); await flush(); h.button("确认操作").click(); await flush(); expect(h.calls.filter(c => c.options?.method).at(-1)?.path).toEndWith("/enable");
  const count = h.calls.length; old.click(); await flush(); expect(h.calls).toHaveLength(count);
});
test("workspace failure is unknown, sanitized, dirty leave and disposal clear drafts", async () => {
  const h = await setup(async () => { throw new Error("/other/account/secret"); }); await h.page.refresh();
  expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("0 个"); expect(h.page.node.textContent).not.toContain("secret");
  h.dispose();
  const clean = await setup(); await clean.page.refresh(); clean.input("workspace-create-displayName", "private draft"); expect(clean.page.isDirty()).toBe(true);
  const leaving = clean.page.beforeLeave(); await flush(); clean.button("继续编辑").click(); expect(await leaving).toBe(false);
  const input = clean.byId("workspace-create-displayName"), action = clean.button("登记工作区"); clean.dispose(); expect(input.value).toBe(""); const count = clean.calls.length; action.click(); await flush(); expect(clean.calls).toHaveLength(count);
});
test("workspace late account response cannot revive disposed page", async () => {
  const late = deferred<unknown>(); const h = await setup(() => late.promise); const refresh = h.page.refresh(); h.dispose(); late.resolve([row]); await refresh;
  expect(h.page.node.textContent).not.toContain("Project"); expect(h.notices).toHaveLength(0);
});
test("workspace hides unrelated account paths and purges detached metadata", async () => {
  const h = await setup(async path => path === "/workspace-root" ? { rootPath: "/account/projects" } : [{ ...row, rootPath: "/other/account/private" }]); await h.page.refresh(); expect(h.page.node.textContent).not.toContain("/other/account");
  const privateNode = h.page.node.querySelectorAll("h2").find((n: any) => n.textContent === "Project"); h.dispose(); expect(privateNode.textContent).toBe("");
});
test("detached whole workspace page cannot register before host disposal", async () => {
  const h = await setup(); await h.page.refresh(); h.input("workspace-create-displayName", "Project"); h.input("workspace-create-rootPath", "/account/projects/repo"); const submit = h.button("登记工作区"); h.page.node.remove(); const count = h.calls.length; submit.click(); await flush(); expect(h.calls).toHaveLength(count);
});
test("workspace create rejects oversized metadata and malformed success", async () => {
  const h = await setup(async (path, options) => path === "/workspace-root" ? { rootPath: "/account/projects" } : options?.method ? {} : []); await h.page.refresh();
  h.input("workspace-create-displayName", "a".repeat(201)); h.input("workspace-create-rootPath", "/account/projects/repo"); h.button("登记工作区").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
  h.input("workspace-create-displayName", "Project"); h.button("登记工作区").click(); await flush(); expect(h.page.node.textContent).toContain("操作未完成"); expect(h.page.isDirty()).toBe(true); expect(h.notices).toHaveLength(0);
});
