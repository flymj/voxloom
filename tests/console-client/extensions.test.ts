import { expect, test } from "bun:test";
import { responseError } from "../../src/admin/console/client/core/errors.ts";
import { featureHarness, flush, deferred, type TestNode } from "./support/feature-harness.ts";
const oldDigest = "a".repeat(64), newDigest = "b".repeat(64);
const skill = { name: "search", digest: oldDigest, description: "Private search skill", path: "/private/service/snapshot", source: "/account/projects/search" };
const source = { id: "search", rootId: "projects", relativePath: "search", status: "valid", name: "search", description: "New search", digest: newDigest };
const agent = { agentId: "a/one", displayName: "Local", kind: "local", revision: 4, skills: [{ name: "search", digest: oldDigest }] };
const remote = { ...agent, agentId: "remote", kind: "qca", displayName: "Cloud", skills: [] };
function catalogRoute(path: string) {
  if (path.endsWith("/skill-sources")) return { roots: [{ id: "projects", label: "Projects", status: "ready" }] };
  if (path.includes("/browse?")) return { rootId: "projects", relativePath: "", status: "ready", complete: true, directories: [] };
  if (path.includes("/scan?")) return { rootId: "projects", relativePath: "", status: "ready", complete: true, entries: [source], plugins: [], discoveredCount: 1 };
}
async function setup(handler?: (path: string, options: any) => Promise<unknown>) {
  let saved = { ...agent }, installed = [skill];
  return featureHarness("./features/extensions/index.ts", "createExtensionsPage", async (path, options) => {
    if (path === "/settings") return { skillRoots: [], skillRootStatus: [] };
    const route = catalogRoute(path); if (route) return route;
    if (handler) return handler(path, options);
    if (path === "/agents") return [saved, remote];
    if (options?.method === "POST") { const skills = [...options.body.retained, ...options.body.sources.map(() => ({ name: source.name, digest: source.digest }))]; saved = { ...saved, revision: saved.revision + 1, skills }; if (options.body.sources.length) installed = [{ ...skill, digest: newDigest }]; return { agentId: saved.agentId, revision: saved.revision, skills, installed: [], reused: [] }; }
    if (options?.method === "DELETE") { installed = []; return { removed: true }; }
    return { skills: installed, selected: saved.skills };
  });
}
async function choose(h: Awaited<ReturnType<typeof setup>>, id = agent.agentId) {
  const c = h.page.node.querySelectorAll("button").find((n: TestNode) => n.dataset.agentId === id);
  expect(c).toBeDefined(); c.click(); await flush();
}
function sourceCheck(h: Awaited<ReturnType<typeof setup>>, value = true) { const c = h.page.node.querySelectorAll("input").find((n: TestNode) => n.getAttribute("aria-label") === "选择 search"); expect(c).toBeDefined(); c.checked = value; c.dispatch("change"); return c; }
async function replacement(h: Awaited<ReturnType<typeof setup>>) { h.button("取消选择 search").click(); sourceCheck(h); }
const writes = (h: Awaited<ReturnType<typeof setup>>) => h.calls.filter(c => c.options?.method && c.options.method !== "GET");
test("shared discovery settings and saved all-Agent summary load before choosing an Agent", async () => {
  const h = await setup(); await h.page.refresh();
  expect(h.calls.some(c => c.path === "/settings")).toBe(true);
  const summary = h.page.node.querySelector(".skill-agent-summary");
  expect(summary.textContent).toContain("Local"); expect(summary.textContent).toContain("search");
  expect(h.calls.some(c => c.path.includes("skill-sources"))).toBe(false); h.dispose();
});
test("checkbox changes auto-save once and update the confirmed Agent summary", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h);
  h.button("取消选择 search").click(); await Bun.sleep(300); await flush();
  expect(writes(h)).toEqual([{ path: "/agents/a%2Fone/skills/apply", options: { method: "POST", body: { expectedRevision: 4, sources: [], retained: [] } } }]);
  expect(h.page.isDirty()).toBe(false);
  const summary = h.page.node.querySelector(".skill-agent-summary");
  expect(summary.textContent).not.toContain("search"); expect(summary.textContent).toContain("未选择"); h.dispose();
});
test("source refresh resumes a pending automatic save after temporary verification", async () => {
  let saved = { ...agent, skills: [] as Array<{ name: string; digest: string }> };
  const h = await setup(async (path, options) => {
    if (options?.method === "POST") {
      saved = { ...saved, revision: 5, skills: [{ name: source.name, digest: source.digest }] };
      return { agentId: saved.agentId, revision: saved.revision, skills: saved.skills, installed: saved.skills, reused: [] };
    }
    return path === "/agents" ? [saved] : { skills: [], selected: saved.skills };
  }); await h.page.refresh(); await choose(h);
  sourceCheck(h); h.button("刷新来源").click(); await flush();
  await Bun.sleep(300); await flush();
  expect(writes(h)).toHaveLength(1); expect(h.page.isDirty()).toBe(false);
  expect(h.page.node.querySelector(".skill-save-status").textContent).toContain("已保存"); h.dispose();
});
test("refreshing after a failed automatic save still requires a deliberate retry", async () => {
  const h = await setup(async (path, options) => {
    if (options?.method === "POST") throw { status: 500, code: "install_failed" };
    return path === "/agents" ? [{ ...agent, skills: [] }] : { skills: [], selected: [] };
  }); await h.page.refresh(); await choose(h); sourceCheck(h);
  await Bun.sleep(300); await flush(); expect(writes(h)).toHaveLength(1);
  h.button("刷新来源").click(); await flush(); await Bun.sleep(300); await flush();
  expect(writes(h)).toHaveLength(1); expect(h.page.isDirty()).toBe(true);
  expect(h.button("应用 Skill 选择").disabled).toBe(false); h.dispose();
});
test("failed automatic save keeps the confirmed summary and does not retry itself", async () => {
  const h = await setup(async (path, options) => {
    if (options?.method === "POST") throw { status: 500, code: "install_failed" };
    return path === "/agents" ? [agent] : { skills: [skill], selected: agent.skills };
  }); await h.page.refresh(); await choose(h); h.button("取消选择 search").click();
  await Bun.sleep(300); await flush(); expect(h.page.isDirty()).toBe(true);
  expect(h.page.node.querySelector(".skill-agent-summary").textContent).toContain("search");
  await Bun.sleep(300); expect(writes(h)).toHaveLength(1); h.dispose();
});
test("quick checkbox reversal cancels pending persistence and disposal cancels delayed saves", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h);
  h.button("取消选择 search").click();
  const owned = h.page.node.querySelectorAll("input").find((n: TestNode) => n.getAttribute("aria-label") === "选择已安装 search");
  owned.checked = true; owned.dispatch("change"); await Bun.sleep(300); await flush();
  expect(writes(h)).toHaveLength(0); expect(h.page.isDirty()).toBe(false);
  h.button("取消选择 search").click(); h.dispose(); await Bun.sleep(300);
  expect(writes(h)).toHaveLength(0);
});
test("operator directory dialog blocks Agent switches and closing after saving restores them", async () => {
  let configured: any[] = [];
  const h = await featureHarness("./features/extensions/index.ts", "createExtensionsPage", async (path, options) => {
    if (path === "/settings") { if (options?.method === "PATCH") configured = options.body.skillRoots; return { skillRoots: configured }; }
    if (path.startsWith("/settings/skill-roots/browse")) return { path: "/srv/skills", parentPath: "/srv", roots: [], directories: [], status: "empty", complete: true };
    if (path === "/agents") return [{ ...agent, skills: [] }, remote];
    if (path.endsWith("/skills")) return { skills: [], selected: [] };
    if (path.endsWith("/skill-sources")) return { roots: configured.map(r => ({ id: "cfg-" + r.id, label: r.label, status: "ready", source: "configured" })) };
    const rootId = new URL(path, "https://local.invalid").searchParams.get("rootId");
    return { rootId, relativePath: "", status: "ready", complete: true, entries: [{ ...source, rootId }], plugins: [], discoveredCount: 1 };
  }, true); await h.page.refresh(); await choose(h);
  h.button("添加目录").click(); await flush(); h.input("skill-root-label", "Team");
  const remoteButton = () => h.page.node.querySelectorAll("button").find((n: TestNode) => n.dataset.agentId === "remote");
  expect(remoteButton().disabled).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
  h.button("添加并保存").click(); await flush();
  expect(h.document.body.querySelector("dialog")).toBeNull(); expect(remoteButton().disabled).toBe(false);
  expect(h.calls.filter(c => c.options?.method === "PATCH")).toHaveLength(1);
  expect(h.page.node.querySelectorAll("input").some((n: TestNode) => n.getAttribute("aria-label") === "选择 search")).toBe(true);
  expect(h.page.isDirty()).toBe(false); h.dispose();
});
test("lazy authorized directory picker replaces manual path form and retains exact selected digest", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); expect(h.page.node.querySelectorAll("button").some((n: TestNode) => n.dataset.agentId && n.getAttribute("aria-current") === "page")).toBe(false); await choose(h);
  expect(h.page.node.textContent).toContain("下次运行立即使用"); expect(h.page.node.textContent).toContain("保留快照"); expect(h.page.node.textContent).not.toContain("/private/service");
  expect(h.page.node.querySelectorAll("input").filter((n: TestNode) => n.type === "text").map((n: TestNode) => n.id)).toEqual([]); sourceCheck(h); expect(writes(h)).toHaveLength(0);
  expect(h.page.node.textContent).toContain("同名不同摘要"); expect(h.button("应用 Skill 选择").disabled).toBe(true);
});
test("Apply uses strict sources/retained CAS body and explicitly confirms installed replacement", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); await replacement(h); h.button("应用 Skill 选择").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.button("确认覆盖并应用").click(); await flush(); expect(writes(h)).toEqual([{ path: "/agents/a%2Fone/skills/apply", options: { method: "POST", body: { expectedRevision: 4, sources: [{ rootId: "projects", relativePath: "search", digest: newDigest }], retained: [], replaceNames: ["search"] } } }]);
  expect(h.page.isDirty()).toBe(false); expect(h.page.node.textContent).toContain("修订 5");
});
test("replacement cancellation writes nothing and preserves draft", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); await replacement(h); h.button("应用 Skill 选择").click(); await flush(); h.button("取消").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.page.isDirty()).toBe(true); expect(h.page.isBusy()).toBe(false);
  h.button("刷新来源").click(); await flush(); await Bun.sleep(300); await flush();
  expect(writes(h)).toHaveLength(0); expect(h.document.body.querySelector("dialog")).toBeNull(); h.dispose();
});
test("retained-only save never installs or grants rights and removal waits for saved deselection", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); expect(h.button("移除 search").disabled).toBe(true); h.button("移除 search").click(); expect(writes(h)).toHaveLength(0);
  h.button("取消选择 search").click(); h.button("移除 search").click(); expect(writes(h)).toHaveLength(0);
  h.button("应用 Skill 选择").click(); await flush(); expect(writes(h)[0]?.options.body).toEqual({ expectedRevision: 4, sources: [], retained: [] });
  h.button("移除 search").click(); await flush(); h.button("确认移除").click(); await flush(); expect(writes(h).at(-1)).toEqual({ path: "/agents/a%2Fone/skills/search", options: { method: "DELETE" } });
});
test("pending save owns busy through completion refresh and prevents duplicate mutation or switching", async () => {
  const post = deferred<unknown>(), refresh = deferred<unknown>(); let completing = false;
  const h = await setup(async (path, options) => { if (options?.method === "POST") { const result = await post.promise; completing = true; return result; } if (path === "/agents") return completing ? refresh.promise : [agent, remote]; return { skills: [skill], selected: completing ? [] : agent.skills }; });
  await h.page.refresh(); await choose(h); h.button("取消选择 search").click(); const apply = h.button("应用 Skill 选择"); apply.click(); await flush(); expect(h.page.isBusy()).toBe(true); expect(await h.page.beforeLeave()).toBe(false);
  sourceCheck(h); apply.click(); await choose(h, "remote"); expect(h.page.node.querySelectorAll("button").find((n: TestNode) => n.dataset.agentId === agent.agentId).getAttribute("aria-current")).toBe("page"); expect(writes(h)).toHaveLength(1);
  post.resolve({ agentId: agent.agentId, revision: 5, skills: [], installed: [], reused: [] }); await flush(); expect(h.page.isBusy()).toBe(true);
  refresh.resolve([{ ...agent, revision: 5, skills: [] }, remote]); await flush(); expect(h.page.isBusy()).toBe(false); expect(h.page.isDirty()).toBe(false); expect(writes(h)).toHaveLength(1);
});
test("partial installation details survive a failed status readback", async () => {
  let failed = false;
  const h = await setup(async (path, options) => {
    if (options?.method === "POST") {
      failed = true;
      throw responseError(500, { code: "install_failed", draftPreserved: true, selectionChanged: false,
        installedUnselected: [{ name: "search", digest: newDigest }] });
    }
    if (failed) throw new Error("synthetic readback unavailable");
    return path === "/agents" ? [agent] : { skills: [skill], selected: agent.skills };
  });
  await h.page.refresh(); await choose(h); await replacement(h);
  h.button("应用 Skill 选择").click(); await flush(); h.button("确认覆盖并应用").click(); await flush();
  expect(h.page.node.textContent).toContain("已安装但未选择");
  expect(h.page.node.textContent).toContain(newDigest.slice(0, 12));
  expect(h.page.isDirty()).toBe(true);
  expect(writes(h)).toHaveLength(1);
});

