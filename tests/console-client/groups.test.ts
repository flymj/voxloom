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
type KnowledgeState = { revision?: any; knowledge: Array<{ knowledgeId: string; label: string; source: any; sourceAccountId?: string; kbIds: string[]; groupIds: string[] }> };
function validateKnowledgePut(body: any): void {
  const source = body?.source;
  const validSource = source?.kind === "platform" ? Object.keys(source).join() === "kind"
    : source?.kind === "account" && Object.keys(source).sort().join() === "accountId,kind"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(source.accountId);
  if (!body || Object.keys(body).sort().join() !== "expectedRevision,groupIds,kbIds,label,source"
    || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision <= 0 || !validSource
    || typeof body.label !== "string" || body.label.trim().length < 1 || body.label.trim().length > 200
    || !Array.isArray(body.kbIds) || body.kbIds.length < 1 || body.kbIds.length > 64
    || body.kbIds.some((id: unknown) => typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u.test(id))
    || !Array.isArray(body.groupIds) || body.groupIds.length > 64
    || body.groupIds.some((id: unknown) => typeof id !== "string" || id.length < 1 || id.length > 128)) {
    throw Object.assign(new Error("backend schema rejected knowledge PUT"), { status: 400 });
  }
}
async function knowledgeHarness(extra?: (p: string, o: any, state: KnowledgeState) => unknown, initialRevision: unknown = 9) {
  const state: KnowledgeState = {
    ...(initialRevision === null ? {} : { revision: initialRevision }),
    knowledge: ["k1", "k2", "k3"].map(knowledgeId => ({ knowledgeId, label: "供给 " + knowledgeId, source: { kind: "platform" }, kbIds: ["kb-" + knowledgeId], groupIds: [] })),
  };
  return featureHarness("./features/groups/index.ts", "createGroupsPage", async (p, o) => {
    const result = extra?.(p, o, state); if (result !== undefined) return result;
    if (p === "/users") return users;
    if (p === "/groups" && !o?.method) return groups();
    if (p === "/groups/g%2F1" && !o?.method) return { ...groups()[0], memberIds: ["u/1"] };
    if (p === "/provisions" && !o?.method) return structuredClone(state);
    if (o?.method === "PUT" && p.startsWith("/provisions/knowledge/")) {
      validateKnowledgePut(o.body);
      if (o.body.expectedRevision !== state.revision) throw Object.assign(new Error("revision conflict"), { status: 409 });
      const id = decodeURIComponent(p.split("/").at(-1)!), item = state.knowledge.find(entry => entry.knowledgeId === id)!;
      item.groupIds = [...o.body.groupIds]; state.revision!++;
      return {};
    }
    return {};
  }, true);
}
async function confirmIfShown(h: any) {
  const confirmation = h.document.body.querySelectorAll("button").find((node: any) => node.textContent === "确认" && !node.hidden);
  if (confirmation) { confirmation.click(); await flush(); }
}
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
  test("batch knowledge grants reread the root and rebuild every body with the current CAS revision", async () => {
    let rootReads = 0;
    const h = await knowledgeHarness((path, options, state) => {
      if (path === "/provisions" && !options?.method && ++rootReads === 3) {
        Object.assign(state.knowledge[1]!, { label: "最新供给 k2", kbIds: ["kb-latest"], groupIds: ["g/external"] });
      }
      return undefined;
    });
    await h.page.refresh(); await click(h, "知识库授权 研发");
    for (const id of ["k1", "k2"]) { const box = h.byId("group-knowledge-k:" + id); box.checked = true; box.dispatch("change"); }
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => ({ path: call.path, expectedRevision: call.options.body.expectedRevision }))).toEqual([
      { path: "/provisions/knowledge/k1", expectedRevision: 9 },
      { path: "/provisions/knowledge/k2", expectedRevision: 10 },
    ]);
    expect(writes(h)[1].options.body).toMatchObject({ label: "最新供给 k2", kbIds: ["kb-latest"], groupIds: ["g/external", "g/1"] });
    expect(h.calls.filter((call: any) => call.path === "/provisions" && !call.options?.method)).toHaveLength(3);
    h.dispose();
  });
  for (const outcome of ["conflict", "unknown"] as const) test(`batch knowledge grants stop after a ${outcome} result and lock draft replay until a reread`, async () => {
    let h: any, attempts = 0;
    h = await knowledgeHarness((path, options) => {
      if (options?.method === "PUT" && ++attempts === 2) {
        return Promise.reject(outcome === "conflict" ? new h.window.testApiError(409, "revision_conflict", "版本冲突") : new Error("network outcome unknown"));
      }
      return undefined;
    });
    await h.page.refresh(); await click(h, "知识库授权 研发");
    for (const id of ["k1", "k2", "k3"]) { const box = h.byId("group-knowledge-k:" + id); box.checked = true; box.dispatch("change"); }
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => call.path)).toEqual(["/provisions/knowledge/k1", "/provisions/knowledge/k2"]);
    expect(writes(h)[1].options.body.expectedRevision).toBe(10);
    expect(h.page.node.textContent).toContain("部分完成");
    expect(h.page.node.textContent).toContain("重新读取");
    expect(h.byId("group-knowledge-k:k1").checked).toBe(true);
    const beforeRetry = h.calls.length;
    await click(h, "保存"); await confirmIfShown(h);
    expect(h.calls).toHaveLength(beforeRetry);
    expect(writes(h).some((call: any) => call.path === "/provisions/knowledge/k3")).toBe(false);
    h.dispose();
  });
  test("a definite 400 after an earlier batch success records progress and locks every later replay", async () => {
    let h: any, attempts = 0;
    h = await knowledgeHarness((path, options) => {
      if (options?.method === "PUT" && ++attempts === 2) return Promise.reject(new h.window.testApiError(400, "invalid_request", "后端拒绝"));
      return undefined;
    });
    await h.page.refresh(); await click(h, "知识库授权 研发");
    for (const id of ["k1", "k2", "k3"]) { const box = h.byId("group-knowledge-k:" + id); box.checked = true; box.dispatch("change"); }
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => call.path)).toEqual(["/provisions/knowledge/k1", "/provisions/knowledge/k2"]);
    expect(h.byId("group-knowledge-k:k1").checked).toBe(true);
    const beforeRetry = h.calls.length;
    await click(h, "保存"); await confirmIfShown(h);
    expect(h.calls).toHaveLength(beforeRetry);
    expect(writes(h).some((call: any) => call.path === "/provisions/knowledge/k3")).toBe(false);
    expect(h.page.node.textContent).toContain("已确认完成 1 项");
    expect(h.page.node.textContent).toContain("重新读取");
    h.dispose();
  });

  test("an unknown committed batch item is skipped with earlier successes after same-draft recovery", async () => {
    let attempts = 0;
    const h = await knowledgeHarness((path, options, state) => {
      if (options?.method === "PUT" && ++attempts === 2) {
        state.knowledge[1]!.groupIds = ["g/1"]; state.revision++;
        return Promise.reject(new Error("network outcome unknown after commit"));
      }
      return undefined;
    });
    await h.page.refresh(); await click(h, "知识库授权 研发");
    for (const id of ["k1", "k2", "k3"]) { const box = h.byId("group-knowledge-k:" + id); box.checked = true; box.dispatch("change"); }
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => call.path)).toEqual(["/provisions/knowledge/k1", "/provisions/knowledge/k2"]);
    expect(h.page.node.textContent).toContain("已确认完成 1 项");
    await click(h, "读取最新状态");
    expect(h.page.node.textContent).toContain("修订 11");
    expect(h.byId("group-knowledge-k:k3").checked).toBe(true);
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => ({ path: call.path, expectedRevision: call.options.body.expectedRevision }))).toEqual([
      { path: "/provisions/knowledge/k1", expectedRevision: 9 },
      { path: "/provisions/knowledge/k2", expectedRevision: 10 },
      { path: "/provisions/knowledge/k3", expectedRevision: 11 },
    ]);
    h.dispose();
  });

  test("each batch reread skips provisions already matching the requested group state", async () => {
    let rootReads = 0;
    const h = await knowledgeHarness((path, options, state) => {
      if (path === "/provisions" && !options?.method && ++rootReads === 2) state.knowledge[0]!.groupIds = ["g/1"];
      return undefined;
    });
    await h.page.refresh(); await click(h, "知识库授权 研发");
    for (const id of ["k1", "k2", "k3"]) { const box = h.byId("group-knowledge-k:" + id); box.checked = true; box.dispatch("change"); }
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => ({ path: call.path, expectedRevision: call.options.body.expectedRevision }))).toEqual([
      { path: "/provisions/knowledge/k2", expectedRevision: 9 },
      { path: "/provisions/knowledge/k3", expectedRevision: 10 },
    ]);
    h.dispose();
  });

  test("same-draft recovery rebases changes onto the latest DTO without dropping a newly reversed item", async () => {
    let h: any;
    h = await knowledgeHarness((path, options) => {
      if (options?.method === "PUT" && path.endsWith("/k2")) {
        return Promise.reject(new h.window.testApiError(400, "invalid_request", "后端拒绝"));
      }
      return undefined;
    });
    await h.page.refresh(); await click(h, "知识库授权 研发");
    for (const id of ["k1", "k2"]) { const box = h.byId("group-knowledge-k:" + id); box.checked = true; box.dispatch("change"); }
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => call.path)).toEqual(["/provisions/knowledge/k1", "/provisions/knowledge/k2"]);
    await click(h, "读取最新状态");
    const first = h.byId("group-knowledge-k:k1"); first.checked = false; first.dispatch("change");
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => call.path)).toEqual([
      "/provisions/knowledge/k1", "/provisions/knowledge/k2", "/provisions/knowledge/k1", "/provisions/knowledge/k2",
    ]);
    expect(writes(h)[2].options.body).toMatchObject({ expectedRevision: 10, groupIds: [] });
    expect(writes(h)[3].options.body.expectedRevision).toBe(11);
    expect(h.page.node.textContent).toContain("已确认完成 1 项");
    expect(h.byId("group-knowledge-k:k1").checked).toBe(false);
    h.dispose();
  });

  test("an invalid later reread revision retains confirmed batch progress and locks later writes", async () => {
    let rootReads = 0;
    const h = await knowledgeHarness((path, options, state) => {
      if (path === "/provisions" && !options?.method && ++rootReads === 3) state.revision = 0;
      return undefined;
    });
    await h.page.refresh(); await click(h, "知识库授权 研发");
    for (const id of ["k1", "k2", "k3"]) { const box = h.byId("group-knowledge-k:" + id); box.checked = true; box.dispatch("change"); }
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => call.path)).toEqual(["/provisions/knowledge/k1"]);
    expect(h.page.node.textContent).toContain("已确认完成 1 项");
    expect(h.page.node.textContent).toContain("有效修订");
    const beforeRetry = h.calls.length;
    await click(h, "保存"); await confirmIfShown(h);
    expect(h.calls).toHaveLength(beforeRetry);
    expect(writes(h).some((call: any) => call.path.endsWith("/k3"))).toBe(false);
    h.dispose();
  });

  test("a failed reread on same-draft retry preserves progress confirmed before recovery", async () => {
    let h: any, attempts = 0, failRootRead = false;
    h = await knowledgeHarness((path, options) => {
      if (path === "/provisions" && !options?.method && failRootRead) return Promise.reject(new Error("retry reread unavailable"));
      if (options?.method === "PUT" && ++attempts === 2) return Promise.reject(new h.window.testApiError(400, "invalid_request", "后端拒绝"));
      return undefined;
    });
    await h.page.refresh(); await click(h, "知识库授权 研发");
    for (const id of ["k1", "k2"]) { const box = h.byId("group-knowledge-k:" + id); box.checked = true; box.dispatch("change"); }
    await click(h, "保存"); await click(h, "确认");
    await click(h, "读取最新状态");
    failRootRead = true;
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h).map((call: any) => call.path)).toEqual(["/provisions/knowledge/k1", "/provisions/knowledge/k2"]);
    expect(h.page.node.textContent).toContain("已确认完成 1 项");
    expect(h.page.node.textContent).not.toContain("尚无已确认的批量写入");
    expect(h.byId("group-knowledge-k:k2").checked).toBe(true);
    h.dispose();
  });

  test("group knowledge writes reject non-UUID legacy and malformed canonical sources", async () => {
    for (const malformed of ["legacy", "canonical"] as const) {
      const h = await knowledgeHarness((_path, _options, state) => {
        if (malformed === "legacy") {
          delete state.knowledge[0]!.source;
          state.knowledge[0]!.sourceAccountId = "a1";
        } else {
          state.knowledge[0]!.source = null;
          state.knowledge[0]!.sourceAccountId = "11111111-1111-4111-8111-111111111111";
        }
        return undefined;
      });
      await h.page.refresh(); await click(h, "知识库授权 研发");
      const box = h.byId("group-knowledge-k:k1"); box.checked = true; box.dispatch("change");
      await click(h, "保存"); await confirmIfShown(h);
      expect(writes(h), malformed).toHaveLength(0);
      expect(h.page.node.textContent).toContain("来源数据无效");
      h.dispose();
    }
  });

  test("group knowledge upgrades a valid UUID legacy DTO to the canonical PUT source", async () => {
    const accountId = "11111111-1111-4111-8111-111111111111";
    const h = await knowledgeHarness((_path, _options, state) => {
      delete state.knowledge[0]!.source;
      state.knowledge[0]!.sourceAccountId = accountId;
      return undefined;
    });
    await h.page.refresh(); await click(h, "知识库授权 研发");
    const box = h.byId("group-knowledge-k:k1"); box.checked = true; box.dispatch("change");
    await click(h, "保存"); await click(h, "确认");
    expect(writes(h)).toHaveLength(1);
    expect(writes(h)[0].options.body.source).toEqual({ kind: "account", accountId });
    h.dispose();
  });

  for (const revision of [null, 0, -1, "9"]) test(`batch knowledge grants reject loaded revision ${String(revision)} before editing`, async () => {
    const h = await knowledgeHarness(undefined, revision); await h.page.refresh(); await click(h, "知识库授权 研发");
    expect(h.page.node.querySelector("#group-knowledge")).toBeNull();
    expect(writes(h)).toHaveLength(0);
    expect(h.page.node.textContent).toContain("有效修订");
    h.dispose();
  });
  test("non-operators render nothing actionable and make no requests", async () => {
    const h = await harness(undefined, false); await h.page.refresh();
    expect(h.calls).toHaveLength(0); expect(h.page.node.textContent).toContain("仅平台操作者"); expect(h.page.node.querySelectorAll("button")).toHaveLength(0); h.dispose();
  });
});
