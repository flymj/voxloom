import { expect, test } from "bun:test";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

const entry = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: name + " 说明", digest: "a".repeat(64), source: "upload:z.zip", installedAt: "2026-10-15T08:00:00.000Z", ...extra });
interface State { entries: any[]; audit?: any[]; post?: (path: string, options: any) => unknown; del?: (path: string) => unknown }
async function open(state: State, operator = false) {
  const h = await featureHarness("./features/skill-library/index.ts", "createSkillLibraryPage", async (path, options) => {
    if (options?.method === "POST") { const r = state.post?.(path, options); if (r instanceof Error) throw r; return r ?? { entry: entry("new-skill") }; }
    if (options?.method === "DELETE") { const r = state.del?.(path); if (r instanceof Error) throw r; return { removed: {} }; }
    if (path === "/users") return [{ userId: "acc1", username: "alice", displayName: "Alice", enabled: true }];
    if (path.startsWith("/skill-library")) return { owner: "platform", entries: state.entries, audit: state.audit ?? [] };
    throw new Error("unexpected " + path);
  }, operator);
  await h.page.refresh(); await flush(); return h;
}
const apiError = (code: string, message: string, status = 400) => Object.assign(new Error(message), { status, code });
const pickFiles = (h: Awaited<ReturnType<typeof open>>, files: File[]) => { (h.byId("skill-library-file") as any).files = files; };
const rel = (file: File, path: string) => { Object.defineProperty(file, "webkitRelativePath", { value: path }); return file; };

test("lists name, description, short digest, source and time; empty library says so", async () => {
  const h = await open({ entries: [entry("weekly-report"), entry("other", { source: "upload:folder:other" })], audit: [{ at: "2026-10-15T08:00:00.000Z", actor: "operator", action: "install", name: "other" }] });
  const text = h.page.node.textContent;
  for (const part of ["weekly-report", "weekly-report 说明", "aaaaaaaaaaaa", "上传 z.zip", "上传文件夹 other", "最近操作", "管理员", "安装 other"]) expect(text).toContain(part);
  expect(text).not.toContain("a".repeat(13)); h.dispose();
  const empty = await open({ entries: [] }); expect(empty.page.node.textContent).toContain("还没有 Skill"); empty.dispose();
});

test("delete asks first; declining deletes nothing, confirming deletes and reloads", async () => {
  let entries = [entry("one"), entry("two")]; const deleted: string[] = [];
  const h = await open({ entries, del: path => { deleted.push(path); entries = entries.filter(e => !path.includes("/" + e.name)); } });
  (h.page.node as any); const view = () => h;
  h.button("删除").click(); await flush(); h.button("取消").click(); await flush(); expect(deleted).toEqual([]);
  h.button("删除").click(); await flush(); h.button("确认删除").click(); await flush();
  expect(deleted).toEqual(["/skill-library/one"]);
  expect(view().calls.at(-1)!.path).toBe("/skill-library");
  h.dispose();
});

test("archive upload posts one multipart `archive` file; force follows the checkbox; same-name error is explained", async () => {
  const posts: Array<{ path: string; form: FormData }> = [];
  let fail = true;
  const h = await open({ entries: [], post: (path, options) => { posts.push({ path, form: options.form }); if (fail) { fail = false; return apiError("skill_exists", "库里已有同名 Skill；勾选「覆盖同名」后再上传。", 409); } return { entry: entry("zskill") }; } });
  h.button("上传").click(); await flush();
  expect(h.page.node.textContent).toContain("请先选择"); expect(posts).toEqual([]);
  pickFiles(h, [new File(["zip"], "z.zip")]); h.button("上传").click(); await flush();
  expect(posts[0]!.path).toBe("/skill-library/upload?force=false");
  expect((posts[0]!.form.get("archive") as File).name).toBe("z.zip");
  expect(h.page.node.textContent).toContain("覆盖同名");
  const force = h.byId("skill-library-force"); force.checked = true; force.dispatch("change");
  pickFiles(h, [new File(["zip"], "z.zip")]); h.button("上传").click(); await flush();
  expect(posts[1]!.path).toBe("/skill-library/upload?force=true");
  expect(h.page.node.textContent).toContain("已安装 zskill"); h.dispose();
});