test("partial installation failure preserves draft and displays installed-but-unselected refs without retry", async () => {
  let installed = false; const h = await setup(async (path, options) => { if (options?.method === "POST") { installed = true; throw responseError(500, { code: "install_failed", draftPreserved: true, selectionChanged: false, installedUnselected: [{ name: "search", digest: newDigest }] }); } return path === "/agents" ? [agent] : { skills: [{ ...skill, digest: installed ? newDigest : oldDigest }], selected: agent.skills }; });
  await h.page.refresh(); await choose(h); await replacement(h); h.button("应用 Skill 选择").click(); await flush(); h.button("确认覆盖并应用").click(); await flush();
  expect(h.page.isDirty()).toBe(true); expect(h.page.node.textContent).toContain("已安装但未选择"); expect(h.page.node.textContent).toContain(newDigest.slice(0, 12)); expect(writes(h)).toHaveLength(1); expect(h.page.isBusy()).toBe(false);
});
test("generic transport errors still reread installed unselected state and never assume success", async () => {
  let installed = false; const h = await setup(async (path, options) => { if (options?.method === "POST") { installed = true; throw { status: 500, code: "request_failed" }; } return path === "/agents" ? [agent] : { skills: [{ ...skill, digest: installed ? newDigest : oldDigest }], selected: agent.skills }; });
  await h.page.refresh(); await choose(h); await replacement(h); h.button("应用 Skill 选择").click(); await flush(); h.button("确认覆盖并应用").click(); await flush(); expect(h.page.node.textContent).toContain("已安装但未选择"); expect(h.page.isDirty()).toBe(true); expect(writes(h)).toHaveLength(1);
});
test("CAS conflict requires read then explicit acceptance, with no silent refresh/replay", async () => {
  let revision = 4; const h = await setup(async (path, options) => { if (options?.method === "POST") { revision = 7; throw { status: 409, code: "revision_conflict", currentRevision: 7 }; } return path === "/agents" ? [{ ...agent, revision }] : { skills: [skill], selected: agent.skills }; });
  await h.page.refresh(); await choose(h); h.button("取消选择 search").click(); h.button("应用 Skill 选择").click(); await flush(); expect(h.page.isDirty()).toBe(true);
  await h.page.refresh(); h.button("应用 Skill 选择").click(); await flush(); expect(writes(h)).toHaveLength(1);
  h.button("读取最新版本").click(); await flush(); expect(h.page.node.textContent).toContain("修订 7"); expect(h.button("应用 Skill 选择").disabled).toBe(true);
  const stale = h.button("读取最新版本"); h.button("接受最新版本").click(); await flush(); const count = h.calls.length; stale.click(); await flush(); expect(h.calls).toHaveLength(count); expect(writes(h)).toHaveLength(1);
  h.button("应用 Skill 选择").click(); await flush(); expect(writes(h).at(-1)?.options.body.expectedRevision).toBe(7);
});
test("accepting latest rebases dirty comparison without changing the draft or dropping owned pins", async () => {
  let conflicted = false;
  const h = await setup(async (path, options) => {
    if (options?.method === "POST") { conflicted = true; throw { status: 409, code: "revision_conflict" }; }
    const current = { ...agent, revision: conflicted ? 7 : 4, skills: conflicted ? [] : agent.skills };
    return path === "/agents" ? [current] : { skills: [skill], selected: current.skills };
  }); await h.page.refresh(); await choose(h); h.button("取消选择 search").click(); h.button("应用 Skill 选择").click(); await flush();
  h.button("读取最新版本").click(); await flush(); h.button("接受最新版本").click(); await flush(); expect(h.page.isDirty()).toBe(false);
  const owned = h.page.node.querySelectorAll("input").find((n: TestNode) => n.getAttribute("aria-label") === "选择已安装 search"); owned.checked = true; owned.dispatch("change");
  expect(h.page.isDirty()).toBe(true); expect(h.button("应用 Skill 选择").disabled).toBe(false);
});
for (const code of ["source_changed", "skill_conflict", "overwrite_required", "inspection_limit"]) test(code + " preserves selection and needs a deliberate retry", async () => {
  const h = await setup(async (path, options) => { if (options?.method === "POST") throw { status: code === "inspection_limit" ? 413 : 409, code }; return path === "/agents" ? [agent] : { skills: [skill], selected: agent.skills }; });
  await h.page.refresh(); await choose(h); h.button("取消选择 search").click(); h.button("应用 Skill 选择").click(); await flush(); expect(h.page.isDirty()).toBe(true); expect(writes(h)).toHaveLength(1); expect(h.page.node.textContent).toContain("草稿已保留");
});
test("dirty navigation offers stay or discard only; never implicitly installs", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); await replacement(h);
  const leaving = h.page.beforeLeave(); await flush(); expect(h.document.body.querySelector("dialog").textContent).not.toContain("保存并离开"); h.button("继续编辑").click(); expect(await leaving).toBe(false);
  const leave = h.page.beforeLeave(); await flush(); h.button("放弃并离开").click(); expect(await leave).toBe(true); expect(writes(h)).toHaveLength(0);
});
test("dirty Agent switch discards only after confirmation and stale controls cannot act", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); await replacement(h); const c = sourceCheck(h), apply = h.button("应用 Skill 选择");
  const switchAgent = choose(h, "remote"); await flush(); h.button("放弃并离开").click(); await switchAgent; await flush(); expect(h.page.node.querySelectorAll("button").find((n: TestNode) => n.dataset.agentId === "remote").getAttribute("aria-current")).toBe("page"); expect(h.page.node.textContent).toContain("不支持本地");
  const count = h.calls.length; apply.click(); c.checked = true; c.dispatch("change"); await flush(); expect(h.calls).toHaveLength(count); expect(c.getAttribute("aria-label")).toBeNull();
});
test("removal confirmation freezes picker and cannot alter selection or rebase an existing draft", async () => {
  const deletion = deferred<unknown>(); let revision = 4;
  const h = await setup(async (path, options) => { if (options?.method === "DELETE") { const r = await deletion.promise; revision = 9; return r; } if (options?.method === "POST") throw { status: 409 }; return path === "/agents" ? [{ ...agent, revision, skills: [] }] : { skills: [skill], selected: [] }; });
  await h.page.refresh(); await choose(h); h.button("移除 search").click(); await flush(); const c = sourceCheck(h); expect(c.disabled).toBe(true); expect(h.page.isDirty()).toBe(false);
  h.button("确认移除").click(); await flush(); expect(h.page.isBusy()).toBe(true); deletion.resolve({ removed: true }); await flush(); expect(h.page.isBusy()).toBe(false);
  sourceCheck(h); h.button("应用 Skill 选择").click(); await flush(); h.button("确认覆盖并应用").click(); await flush(); expect(writes(h).at(-1)?.options.body.expectedRevision).toBe(4);
});
for (const reject of [false, true]) test("superseded Agent catalog " + reject + " cannot replace current same-Agent data", async () => {
  const late = deferred<unknown>(); let reads = 0; const h = await setup(async path => path === "/agents" ? [agent] : ++reads === 1 ? late.promise : { skills: [{ ...skill, description: "Newest catalog" }], selected: agent.skills });
  await h.page.refresh(); await choose(h); await h.page.refresh();
  if (reject) late.reject(new Error("old failure")); else late.resolve({ skills: [{ ...skill, description: "Old private catalog" }], selected: agent.skills }); await flush(); expect(h.page.node.textContent).toContain("Newest catalog"); expect(h.page.node.textContent).not.toContain("Old private catalog");
});
test("late catalog never populates another Agent or disposed page", async () => {
  const late = deferred<unknown>(), two = { ...agent, agentId: "two", displayName: "Two", skills: [] };
  const h = await setup(async path => path === "/agents" ? [agent, two] : path.includes("a%2Fone") ? late.promise : { skills: [{ ...skill, description: "Two catalog" }], selected: [] });
  await h.page.refresh(); await choose(h); await choose(h, "two"); late.resolve({ skills: [skill], selected: agent.skills }); await flush(); expect(h.page.node.textContent).toContain("Two catalog"); expect(h.page.node.textContent).not.toContain("Private search skill");
  const text = h.page.node.querySelectorAll("p").find((n: TestNode) => n.textContent === "Two catalog"); h.dispose(); expect(h.page.node.textContent).toBe(""); expect(text.textContent).toBe("");
});
test("QCA and malformed reads fail closed without source requests or false empty state", async () => {
  const h = await setup(async path => path === "/agents" ? [agent, remote] : { bogus: [] }); await h.page.refresh(); await choose(h, "remote"); expect(h.page.node.textContent).toContain("不支持本地"); expect(h.calls.some(c => c.path.includes("/remote/skill"))).toBe(false);
  await choose(h); expect(h.page.node.textContent).toContain("读取失败"); expect(h.calls.some(c => c.path.includes("skill-sources"))).toBe(false);
});
test("detached whole page cannot apply even before host disposal", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); h.button("取消选择 search").click(); const apply = h.button("应用 Skill 选择"); h.page.node.remove(); const count = h.calls.length; apply.click(); await flush(); expect(h.calls).toHaveLength(count); expect(await h.page.beforeLeave()).toBe(true);
});
for (const reject of [false, true]) test("late apply " + reject + " after disposal never reloads or notifies", async () => {
  const pending = deferred<unknown>(); const h = await setup(async (path, options) => path === "/agents" ? [agent] : options?.method === "POST" ? pending.promise : { skills: [skill], selected: agent.skills });
  await h.page.refresh(); await choose(h); h.button("取消选择 search").click(); h.button("应用 Skill 选择").click(); await flush(); const count = h.calls.length; h.dispose();
  if (reject) pending.reject(new Error("late")); else pending.resolve({ agentId: agent.agentId, revision: 5, skills: [], installed: [], reused: [] }); await flush(); expect(h.calls).toHaveLength(count); expect(h.notices).toHaveLength(0); expect(h.page.node.textContent).toBe("");
});
test("post-save catalog failure stays unknown and cannot replay the successful save", async () => {
  let saved = false; const h = await setup(async (path, options) => { if (options?.method === "POST") { saved = true; return { agentId: agent.agentId, revision: 5, skills: [], installed: [], reused: [] }; } if (saved) throw new Error("read failed"); return path === "/agents" ? [agent] : { skills: [skill], selected: agent.skills }; });
  await h.page.refresh(); await choose(h); h.button("取消选择 search").click(); h.button("应用 Skill 选择").click(); await flush(); expect(h.page.node.textContent).toContain("读取失败"); h.button("应用 Skill 选择").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(h.page.isBusy()).toBe(false);
});
