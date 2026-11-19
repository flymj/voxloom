import { expect, test } from "bun:test";
import { featureHarness, flush } from "./support/feature-harness.ts";

const A = "a".repeat(64), B = "b".repeat(64), C = "c".repeat(64), D = "d".repeat(64);
const access = (effective: string, extra: Record<string, unknown> = {}) => ({ declared: null, detected: { level: effective, evidence: effective === "read" ? [] : ["allowed-tools 含 Bash"] }, override: null, effective, ...extra });
const overview = (extra: Record<string, unknown> = {}) => ({
  owner: "account:u1",
  library: [
    { name: "code-review", digest: A, description: "审查代码", source: { kind: "git", display: "github.com/o/r @a1b2c3d" }, installedAt: "2026-10-15T08:00:00.000Z", updateAvailable: false, access: access("write"), level: "write" },
    { name: "dws-helper", digest: B, description: "钉钉助手", source: { kind: "upload", display: "dws.zip" }, installedAt: "2026-10-15T08:00:00.000Z", updateAvailable: null, access: access("high"), level: "high" },
    { name: "oncall-runbook", digest: C, description: "值班手册", source: { kind: "upload", display: "文件夹 oncall" }, installedAt: "2026-10-15T08:00:00.000Z", updateAvailable: null, access: access("read"), level: "read" },
  ],
  agents: [{ agentId: "ag1", displayName: "小王的助手", installed: [
    { name: "code-review", digest: D, description: "专属审查", enabled: true, access: access("write"), level: "write" },
    { name: "notes", digest: C, description: "笔记", enabled: false, access: access("read"), level: "read" },
  ] }],
  shared: [{ grantId: "g1", installationId: "i1", label: "研发群", items: [{ kind: "skill", name: "dws-helper" }] }],
  effective: [{ agentId: "ag1", visible: [{ name: "code-review", origin: "agent", level: "write" }, { name: "dws-helper", origin: "account_library", level: "high" }, { name: "oncall-runbook", origin: "account_library", level: "read" }], shadowed: [{ name: "code-review", origin: "account_library", by: "agent" }] }],
  ...extra,
});
type Handler = (path: string, options: any) => unknown;
async function open(handlers: { overview?: () => unknown; other?: Handler } = {}) {
  const h = await featureHarness("./features/skills/index.ts", "createSkillsPage", async (path, options) => {
    if (path.startsWith("/skill-library/overview")) return (handlers.overview ?? overview)();
    const result = handlers.other?.(path, options);
    if (result instanceof Error) throw result;
    if (result !== undefined) return result;
    throw new Error("unexpected " + path);
  });
  await flush(); return h;
}
const apiError = (code: string, status = 400, message = "English server message") => Object.assign(new Error(message), { status, code });
const rows = (h: Awaited<ReturnType<typeof open>>) => h.page.node.querySelectorAll("tr").filter((tr: any) => tr.dataset.rowId);
const row = (h: Awaited<ReturnType<typeof open>>, id: string) => { const r = rows(h).find((tr: any) => tr.dataset.rowId === id); if (!r) throw new Error("no row " + id); return r; };
const body = (h: Awaited<ReturnType<typeof open>>) => h.document.body.textContent;
const choose = (h: Awaited<ReturnType<typeof open>>, key: string, value: string) => { const s = h.page.node.querySelector(`select[data-filter="${key}"]`)!; s.value = value; s.dispatch("change"); };
const ENGLISH = /[A-Za-z]{4,}.*(server|request|failed|error)/iu;