test("folder mode posts every file with its relative path; SKILL.md mode posts `skill_md`; wrong counts are refused", async () => {
  const posts: Array<{ path: string; form: FormData }> = [];
  const h = await open({ entries: [], post: (path, options) => { posts.push({ path, form: options.form }); } });
  h.input("skill-library-mode", "folder", "change");
  expect(h.byId("skill-library-file").attributes.has("webkitdirectory")).toBe(true);
  pickFiles(h, [rel(new File(["a"], "SKILL.md"), "my-skill/SKILL.md"), rel(new File(["b"], "notes.md"), "my-skill/refs/notes.md")]);
  h.button("上传").click(); await flush();
  expect(posts[0]!.form.getAll("paths")).toEqual(["my-skill/SKILL.md", "my-skill/refs/notes.md"]);
  expect(posts[0]!.form.getAll("files").map((f: any) => f.name)).toEqual(["SKILL.md", "notes.md"]);
  h.input("skill-library-mode", "skill_md", "change");
  expect(h.byId("skill-library-file").attributes.has("webkitdirectory")).toBe(false);
  pickFiles(h, [new File(["a"], "SKILL.md"), new File(["b"], "other.md")]); h.button("上传").click(); await flush();
  expect(posts).toHaveLength(1); expect(h.page.node.textContent).toContain("只选择一个文件");
  pickFiles(h, [new File(["a"], "SKILL.md")]); h.button("上传").click(); await flush();
  expect((posts[1]!.form.get("skill_md") as File).name).toBe("SKILL.md"); h.dispose();
});

test("upload errors use the messages map; a generic failure falls back", async () => {
  for (const [code, text] of [["skill_archive_invalid", "压缩包无效"], ["skill_invalid", "Skill 内容无效"], ["payload_too_large", "64 MiB"]] as const) {
    const h = await open({ entries: [], post: () => apiError(code, text) });
    pickFiles(h, [new File(["x"], "z.zip")]); h.button("上传").click(); await flush();
    expect(h.page.node.textContent).toContain(text); h.dispose();
  }
  const h = await open({ entries: [], post: () => new Error("boom") });
  pickFiles(h, [new File(["x"], "z.zip")]); h.button("上传").click(); await flush();
  expect(h.page.node.textContent).toContain("上传失败"); h.dispose();
});

test("operator picks the owner: every call carries ?owner=; an account user's calls carry none", async () => {
  const posts: string[] = [];
  const op = await open({ entries: [], post: path => { posts.push(path); } }, true);
  expect(op.byId("skill-library-owner").options.map((o: any) => o.value)).toEqual(["platform", "account:acc1"]);
  expect(op.calls.at(-1)!.path).toBe("/skill-library?owner=platform");
  op.input("skill-library-owner", "account:acc1", "change"); await flush();
  expect(op.calls.at(-1)!.path).toBe("/skill-library?owner=account%3Aacc1");
  pickFiles(op, [new File(["x"], "z.zip")]); op.button("上传").click(); await flush();
  expect(posts).toEqual(["/skill-library/upload?owner=account%3Aacc1&force=false"]); op.dispose();
  const own = await open({ entries: [] });
  expect(own.page.node.querySelector("#skill-library-owner")!.parentNode!.hidden).toBe(true);
  expect(own.calls.every((c: any) => !c.path.includes("owner"))).toBe(true); own.dispose();
});

test("repository link imports into the selected account with optional branch and subdirectory", async () => {
  const h = await open({ entries: [], post: () => ({ owner: "account:acc1", entries: [entry("one"), entry("two")] }) }, true);
  expect(h.page.node.textContent).toContain("链接导入");
  expect(h.page.node.textContent).toContain("上传压缩包");
  expect(h.page.node.textContent).toContain("下一次运行生效");
  h.button("链接导入").click(); await flush();
  expect(h.calls.filter(c => c.options?.method === "POST")).toHaveLength(0);
  expect(h.page.node.textContent).toContain("请先填写");
  h.input("skill-library-owner", "account:acc1", "change"); await flush();
  h.input("skill-library-source", " https://code.alibaba-inc.com/ai-committee/skills/ ");
  h.input("skill-library-ref", " main ");
  h.input("skill-library-subdirectory", " skills/writing ");
  h.byId("skill-library-force").checked = true;
  h.button("链接导入").click(); await flush();
  const post = h.calls.find(c => c.options?.method === "POST")!;
  expect(post.path).toBe("/skill-library/import?owner=account%3Aacc1");
  expect(post.options.body).toEqual({ source: "https://code.alibaba-inc.com/ai-committee/skills/", ref: "main", subdirectory: "skills/writing", force: true });
  expect(h.page.node.textContent).toContain("成功 2 个");
  h.dispose();
});

