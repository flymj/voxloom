import { expect, test } from "bun:test";
import { featureHarness, flush, deferred } from "./support/feature-harness.ts";
const oldDigest = "a".repeat(64), newDigest = "b".repeat(64);
const skill = { name: "search", digest: newDigest, description: "Private search skill", path: "/private/service/snapshot", source: "/account/projects/search" };
const agent = { agentId: "a/one", displayName: "Local", kind: "local", revision: 4, skills: [{ name: "search", digest: oldDigest }] };
const remote = { ...agent, agentId: "remote", kind: "qca", displayName: "Cloud", skills: [] };
async function setup(handler?: (path: string, options: any) => Promise<unknown>) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/extensions/index.ts", import.meta.url)).exists()).toBe(true);
  return featureHarness("./features/extensions/index.ts", "createExtensionsPage", handler ?? (async path => path === "/agents" ? [agent, remote] : { skills: [skill], selected: agent.skills }));
}
async function choose(h: Awaited<ReturnType<typeof setup>>, id = agent.agentId) { h.input("extensions-agent", id, "change"); await flush(); }
async function editableFixture() {
  let saved = { ...agent };
  return setup(async (path, options) => {
    if (path === "/agents") return [saved, remote];
    if (options?.method === "PATCH") { saved = { ...saved, revision: saved.revision + 1, skills: options.body.skills }; return saved; }
    if (options?.method === "POST") return { installed: skill };
    return { skills: [skill], selected: saved.skills };
  });
}
test("removal freezes both forms and preserves late drafts without rebasing the editor", async () => {
  const deletion = deferred<unknown>(); let revision = 4, removed = false;
  const h = await setup(async (path, options) => {
    if (path === "/agents") return [{ ...agent, revision, skills: [] }];
    if (options?.method === "DELETE") { const result = await deletion.promise; revision = 9; removed = true; return result; }
    if (options?.method === "PATCH") throw { status: 409 };
    return { skills: removed ? [] : [skill], selected: [] };
  }); await h.page.refresh(); await choose(h); h.button("编辑启用版本").click(); await flush();
  const source = h.byId("skills-install-source"), selection = h.byId("skills-select-search");
  h.button("移除 search").click(); await flush(); h.button("确认移除").click(); await flush();
  expect(h.byId("skills-install").querySelector("fieldset")?.disabled).toBe(true); expect(h.byId("skills-select").querySelector("fieldset")?.disabled).toBe(true);
  h.input("skills-install-source", "/account/projects/new-draft"); h.input("skills-select-search", newDigest, "change"); deletion.resolve({ removed: true }); await flush();
  expect(h.byId("skills-install-source") === source).toBe(true); expect(source.value).toBe("/account/projects/new-draft"); expect(h.byId("skills-select-search") === selection).toBe(true); expect(selection.value).toBe(newDigest);
  expect(h.page.isDirty()).toBe(true); h.button("保存启用版本").click(); await flush(); expect(h.calls.find(c => c.options?.method === "PATCH")?.options.body.expectedRevision).toBe(4);
});
test("removal rechecks programmatic changes after confirmation before deleting", async () => {
  const h = await setup(async path => path === "/agents" ? [{ ...agent, skills: [] }] : { skills: [skill], selected: [] }); await h.page.refresh(); await choose(h);
  h.button("移除 search").click(); await flush(); h.input("skills-install-source", "/account/projects/during-confirm"); h.button("确认移除").click(); await flush();
  expect(h.calls.filter(c => c.options?.method)).toHaveLength(0); expect(h.byId("skills-install-source").value).toBe("/account/projects/during-confirm"); expect(h.byId("skills-install").querySelector("fieldset")?.disabled).toBe(false);
});
for (const operation of ["selection", "installation"]) test(operation + " owns page busy through its delayed completion refresh", async () => {
  const refresh = deferred<unknown>(); let saved = { ...agent }, completing = false;
  const h = await setup(async (path, options) => {
    if (options?.method === "PATCH") { completing = true; saved = { ...saved, revision: 5, skills: options.body.skills }; return saved; }
    if (options?.method === "POST") { completing = true; return { installed: skill }; }
    if (path === "/agents") return completing ? refresh.promise : [saved, remote];
    return { skills: [skill], selected: saved.skills };
  }); await h.page.refresh(); await choose(h);
  if (operation === "selection") { h.button("编辑启用版本").click(); await flush(); h.button("保存启用版本").click(); }
  else { h.input("skills-install-source", "/account/projects/search"); h.button("安装 Skill").click(); }
  await flush(); expect(h.page.isBusy()).toBe(true); const count = h.calls.length;
  h.input("skills-install-source", "/account/projects/second"); h.byId("skills-install").dispatch("submit"); h.button("编辑启用版本").click(); await flush(); expect(h.calls).toHaveLength(count);
  h.input("extensions-agent", "remote", "change"); await flush(); expect(h.byId("extensions-agent").value).toBe(agent.agentId);
  refresh.resolve([saved, remote]); await flush(); expect(h.page.isBusy()).toBe(false); expect(h.calls.filter(c => c.options?.method)).toHaveLength(1);
});
for (const reject of [false, true]) test("superseded same-Agent editor read ignores late " + (reject ? "error" : "success"), async () => {
  const old = deferred<unknown>(); let raced = false, agentReads = 0;
  const h = await setup(async path => {
    if (path === "/agents") return raced && ++agentReads === 1 ? old.promise : [agent];
    return { skills: [{ ...skill, description: raced ? "Newest same-Agent catalog" : skill.description }], selected: agent.skills };
  }); await h.page.refresh(); await choose(h); h.button("编辑启用版本").click(); await flush(); raced = true;
  const edit = h.button("编辑启用版本"); edit.click(); edit.click(); await flush();
  expect(h.page.node.textContent).toContain("Newest same-Agent catalog");
  if (reject) old.reject(new Error("superseded failure")); else old.resolve([{ ...agent, displayName: "Old same-Agent catalog" }]);
  await flush(); expect(h.page.node.textContent).toContain("Newest same-Agent catalog"); expect(h.page.node.textContent).not.toContain("读取失败"); expect(h.page.node.textContent).not.toContain("Old same-Agent catalog");
});
for (const reject of [false, true]) test("superseded catalog " + (reject ? "failure" : "success") + " cannot clear the current Agent", async () => {
  const old = deferred<unknown>(); let reads = 0;
  const h = await setup(async path => {
    if (path === "/agents") return [agent];
    if (++reads === 1) return old.promise;
    return { skills: [{ ...skill, description: "Newest catalog" }], selected: agent.skills };
  }); await h.page.refresh(); h.input("extensions-agent", agent.agentId, "change"); await flush(); await h.page.refresh();
  expect(h.page.node.textContent).toContain("Newest catalog");
  if (reject) old.reject(new Error("old failure")); else old.resolve({ skills: [{ ...skill, description: "Old catalog" }], selected: agent.skills });
  await flush(); expect(h.page.node.textContent).toContain("Newest catalog"); expect(h.page.node.textContent).not.toContain("读取失败"); expect(h.page.node.textContent).not.toContain("Old catalog");
});
test("selection save preserves the unrelated installer owner and dirty metadata", async () => {
  const h = await editableFixture(); await h.page.refresh(); await choose(h);
  h.input("skills-install-source", "/account/projects/unsubmitted"); h.input("skills-install-name", "new-skill"); const source = h.byId("skills-install-source");
  h.button("编辑启用版本").click(); await flush(); h.input("skills-select-search", "", "change"); h.button("保存启用版本").click(); await flush();
  expect(h.byId("skills-install-source")).toBe(source); expect(source.value).toBe("/account/projects/unsubmitted"); expect(h.byId("skills-install-name").value).toBe("new-skill"); expect(h.page.isDirty()).toBe(true);
  expect(h.calls.filter(c => c.options?.method).map(c => c.options.method)).toEqual(["PATCH"]);
});
test("explicit installation can save dirty version selection without disposing the busy installer", async () => {
  const h = await editableFixture(); await h.page.refresh(); await choose(h); h.button("编辑启用版本").click(); await flush();
  h.input("skills-select-search", "", "change"); h.input("skills-install-source", "/account/projects/new"); h.input("skills-install-name", "new-skill");
  h.button("安装 Skill").click(); await flush(); h.button("保存并离开").click(); await flush();
  expect(h.calls.filter(c => c.options?.method).map(c => c.options.method)).toEqual(["PATCH", "POST"]);
  expect(h.calls.find(c => c.options?.method === "POST")?.options.body).toEqual({ source: "/account/projects/new", name: "new-skill", force: false });
  expect(h.page.isBusy()).toBe(false); expect(h.byId("skills-install-source").value).toBe("");
});
test("leaving dirty selection and installer asks separately and cannot implicitly install", async () => {
  const h = await editableFixture(); await h.page.refresh(); await choose(h); h.button("编辑启用版本").click(); await flush();
  h.input("skills-select-search", "", "change"); h.input("skills-install-source", "/account/projects/unsent");
  const leaving = h.page.beforeLeave(); await flush(); h.button("保存并离开").click(); await flush();
  const dialog = h.document.body.querySelector("dialog"); expect(dialog).not.toBeNull(); expect(dialog.textContent).not.toContain("保存并离开"); expect(h.byId("skills-install-source").value).toBe("/account/projects/unsent");
  h.button("继续编辑").click(); expect(await leaving).toBe(false); expect(h.calls.filter(c => c.options?.method).map(c => c.options.method)).toEqual(["PATCH"]);
});
test("installer navigation offers only stay or discard and never invokes installation", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); h.input("skills-install-source", "/account/projects/unsent");
  const leaving = h.page.beforeLeave(); await flush(); const dialog = h.document.body.querySelector("dialog"); expect(dialog.textContent).not.toContain("保存并离开");
  h.button("放弃并离开").click(); expect(await leaving).toBe(true); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
});
test("skills lazy explicit Agent catalog selection preserves old digest without upgrading", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); expect(h.byId("extensions-agent").value).toBe(""); await choose(h);
  h.button("编辑启用版本").click(); await flush(); const choice = h.byId("skills-select-search"); expect(choice.value).toBe(oldDigest); expect(choice.options.map(o => o.value)).toEqual(["", newDigest, oldDigest]);
  expect(h.page.node.textContent).not.toContain("/private/service"); expect(h.page.node.textContent).toContain("安装不自动启用");
});
test("skill selection patch uses fresh Agent revision and retains pin", async () => {
  let fresh = { ...agent };
  const h = await setup(async (path, options) => { if (path === "/agents") return [fresh, remote]; if (options?.method === "PATCH") { fresh = { ...fresh, skills: options.body.skills, revision: fresh.revision + 1 }; return fresh; } return { skills: [skill], selected: fresh.skills }; });
  await h.page.refresh(); await choose(h); fresh = { ...fresh, revision: 7 }; h.button("编辑启用版本").click(); await flush(); h.button("保存启用版本").click(); await flush();
  expect(h.calls.find(c => c.options?.method)).toEqual({ path: "/agents/a%2Fone", options: { method: "PATCH", body: { expectedRevision: 7, skills: [{ name: "search", digest: oldDigest }] } } });
  h.button("编辑启用版本").click(); await flush(); expect(h.byId("skills-select-search").value).toBe(oldDigest);
});
test("skill install force is explicitly confirmed and never selects or grants rights", async () => {
  const h = await setup(async (path, options) => path === "/agents" ? [agent, remote] : options?.method === "POST" ? { installed: skill } : { skills: [skill], selected: agent.skills }); await h.page.refresh(); await choose(h);
  h.input("skills-install-source", "/account/projects/search"); h.input("skills-install-name", "search"); const force = h.byId("skills-install-force"); force.checked = true; force.dispatch("change"); h.button("安装 Skill").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
  h.button("确认覆盖").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toEqual([{ path: "/agents/a%2Fone/skills", options: { method: "POST", body: { source: "/account/projects/search", name: "search", force: true } } }]);
});
test("skill removal never secretly unselects and only deletes after selection saved off", async () => {
  let selected = agent.skills;
  const h = await setup(async (path, options) => {
    if (path === "/agents") return [{ ...agent, skills: selected }];
    if (options?.method === "PATCH") { selected = options.body.skills; return { ...agent, skills: selected, revision: 5 }; }
    if (options?.method === "DELETE") return { removed: true };
    return { skills: [skill], selected };
  }); await h.page.refresh(); await choose(h); expect(h.button("移除 search").disabled).toBe(true); h.button("移除 search").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0);
  h.button("编辑启用版本").click(); await flush(); h.input("skills-select-search", "", "change"); h.button("保存启用版本").click(); await flush();
  h.button("移除 search").click(); await flush(); h.button("确认移除").click(); await flush(); expect(h.calls.filter(c => c.options?.method).at(-1)).toEqual({ path: "/agents/a%2Fone/skills/search", options: { method: "DELETE" } });
});
test("QCA has no local catalog or installation and endpoint truth rejects unsupported source URLs", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h, "remote"); expect(h.page.node.textContent).toContain("不支持本地"); expect(h.calls.some(c => c.path.includes("/remote/skills"))).toBe(false);
  await choose(h); h.input("skills-install-source", "https://user:SECRET@host/repo.git"); h.button("安装 Skill").click(); await flush(); expect(h.calls.filter(c => c.options?.method)).toHaveLength(0); expect(h.page.node.textContent).toContain("本地目录");
});
test("skill CAS preserves draft and explicit latest acceptance is required even after refresh", async () => {
  let revision = 4, writes = 0;
  const h = await setup(async (path, options) => { if (path === "/agents") return [{ ...agent, revision }]; if (options?.method === "PATCH") { writes++; if (writes === 1) { revision = 5; throw { status: 409 }; } return { ...agent, ...options.body, revision: 6 }; } return { skills: [skill], selected: agent.skills }; });
  await h.page.refresh(); await choose(h); h.button("编辑启用版本").click(); await flush(); h.input("skills-select-search", newDigest, "change"); h.button("保存启用版本").click(); await flush();
  await h.page.refresh(); expect(h.byId("skills-select-search").value).toBe(newDigest); h.button("保存启用版本").click(); await flush(); expect(writes).toBe(1);
  h.button("读取最新版本").click(); await flush(); h.button("接受最新版本").click(); await flush(); h.button("保存启用版本").click(); await flush(); expect(writes).toBe(2); expect(h.calls.filter(c => c.options?.method).at(-1)?.options.body.expectedRevision).toBe(5);
});
test("skill stale catalog and detached install do not write after Agent or account switch", async () => {
  const late = deferred<unknown>(); let delayed = false;
  const h = await setup(async path => path === "/agents" ? [agent, remote, { ...agent, agentId: "two", displayName: "Two", skills: [] }] : delayed ? late.promise : { skills: [skill], selected: agent.skills });
  await h.page.refresh(); await choose(h); const source = h.byId("skills-install-source"), old = h.button("安装 Skill"); h.input("skills-install-source", "/account/projects/private");
  const switching = choose(h, "two"); await flush(); h.button("放弃并离开").click(); await switching; await flush(); expect(source.value).toBe(""); const count = h.calls.length; old.click(); await flush(); expect(h.calls).toHaveLength(count);
  delayed = true; h.input("extensions-agent", agent.agentId, "change"); await flush(); h.dispose(); late.resolve({ skills: [skill], selected: agent.skills }); await flush(); expect(h.page.node.textContent).toBe("");
});
test("skill malformed or failed reads stay unknown without leaking host details", async () => {
  const h = await setup(async path => path === "/agents" ? [agent] : { bogus: [] }); await h.page.refresh(); await choose(h); expect(h.page.node.textContent).toContain("读取失败"); expect(h.page.node.textContent).not.toContain("0 个");
});
test("skill save-and-switch completes with fresh revision instead of treating own save as stale", async () => {
  let selected = agent.skills;
  const h = await setup(async (path, options) => {
    if (path === "/agents") return [{ ...agent, skills: selected }, remote];
    if (options?.method === "PATCH") { selected = options.body.skills; return { ...agent, revision: 5, skills: selected }; }
    return { skills: [skill], selected };
  }); await h.page.refresh(); await choose(h); h.button("编辑启用版本").click(); await flush(); h.input("skills-select-search", "", "change");
  h.input("extensions-agent", "remote", "change"); await flush(); h.button("保存并离开").click(); await flush();
  expect(h.byId("extensions-agent").value).toBe("remote"); expect(h.page.node.textContent).toContain("QCA Agent 不支持本地");
});
test("detached skill conflict controls and catalog text are purged on acceptance and disposal", async () => {
  const h = await setup(async (path, options) => { if (options?.method === "PATCH") throw { status: 409 }; return path === "/agents" ? [agent] : { skills: [skill], selected: agent.skills }; });
  await h.page.refresh(); await choose(h); h.button("编辑启用版本").click(); await flush(); h.button("保存启用版本").click(); await flush();
  const stale = h.button("读取最新版本"); stale.click(); await flush(); h.button("接受最新版本").click(); await flush(); const count = h.calls.length; stale.click(); await flush(); expect(h.calls).toHaveLength(count);
  const privateNode = h.page.node.querySelectorAll("p").find((n: any) => n.textContent === skill.description); h.dispose(); expect(privateNode.textContent).toBe("");
});
test("late skill catalog never populates a different Agent", async () => {
  const late = deferred<unknown>(), two = { ...agent, agentId: "two", displayName: "Two", skills: [] };
  const h = await setup(async path => path === "/agents" ? [agent, two] : path.includes("a%2Fone") ? late.promise : { skills: [{ ...skill, description: "Two catalog" }], selected: [] }); await h.page.refresh();
  h.input("extensions-agent", agent.agentId, "change"); await flush(); await choose(h, "two"); late.resolve({ skills: [{ ...skill, description: "late private ONE catalog" }], selected: agent.skills }); await flush(); expect(h.page.node.textContent).toContain("Two catalog"); expect(h.page.node.textContent).not.toContain("late private ONE catalog");
});
test("detached whole skills page cannot install even before host disposal", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); h.input("skills-install-source", "/account/projects/search"); const submit = h.button("安装 Skill"); h.page.node.remove(); const count = h.calls.length; submit.click(); await flush(); expect(h.calls).toHaveLength(count);
});
test("late skill install after disposal cannot reload catalog or notify a new account", async () => {
  const pending = deferred<unknown>(); const h = await setup(async (path, options) => path === "/agents" ? [agent] : options?.method === "POST" ? pending.promise : { skills: [skill], selected: agent.skills });
  await h.page.refresh(); await choose(h); h.input("skills-install-source", "/account/projects/search"); h.button("安装 Skill").click(); await flush(); const count = h.calls.length; h.dispose(); pending.resolve({ installed: skill }); await flush(); expect(h.calls).toHaveLength(count); expect(h.notices).toHaveLength(0);
});