test("overview renders library, Agent and group rows with level badges and 可用于 texts", async () => {
  const h = await open();
  const text = h.page.node.textContent;
  expect(text).toContain("账号库 3 · Agent 专属 2（已启用 1） · 共享给群 1");
  expect(rows(h).map((tr: any) => tr.dataset.rowId)).toEqual(["lib:code-review", "lib:dws-helper", "lib:oncall-runbook", "agent:ag1:code-review", "agent:ag1:notes"]);
  expect(row(h, "lib:code-review").textContent).toContain("被遮蔽 ⚠");
  expect(row(h, "lib:dws-helper").textContent).toContain("全部 Agent · 共享给 1 个群");
  expect(row(h, "lib:oncall-runbook").textContent).toContain("全部 Agent");
  expect(row(h, "agent:ag1:code-review").textContent).toContain("小王的助手");
  expect(row(h, "agent:ag1:notes").textContent).toContain("未启用 ⚠");
  expect(row(h, "lib:dws-helper").textContent).toContain("dws.zip");
  const levels = rows(h).map((tr: any) => tr.querySelector(".vl-level").textContent);
  expect(levels).toEqual(["写", "高", "读", "写", "读"]);
  expect(text).toContain("5 个 · 2 需处理");
  expect(text).not.toMatch(/\/(home|workspace|tmp|var)\//u); h.dispose();
});

test("empty library shows the empty state with an add button", async () => {
  const h = await open({ overview: () => overview({ library: [], agents: [], shared: [], effective: [] }) });
  expect(h.page.node.textContent).toContain("还没有 Skill"); expect(h.page.node.textContent).toContain("账号库 0");
  h.dispose();
});

test("search, 层级 and 权限 filters narrow the rows", async () => {
  const h = await open();
  const search = h.page.node.querySelector("input")!; search.value = "dws"; search.dispatch("input");
  expect(rows(h).map((tr: any) => tr.dataset.rowId)).toEqual(["lib:dws-helper"]);
  search.value = ""; search.dispatch("input");
  choose(h, "level", "agent:ag1"); expect(rows(h).map((tr: any) => tr.dataset.rowId)).toEqual(["agent:ag1:code-review", "agent:ag1:notes"]);
  choose(h, "level", "shared"); expect(rows(h).map((tr: any) => tr.dataset.rowId)).toEqual(["lib:dws-helper"]);
  choose(h, "level", "library"); choose(h, "access", "read"); expect(rows(h).map((tr: any) => tr.dataset.rowId)).toEqual(["lib:oncall-runbook"]);
  choose(h, "access", "high"); choose(h, "level", ""); expect(rows(h).map((tr: any) => tr.dataset.rowId)).toEqual(["lib:dws-helper"]);
  h.dispose();
});

test("detail shows 声明 / 检查结果 / 你的覆盖 and who sees the Skill", async () => {
  const h = await open();
  row(h, "lib:code-review").click(); await flush();
  const detail = h.page.node.textContent;
  for (const part of ["code-review", "账号库", "版本 aaaaaaa", "声明：", "未声明（按「写」处理）", "检查结果：", "allowed-tools 含 Bash", "你的覆盖", "被同名 Agent 专属版本遮蔽：小王的助手", "未共享给任何群"]) expect(detail).toContain(part);
  row(h, "lib:dws-helper").click(); await flush();
  expect(h.page.node.textContent).toContain("研发群");
  row(h, "agent:ag1:notes").click(); await flush();
  expect(h.page.node.textContent).toContain("未启用：启用后 小王的助手 的运行才可见");
  h.dispose();
});

test("lowering the level needs the confirm checkbox and sends the acknowledgement; raising does not", async () => {
  const puts: any[] = [];
  const h = await open({ other: (path, options) => { if (options?.method === "PUT") { puts.push({ path, body: options.body }); return { entry: {} }; } return undefined; } });
  row(h, "lib:code-review").click(); await flush();
  const picker = h.byId("skill-override"); picker.value = "read"; picker.dispatch("change");
  const save = h.page.node.querySelectorAll("button").find((b: any) => b.textContent === "保存")!;
  expect(save.disabled).toBe(true); expect(h.page.node.textContent).toContain("我确认此 Skill 不会写文件、执行命令或对外发送");
  save.click(); await flush(); expect(puts).toEqual([]);
  const box = h.page.node.querySelector(".vl-confirm")!.querySelector("input")!; box.checked = true; box.dispatch("change");
  expect(save.disabled).toBe(false); save.click(); await flush();
  expect(puts).toEqual([{ path: "/skill-library/code-review/access", body: { override: "read", acknowledged: ["skill_level:code-review"] } }]);
  puts.length = 0;
  row(h, "lib:code-review").click(); await flush();
  const again = h.byId("skill-override"); again.value = "high"; again.dispatch("change");
  const save2 = h.page.node.querySelectorAll("button").find((b: any) => b.textContent === "保存")!;
  expect(save2.disabled).toBe(false); save2.click(); await flush();
  expect(puts).toEqual([{ path: "/skill-library/code-review/access", body: { override: "high" } }]);
  h.dispose();
});

test("an Agent-level Skill override goes to the Agent route", async () => {
  const puts: any[] = [];
  const h = await open({ other: (path, options) => { if (options?.method === "PUT") { puts.push({ path, body: options.body }); return {}; } return undefined; } });
  row(h, "agent:ag1:code-review").click(); await flush();
  const picker = h.byId("skill-override"); picker.value = "high"; picker.dispatch("change");
  h.page.node.querySelectorAll("button").find((b: any) => b.textContent === "保存")!.click(); await flush();
  expect(puts).toEqual([{ path: "/agents/ag1/skills/code-review/access", body: { override: "high" } }]);
  h.dispose();
});

const previewBody = (extra: Record<string, unknown> = {}) => ({
  token: "t".repeat(43), expiresAt: "2026-10-17T12:05:00.000Z",
  source: { kind: "git", repo: "https://github.com/o/r.git", ref: "main", commit: "1234567890abcdef" },
  skills: [
    { path: "skills/alpha", name: "alpha", digest: A, description: "第一个", sizeBytes: 2048, files: 3, valid: true, conflict: null, level: "read" },
    { path: "skills/beta", name: "beta", digest: B, description: "第二个", sizeBytes: 4096, files: 5, valid: true, conflict: { where: "library", digest: C }, level: "write" },
    { path: "skills/gamma", name: "gamma", digest: C, description: "", sizeBytes: 10, files: 1, valid: false, problem: "SKILL.md 无效：缺少 description。", conflict: null, level: "write" },
  ],
  ...extra,
});
async function previewLink(h: Awaited<ReturnType<typeof open>>, url = "https://github.com/o/r") {
  h.button("添加 Skill").click(); await flush();
  h.input("skill-add-source", url); h.button("解析并预览").click(); await flush();
}

test("add flow: link → preview checklist → install a subset with overwrite → table highlights and selects", async () => {
  const calls: any[] = [];
  let installed = false;
  const h = await open({
    overview: () => installed ? overview({ library: [...overview().library, { name: "beta", digest: B, description: "第二个", source: { kind: "git", display: "github.com/o/r @1234567" }, installedAt: "2026-10-17T08:00:00.000Z", updateAvailable: false, access: access("write"), level: "write" }] }) : overview(),
    other: (path, options) => {
      if (path === "/skill-library/import/preview") { calls.push({ path, body: options.body }); return previewBody(); }
      if (path === "/skill-library/import") { calls.push({ path, body: options.body }); installed = true; return { entries: [{ name: "beta", digest: B, level: "write" }], failures: [] }; }
      return undefined;
    },
  });
  await previewLink(h);
  expect(calls[0]).toEqual({ path: "/skill-library/import/preview", body: { source: "https://github.com/o/r" } });
  const text = body(h);
  for (const part of ["来源：Git 仓库 github.com/o/r · main · 1234567", "alpha", "beta", "与账号库同名 · 已有 ccccccc", "无法安装：SKILL.md 无效：缺少 description。", "2.0 KB", "3 个文件"]) expect(text).toContain(part);
  const find = (label: string) => h.document.body.querySelectorAll("input").find((n: any) => n.getAttribute("aria-label") === label)!;
  expect(find("选择 alpha").checked).toBe(true); expect(find("选择 beta").disabled).toBe(true); expect(find("选择 gamma").disabled).toBe(true);
  expect(h.button("安装所选（1）")).toBeTruthy();
  find("选择 alpha").checked = false; find("选择 alpha").dispatch("change");
  expect(h.button("安装所选").disabled).toBe(true);
  const over = find("覆盖 beta"); over.checked = true; over.dispatch("change");
  expect(find("选择 beta").checked).toBe(true); expect(h.button("安装所选（1）")).toBeTruthy();
  h.button("安装所选（1）").click(); await flush();
  expect(calls[1]).toEqual({ path: "/skill-library/import", body: { token: "t".repeat(43), select: [{ path: "skills/beta", overwrite: true }] } });
  expect(body(h)).toContain("已安装 1 个");
  expect(row(h, "lib:beta").dataset.new).toBe("1");
  expect(row(h, "lib:beta").getAttribute("aria-selected")).toBe("true");
  expect(h.page.node.textContent).toContain("beta");
  h.button("完成").click(); await flush(); h.dispose();
});

test("partial install failure lists the Chinese reason per row", async () => {
  const h = await open({ other: (path) => path === "/skill-library/import/preview" ? previewBody() : path === "/skill-library/import"
    ? { entries: [{ name: "alpha", digest: A, level: "read" }], failures: [{ name: "delta", code: "skill_invalid", message: "bad skill" }, { name: "eps", code: "unknown_code", message: "boom" }] } : undefined });
  await previewLink(h);
  h.button("安装所选（1）").click(); await flush();
  const text = body(h);
  expect(text).toContain("已安装 1 个，2 个未安装"); expect(text).toContain("delta"); expect(text).toContain("Skill 内容无效");
  expect(text).toContain("eps"); expect(text).not.toContain("boom"); expect(text).not.toContain("bad skill"); h.dispose();
});

test("preview_expired and preview_changed offer 重新预览, which previews again", async () => {
  for (const code of ["preview_expired", "preview_changed"]) {
    let previews = 0, fail = true;
    const h = await open({ other: (path) => {
      if (path === "/skill-library/import/preview") { previews++; return previewBody({ token: String(previews).repeat(43) }); }
      if (path === "/skill-library/import") { if (fail) { fail = false; return apiError(code, code === "preview_expired" ? 410 : 409); } return { entries: [{ name: "alpha", digest: A }], failures: [] }; }
      return undefined;
    } });
    await previewLink(h);
    h.button("安装所选（1）").click(); await flush();
    expect(body(h)).toContain(code === "preview_expired" ? "预览已过期" : "来源内容在预览之后发生了变化");
    h.button("重新预览").click(); await flush();
    expect(previews).toBe(2);
    h.button("安装所选（1）").click(); await flush();
    expect(body(h)).toContain("已安装 1 个"); h.dispose();
  }
});

test("each failure code shows its Chinese text and no English leaks", async () => {
  const expected: Record<string, string> = {
    skill_link_invalid: "无法识别这个链接", skill_ref_not_found: "分支或标签不存在", skill_link_not_skill_md: "没有指向 SKILL.md",
    skill_source_unreachable: "下载 ZIP 后改用「上传」", skill_source_denied: "该来源不允许使用", skill_invalid: "Skill 内容无效",
    skill_exists: "库里已有同名 Skill", payload_too_large: "512 MiB", skill_source_unavailable: "无法读取来源", skill_archive_invalid: "压缩包无效",
  };
  for (const [code, chinese] of Object.entries(expected)) {
    const h = await open({ other: (path) => path === "/skill-library/import/preview" ? apiError(code, code === "payload_too_large" ? 413 : 400, "English server message " + code) : undefined });
    await previewLink(h);
    const text = body(h);
    expect(text, code).toContain(chinese); expect(text, code).not.toContain("English server message"); expect(text, code).not.toMatch(ENGLISH);
    expect(h.document.body.querySelector(".vl-drawer"), code).toBeTruthy();
    h.dispose();
  }
  const h = await open({ other: (path) => path === "/skill-library/import/preview" ? new Error("socket hang up") : undefined });
  await previewLink(h); expect(body(h)).toContain("操作失败，请重试"); expect(body(h)).not.toContain("socket"); h.dispose();
});

test("link problems attach to the field; unreachable offers the upload tab", async () => {
  const h = await open({ other: (path) => path === "/skill-library/import/preview" ? apiError("skill_source_unreachable", 502) : undefined });
  await previewLink(h);
  expect(h.document.body.querySelector(".vs-banner")!.textContent).toContain("无法访问这个来源");
  h.button("改用上传").click(); expect(h.byId("skill-add-file")).toBeTruthy();
  h.dispose();
  const f = await open({ other: (path) => path === "/skill-library/import/preview" ? apiError("skill_link_invalid") : undefined });
  await previewLink(f, "not a link");
  expect(f.document.body.querySelector(".vl-field-error")!.textContent).toContain("无法识别这个链接"); f.dispose();
});

test("tree links hide ref and subdirectory and show what was recognised; plain repo links keep the fields", async () => {
  const calls: any[] = [];
  const h = await open({ other: (path, options) => { if (path === "/skill-library/import/preview") { calls.push(options.body); return previewBody(); } return undefined; } });
  h.button("添加 Skill").click(); await flush();
  const refRow = () => h.byId("skill-add-ref").parentNode!;
  expect(refRow().hidden).toBe(false);
  h.input("skill-add-source", "https://github.com/o/r/tree/main/skills/foo");
  expect(refRow().hidden).toBe(true); expect(body(h)).toContain("已从链接识别：main / skills/foo");
  h.input("skill-add-source", "https://github.com/o/r"); expect(refRow().hidden).toBe(false);
  h.input("skill-add-ref", "v2"); h.input("skill-add-subdirectory", "skills");
  h.button("解析并预览").click(); await flush();
  expect(calls[0]).toEqual({ source: "https://github.com/o/r", ref: "v2", subdirectory: "skills" });
  h.dispose();
});

test("「仅此 Agent」 is shown but disabled with a tooltip", async () => {
  const h = await open();
  h.button("添加 Skill").click(); await flush();
  const radio = h.document.body.querySelectorAll("input").find((n: any) => n.type === "radio" && n.value === "agent")!;
  expect(radio.disabled).toBe(true); expect(radio.title).toBe("下一版本支持");
  expect(body(h)).toContain("仅此 Agent（下一版本支持）");
  h.dispose();
});

test("upload tab posts multipart preview for archive, folder and SKILL.md", async () => {
  const posts: any[] = [];
  const h = await open({ other: (path, options) => { if (path === "/skill-library/import/preview") { posts.push(options.form); return previewBody(); } return undefined; } });
  h.button("添加 Skill").click(); await flush();
  h.button("上传").click();
  h.button("解析并预览").click(); await flush();
  expect(body(h)).toContain("请先选择要上传的文件"); expect(posts).toEqual([]);
  (h.byId("skill-add-file") as any).files = [new File(["zip"], "z.zip")];
  h.button("解析并预览").click(); await flush();
  expect((posts[0].get("archive") as File).name).toBe("z.zip");
  h.button("上一步").click();
  h.input("skill-add-mode", "folder", "change");
  const a = new File(["a"], "SKILL.md"); Object.defineProperty(a, "webkitRelativePath", { value: "my-skill/SKILL.md" });
  (h.byId("skill-add-file") as any).files = [a];
  h.button("解析并预览").click(); await flush();
  expect(posts[1].getAll("paths")).toEqual(["my-skill/SKILL.md"]);
  h.button("上一步").click();
  h.input("skill-add-mode", "skill_md", "change");
  (h.byId("skill-add-file") as any).files = [new File(["a"], "SKILL.md")];
  h.button("解析并预览").click(); await flush();
  expect((posts[2].get("skill_md") as File).name).toBe("SKILL.md");
  h.dispose();
});

test("检查更新 marks rows 有更新 and counts them as needing attention", async () => {
  const h = await open({ other: (path, options) => path === "/skill-library/check-updates" && options.method === "POST"
    ? { entries: [{ name: "code-review", digest: A, updateAvailable: true }, { name: "dws-helper", digest: B, updateAvailable: null, error: "skill_source_unreachable" }] } : undefined });
  expect(h.page.node.textContent).not.toContain("有更新 ●");
  h.button("检查更新").click(); await flush();
  expect(row(h, "lib:code-review").textContent).toContain("有更新 ●");
  expect(body(h)).toContain("已检查 2 个，1 个有更新；1 个来源暂时无法访问");
  row(h, "lib:code-review").click(); await flush();
  expect(h.page.node.textContent).toContain("更新到最新");
  h.dispose();
});

test("更新到最新 posts the update and reports the result; a failure is explained in Chinese", async () => {
  const posts: string[] = [];
  let fail = false;
  const h = await open({ overview: () => overview({ library: overview().library.map((e, i) => i === 0 ? { ...e, updateAvailable: true } : e) }),
    other: (path, options) => { if (path.endsWith("/update")) { posts.push(path); return fail ? apiError("skill_update_unavailable", 409, "english") : { entry: {}, previous: { digest: A }, changed: true }; } return undefined; } });
  row(h, "lib:code-review").click(); await flush();
  h.button("更新到最新").click(); await flush();
  expect(posts).toEqual(["/skill-library/code-review/update"]); expect(body(h)).toContain("已把 code-review 更新到最新版本");
  fail = true; h.button("更新到最新").click(); await flush();
  expect(body(h)).toContain("没有可更新的来源"); expect(body(h)).not.toContain("english"); h.dispose();
});

test("delete asks first and names who still uses the Skill; confirming deletes and reloads", async () => {
  const deleted: string[] = [];
  const h = await open({ other: (path, options) => { if (options?.method === "DELETE") { deleted.push(path); return { removed: {} }; } return undefined; } });
  row(h, "lib:dws-helper").click(); await flush();
  h.button("删除").click(); await flush();
  expect(body(h)).toContain("已共享给群 研发群"); expect(body(h)).toContain("小王的助手");
  h.button("取消").click(); await flush(); expect(deleted).toEqual([]);
  h.button("删除").click(); await flush(); h.button("确认删除").click(); await flush();
  expect(deleted).toEqual(["/skill-library/dws-helper"]);
  expect(h.calls.filter(c => c.path === "/skill-library/overview").length).toBe(2);
  h.dispose();
});

test("启用 / 停用 an Agent Skill applies the retained list at the Agent's revision", async () => {
  const applies: any[] = [];
  const h = await open({ other: (path, options) => {
    if (path === "/agents") return [{ agentId: "ag1", displayName: "小王的助手", kind: "local", revision: 4, skills: [{ name: "code-review", digest: D }] }];
    if (path === "/agents/ag1/skills/apply") { applies.push(options.body); return {}; }
    return undefined;
  } });
  row(h, "agent:ag1:notes").click(); await flush();
  h.button("启用").click(); await flush();
  expect(applies).toEqual([{ expectedRevision: 4, sources: [], retained: [{ name: "code-review", digest: D }, { name: "notes", digest: C }], agentPatch: {} }]);
  expect(body(h)).toContain("已启用 notes");
  row(h, "agent:ag1:code-review").click(); await flush();
  h.button("停用").click(); await flush();
  expect(applies[1].retained).toEqual([]);
  h.dispose();
});

test("an overview failure shows a Chinese error bar with retry", async () => {
  let fail = true;
  const h = await open({ overview: () => { if (fail) throw apiError("request_failed", 500, "boom internal"); return overview(); } });
  expect(h.page.node.textContent).toContain("操作失败，请重试"); expect(h.page.node.textContent).not.toContain("boom");
  fail = false; h.button("重试").click(); await flush();
  expect(rows(h).length).toBe(5); h.dispose();
});

test("the agent routes use the same page for #resources/skills and #resources/skill-library", async () => {
  const routes = await Bun.file(import.meta.dir + "/../../src/admin/console/client/app.ts").text();
  expect(routes).toContain('skillLibrary: { label: "Skill", create: createSkillsPage');
  // Every old spelling lands on the one 个人资源 / Skill route.
  const { canonicalHash } = await import(["../..", "src/admin/console/client/core/routes.ts"].join("/"));
  for (const old of ["#resources/skills", "#resources/skill-library", "#extensions", "#skillLibrary"]) expect(canonicalHash(old, "participant")).toBe("#personal/skills");
});

// ---- operator 「来源与发现目录」 (U5) ----
const sources = (h: any) => h.page.node.querySelectorAll("section").find((n: any) => n.dataset.section === "skill-sources");
async function openOperator(hosts = ["github.com", "gitlab.com"], roots: Array<{ id: string; label: string; path: string }> = [{ id: "team", label: "团队", path: "/srv/skills/team" }]) {
  const state = { hosts: [...hosts] };
  const h = await featureHarness("./features/skills/index.ts", "createSkillsPage", async (path, options) => {
    if (path.startsWith("/skill-library/overview")) return overview({ owner: path.includes("account") ? "account:u1" : "platform" });
    if (path === "/users") return [{ userId: "u1", username: "alice", displayName: "Alice" }];
    if (path === "/settings" && options?.method === "PATCH") { if (options.body.skillSourceHosts) state.hosts = options.body.skillSourceHosts; return { skillSourceHosts: state.hosts, skillRoots: roots, skillRootStatus: roots.map(r => ({ id: r.id, ok: true })) }; }
    if (path === "/settings") return { skillSourceHosts: state.hosts, skillRoots: roots, skillRootStatus: roots.map(r => ({ id: r.id, ok: true })) };
    throw new Error("unexpected " + path);
  }, true);
  await flush(); await flush(); return { h, state };
}
test("operator sees a closed 来源与发现目录 section with the host and root counts", async () => {
  const { h } = await openOperator();
  const section = sources(h);
  expect(section).toBeTruthy();
  expect(section.textContent).toContain("来源与发现目录"); expect(section.textContent).toContain("2 个来源主机 · 1 个发现目录");
  expect(section.querySelectorAll("button").find((b: any) => b.className === "vl-fold-head").getAttribute("aria-expanded")).toBe("false");
  h.dispose();
});
test("account users never see the section and the page never reads /settings", async () => {
  const h = await open();
  expect(h.page.node.textContent).not.toContain("来源与发现目录");
  expect(h.calls.some((c: any) => c.path === "/settings")).toBe(false);
  h.dispose();
});
test("adding and removing a source host PATCHes the whole list; the root editor is reused", async () => {
  const { h, state } = await openOperator();
  const head = sources(h).querySelectorAll("button").find((b: any) => b.className === "vl-fold-head"); head.click(); await flush();
  expect(sources(h).textContent).toContain("github.com"); expect(sources(h).textContent).toContain("/srv/skills/team"); expect(sources(h).textContent).toContain("Skill 发现目录");
  h.input("skill-source-host", "GitHub.Example.com"); h.button("添加主机").click(); await flush();
  const patches = () => h.calls.filter((c: any) => c.path === "/settings" && c.options?.method === "PATCH");
  expect(patches().map((c: any) => c.options.body)).toEqual([{ skillSourceHosts: ["github.com", "gitlab.com", "github.example.com"] }]);
  h.button("删除主机 gitlab.com").click(); await flush();
  expect(patches().at(-1)!.options.body).toEqual({ skillSourceHosts: ["github.com", "github.example.com"] });
  expect(state.hosts).toEqual(["github.com", "github.example.com"]);
  head.click(); await flush();
  expect(sources(h).textContent).toContain("2 个来源主机 · 1 个发现目录");
  head.click(); await flush();
  h.input("skill-source-host", "https://bad/path"); h.button("添加主机").click(); await flush();
  expect(patches()).toHaveLength(2); expect(sources(h).textContent).toContain("请输入主机名");
  h.dispose();
});
test("the section follows the owner: hidden when an account library is selected", async () => {
  const { h } = await openOperator();
  expect(sources(h).hidden).toBe(false);
  const owner = h.page.node.querySelectorAll("select").find((s: any) => s.getAttribute("aria-label") === "库的归属")!;
  owner.value = "account:u1"; owner.dispatch("change"); await flush(); await flush();
  expect(sources(h).hidden).toBe(true);
  owner.value = "platform"; owner.dispatch("change"); await flush(); await flush();
  expect(sources(h).hidden).toBe(false);
  h.dispose();
});