test("own-account link imports omit owner and empty optional fields", async () => {
  const h = await open({ entries: [], post: () => ({ owner: "account:user_test", entries: [entry("one")] }) });
  h.input("skill-library-source", "https://code.alibaba-inc.com/ai-committee/skills/");
  h.button("链接导入").click(); await flush();
  const post = h.calls.find(c => c.options?.method === "POST")!;
  expect(post.path).toBe("/skill-library/import");
  expect(post.options.body).toEqual({ source: "https://code.alibaba-inc.com/ai-committee/skills/", force: false });
  expect(h.page.node.textContent).toContain("成功 1 个"); h.dispose();
});

test("partial imports report successful and failed counts and failure details", async () => {
  const h = await open({ entries: [entry("one")], post: () => ({ owner: "platform", entries: [entry("one")], failures: [{ name: "two", message: "同名 Skill 已存在" }, { message: "无法读取 Skill" }] }) });
  h.input("skill-library-source", "https://code.alibaba-inc.com/ai-committee/skills/");
  h.button("链接导入").click(); await flush();
  expect(h.page.node.textContent).toContain("成功 1 个，失败 2 个");
  expect(h.page.node.textContent).toContain("two：同名 Skill 已存在");
  expect(h.page.node.textContent).toContain("无法读取 Skill");
  expect(h.calls.at(-1)!.path).toBe("/skill-library"); h.dispose();
});

test("in-flight imports lock link, upload and owner controls; unknown failures never resubmit", async () => {
  const result = deferred<unknown>();
  const h = await open({ entries: [], post: () => result.promise }, true);
  h.input("skill-library-source", "https://code.alibaba-inc.com/ai-committee/skills/");
  pickFiles(h, [new File(["x"], "z.zip")]);
  h.button("链接导入").click(); await flush();
  expect(h.page.isBusy()).toBe(true);
  expect(await h.page.beforeLeave()).toBe(false);
  for (const id of ["skill-library-source", "skill-library-ref", "skill-library-subdirectory", "skill-library-mode", "skill-library-file", "skill-library-owner", "skill-library-force"]) expect(h.byId(id).disabled).toBe(true);
  expect(h.button("上传").disabled).toBe(true);
  expect(h.button("链接导入").disabled).toBe(true);
  h.button("上传").click(); h.button("链接导入").click();
  result.reject(new Error("connection lost")); await flush();
  expect(h.page.isBusy()).toBe(false);
  expect(h.page.node.textContent).toContain("重新读取");
  expect(h.page.node.textContent).toContain("确认结果");
  h.button("重新读取").click(); await flush();
  expect(h.calls.filter(c => c.options?.method === "POST")).toHaveLength(1);
  for (const id of ["skill-library-source", "skill-library-mode", "skill-library-owner"]) expect(h.byId(id).disabled).toBe(false);
  h.dispose();
});

test("upload locks link controls until completion and reports multi-skill partial success", async () => {
  const result = deferred<unknown>();
  const h = await open({ entries: [], post: () => result.promise }, true);
  pickFiles(h, [new File(["x"], "z.zip")]); h.button("上传").click(); await flush();
  for (const id of ["skill-library-source", "skill-library-ref", "skill-library-subdirectory", "skill-library-owner"]) expect(h.byId(id).disabled).toBe(true);
  expect(h.button("链接导入").disabled).toBe(true);
  result.resolve({ owner: "platform", entries: [entry("one"), entry("two")], failures: [{ name: "three", message: "内容无效" }] }); await flush();
  expect(h.page.node.textContent).toContain("成功 2 个，失败 1 个");
  expect(h.page.node.textContent).toContain("three：内容无效");
  expect(h.byId("skill-library-source").disabled).toBe(false); h.dispose();
});

test("an ambiguous import response cannot claim success or send a second import", async () => {
  const h = await open({ entries: [], post: () => ({ owner: "platform" }) });
  h.input("skill-library-source", "https://code.alibaba-inc.com/ai-committee/skills/");
  h.button("链接导入").click(); await flush();
  expect(h.page.node.textContent).toContain("未收到明确的导入结果");
  expect(h.page.node.textContent).not.toContain("导入成功");
  expect(h.calls.filter(c => c.options?.method === "POST")).toHaveLength(1); h.dispose();
});
