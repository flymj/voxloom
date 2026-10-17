import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
const modulePath = "./features/workspaces/index.ts";
const ROOT = "/data/accounts/u1/projects";
const row = { codingWorkspaceId: "w/a", displayName: "Project", rootPath: ROOT + "/repo", enabled: true, revision: 3 };
const inst = (id: string, ws: string[], state = "active") => ({ installationId: id, connectionId: "c", conversationId: id, state, repositoryBindings: ws.map(w => ({ codingWorkspaceId: w, accessMode: "read_only", isDefault: false })) });
async function setup(handler?: (path: string, options: any) => Promise<unknown>) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/workspaces/index.ts", import.meta.url)).exists()).toBe(true);
  return featureHarness(modulePath, "createWorkspacesPage", handler ?? (async path => path === "/workspace-root" ? { rootPath: ROOT } : path === "/installations" ? [inst("a", ["w/a"]), inst("b", ["w/a"]), inst("c", ["w/a"], "unbound_retained")] : path === "/conversations/discovered" ? [{ connectionId: "c", conversationId: "a", displayName: "销售群" }, { connectionId: "c", conversationId: "b", displayName: "运营群" }] : [row]));
}
const mutations = (h: any) => h.calls.filter((c: any) => c.options?.method);
const draw = (h: any, id: string, value: string) => { h.input(id, value); };
async function openDrawer(h: any) { h.button("登记仓库").click(); await flush(); }

test("page shell: 代码仓库 title, logical location, usage count with tooltip, no data root anywhere", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); await flush();
  const node = h.page.node;
  expect(node.querySelector("h1").textContent).toBe("代码仓库"); expect(node.textContent).not.toContain("编程工作区");
  expect(node.querySelectorAll("th").map((n: any) => n.textContent).filter(Boolean)).toEqual(["名称", "位置", "用于会话"]);
  expect(node.textContent).toContain("projects/repo"); expect(node.textContent).not.toContain("/data/accounts"); expect(node.textContent).not.toContain(ROOT);
  const count = node.querySelectorAll("td").find((n: any) => n.textContent === "2 个").querySelector("span");
  expect(count.title).toBe("销售群、运营群");
  h.button("前往会话绑定").click(); expect(h.navigations).toEqual(["#installations"]);
  expect(h.calls.every((call: any) => !call.options?.method)).toBe(true);
  expect(document_text(h)).not.toContain(ROOT); h.dispose();
});
const document_text = (h: any) => h.document.body.textContent;

