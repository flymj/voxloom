import { describe, test, expect } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";
const users = [{ userId: "u/1", username: "alice", displayName: "甲", enabled: true }, { userId: "u2", username: "bob", displayName: "", enabled: false }];
const groups = () => [{ groupId: "g/1", name: "研发", description: "研发组", memberCount: 1, createdAt: 1 }];
async function harness(extra?: (p: string, o: any) => unknown, operator = true) {
  return featureHarness("./features/groups/index.ts", "createGroupsPage", async (p, o) => {
    const result = extra?.(p, o); if (result !== undefined) return result;
    if (p === "/users") return users; if (p === "/groups" && !o?.method) return groups();
    if (p === "/groups/g%2F1" && !o?.method) return { ...groups()[0], memberIds: ["u/1"] };
    return {};
  }, operator);
}
async function click(h: any, text: string) { h.button(text).click(); await flush(); }
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method);
describe("用户组管理页", () => {
  test("lists groups with member counts and the binding helper copy", async () => {
    const h = await harness(); await h.page.refresh();
    expect(h.page.node.textContent).toContain("群绑定决定消息交给谁；用户组授权决定这个人能不能用。两者独立");
    const row = h.page.node.querySelector("table").querySelectorAll("tr")[1];
    expect(row.textContent).toContain("研发"); expect(row.textContent).toContain("研发组"); expect(row.textContent).toContain("1 人"); h.dispose();
  });
  test("create sends name and description; edit patches by encoded id", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "新建用户组");
    h.input("group-name", " 运营 "); h.input("group-description", "运营组"); await click(h, "保存");
    expect(writes(h)).toEqual([{ path: "/groups", options: { method: "POST", body: { name: "运营", description: "运营组" } } }]);
    await click(h, "编辑用户组 研发"); h.input("group-name", "研发二组"); await click(h, "保存");
    expect(writes(h).at(-1)).toEqual({ path: "/groups/g%2F1", options: { method: "PATCH", body: { name: "研发二组", description: "研发组" } } }); h.dispose();
  });
  test("members editor lists all users, flags disabled ones and saves the checked ids", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "管理成员 研发");
    expect(h.page.node.textContent).toContain("甲"); expect(h.page.node.textContent).toContain("bob"); expect(h.page.node.textContent).toContain("已停用");
    expect(h.byId("group-members-u:u/1").checked).toBe(true); expect(h.byId("group-members-u:u2").checked).toBe(false);
    const bob = h.byId("group-members-u:u2"); bob.checked = true; bob.dispatch("change");
    const alice = h.byId("group-members-u:u/1"); alice.checked = false; alice.dispatch("change");
    await click(h, "保存");
    expect(writes(h)).toEqual([{ path: "/groups/g%2F1/members", options: { method: "PUT", body: { userIds: ["u2"] } } }]); h.dispose();
  });
  test("delete needs confirmation and encodes the id", async () => {
    const h = await harness(); await h.page.refresh(); await click(h, "删除用户组 研发"); expect(h.document.body.textContent).toContain("成员帐号本身不受影响");
    await click(h, "取消"); expect(writes(h)).toHaveLength(0);
    await click(h, "删除用户组 研发"); await click(h, "确认"); expect(writes(h)).toEqual([{ path: "/groups/g%2F1", options: { method: "DELETE" } }]); h.dispose();
  });
  test("non-operators render nothing actionable and make no requests", async () => {
    const h = await harness(undefined, false); await h.page.refresh();
    expect(h.calls).toHaveLength(0); expect(h.page.node.textContent).toContain("仅平台操作者"); expect(h.page.node.querySelectorAll("button")).toHaveLength(0); h.dispose();
  });
});