test("a repository outside the account's projects directory shows no path at all", async () => {
  const h = await setup(async path => path === "/workspace-root" ? { rootPath: ROOT } : path === "/installations" ? [] : path === "/conversations/discovered" ? [] : [{ ...row, rootPath: "/other/account/private" }]);
  await h.page.refresh(); await flush();
  expect(h.page.node.textContent).not.toContain("/other/account"); expect(h.page.node.textContent).not.toContain("private"); expect(h.page.node.textContent).toContain("不在你的 projects 目录内"); h.dispose();
});
test("usage failure leaves the list working with a dash instead of a count", async () => {
  const h = await setup(async path => path === "/workspace-root" ? { rootPath: ROOT } : path === "/installations" ? Promise.reject(new Error("down")) : path === "/conversations/discovered" ? [] : [row]);
  await h.page.refresh(); await flush(); expect(h.page.node.textContent).toContain("Project"); expect(h.page.node.textContent).toContain("—"); h.dispose();
});
test("drawer: help text, Chinese validation beside fields, and only the real schema is posted with a composed absolute path", async () => {
  const h = await setup(async (path, options) => path === "/workspace-root" ? { rootPath: ROOT } : options?.method ? { ...row, ...options.body } : path === "/installations" || path === "/conversations/discovered" ? [] : [row]); await h.page.refresh(); await flush();
  await openDrawer(h);
  expect(document_text(h)).toContain("相对于你的 projects 目录");
  const submit = () => h.document.querySelectorAll("button").filter((b: any) => b.textContent === "登记仓库").at(-1).click();
  submit(); await flush(); expect(document_text(h)).toContain("请填写显示名称"); expect(document_text(h)).toContain("请填写项目目录");
  draw(h, "workspace-create-displayName", " New "); draw(h, "workspace-create-rootPath", "/etc/passwd"); submit(); await flush();
  expect(document_text(h)).toContain("不要填写绝对路径"); expect(mutations(h)).toHaveLength(0);
  draw(h, "workspace-create-rootPath", "../private"); submit(); await flush(); expect(document_text(h)).toContain("不能包含"); expect(mutations(h)).toHaveLength(0);
  draw(h, "workspace-create-displayName", "a".repeat(201)); draw(h, "workspace-create-rootPath", "new"); submit(); await flush(); expect(document_text(h)).toContain("最多 200"); expect(mutations(h)).toHaveLength(0);
  draw(h, "workspace-create-displayName", " New "); submit(); await flush();
  expect(mutations(h)[0]).toEqual({ path: "/coding-workspaces", options: { method: "POST", body: { displayName: "New", rootPath: ROOT + "/new" } } });
  expect(h.document.querySelectorAll(".vl-drawer")).toHaveLength(0); h.dispose();
});
test("drawer: a server rejection stays in Chinese beside the field, never the English exception or the data root", async () => {
  const h = await setup(async (path, options) => { if (options?.method) throw new Error(ROOT + " ENOENT"); return path === "/workspace-root" ? { rootPath: ROOT } : path === "/installations" || path === "/conversations/discovered" ? [] : [row]; });
  await h.page.refresh(); await flush(); await openDrawer(h);
  draw(h, "workspace-create-displayName", "X"); draw(h, "workspace-create-rootPath", "missing");
  h.document.querySelectorAll("button").filter((b: any) => b.textContent === "登记仓库").at(-1).click(); await flush();
  expect(document_text(h)).toContain("登记未完成"); expect(document_text(h)).not.toContain("ENOENT"); expect(document_text(h)).not.toContain(ROOT); h.dispose();
});
test("row menu 停用 asks for confirmation; a CAS conflict raises the conflict bar and 载入最新 reloads", async () => {
  let current = { ...row }, conflict = true;
  const h = await setup(async (path, options) => {
    if (path === "/workspace-root") return { rootPath: ROOT };
    if (path === "/installations" || path === "/conversations/discovered") return [];
    if (options?.method) { if (conflict) { conflict = false; current.revision = 4; throw { status: 409 }; } current = { ...current, revision: current.revision + 1, enabled: !current.enabled }; return current; }
    return [current];
  }); await h.page.refresh(); await flush();
  h.button("…").click(); h.button("停用").click(); await flush(); h.button("取消").click(); await flush(); expect(mutations(h)).toHaveLength(0);
  h.button("…").click(); h.button("停用").click(); await flush(); h.button("确认操作").click(); await flush();
  expect(mutations(h)[0].options.body).toEqual({ expectedRevision: 3 }); expect(h.page.node.textContent).toContain("内容已在别处更新");
  h.button("载入最新").click(); await flush();
  h.button("…").click(); h.button("停用").click(); await flush(); h.button("确认操作").click(); await flush();
  expect(mutations(h).at(-1)).toEqual({ path: "/coding-workspaces/w%2Fa/disable", options: { method: "POST", body: { expectedRevision: 4 } } });
  expect(h.page.node.textContent).toContain("已停用"); h.dispose();
});
test("read failure is unknown, Chinese and sanitized; dirty drawer protects leave and disposal clears drafts", async () => {
  const h = await setup(async () => { throw new Error("/other/account/secret"); }); await h.page.refresh();
  expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("0 个"); expect(h.page.node.textContent).not.toContain("secret");
  h.dispose();
  const clean = await setup(); await clean.page.refresh(); await flush(); await openDrawer(clean); clean.input("workspace-create-displayName", "private draft"); expect(clean.page.isDirty()).toBe(true);
  const leaving = clean.page.beforeLeave(); await flush(); clean.button("继续编辑").click(); expect(await leaving).toBe(false);
  const input = clean.byId("workspace-create-displayName"); clean.dispose(); expect(input.value).toBe("");
});
test("late response cannot revive a disposed page", async () => {
  const late = deferred<unknown>(); const h = await setup(() => late.promise); const refresh = h.page.refresh(); h.dispose(); late.resolve([row]); await refresh;
  expect(h.page.node.textContent).not.toContain("Project"); expect(h.notices).toHaveLength(0);
});
test("empty state explains registration and offers 登记仓库", async () => {
  const h = await setup(async path => path === "/workspace-root" ? { rootPath: ROOT } : []); await h.page.refresh(); await flush();
  expect(h.page.node.textContent).toContain("还没有登记代码仓库"); expect(h.page.node.querySelector(".vl-empty").querySelector(".primary").textContent).toBe("登记仓库"); h.dispose();
});
