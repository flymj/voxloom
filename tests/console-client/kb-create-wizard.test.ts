import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { createConsoleApi } from "../../src/admin/console/client/core/api.ts";
import { createScope } from "../../src/admin/console/client/core/scope.ts";
import { responseError } from "../../src/admin/console/client/core/errors.ts";
import { classify, countSelection, displayPercent, formatCount, parseJob, parsePreview, totalsOf } from "../../src/admin/console/client/features/managed-knowledge/create-model.ts";
import { featureHarness, flush } from "./support/feature-harness.ts";
import { catalogPath, plugin } from "./support/plugin-fixtures.ts";

const P = "/knowledge/manage", J = "/knowledge/create-jobs", MiB = 1024 * 1024;
const kbId = "kb_" + "a".repeat(32);
const kb = { kb_id: kbId, name: "Existing KB", recipe: "minimal_fts", created_at: "2026-09-28T00:00:00Z", revision: 0, eligibility_generation: 0 };
const agent = { agentId: "agent-local", displayName: "Reader", revision: 7, kind: "local", enabled: true, knowloomKbs: ["prior-kb"] };
const phases = (over: Record<string, any> = {}) => [
  { key: "collect", label: "读取钉钉文档", state: "pending", done: 0, total: 0, unit: "docs", ...over.collect },
  { key: "upload", label: "上传", state: "pending", done: 0, total: 0, unit: "bytes", ...over.upload },
  { key: "import", label: "导入", state: "pending", done: 0, total: 0, unit: "batches", ...over.import },
  { key: "build", label: "建立索引", state: "pending", done: 0, total: 0, unit: "steps", ...over.build },
  { key: "publish", label: "发布", state: "pending", done: 0, total: 0, unit: "steps", ...over.publish },
];
const view = (over: Record<string, any> = {}) => ({ jobId: "job-1", name: "产品 FAQ", sourceKind: "dingtalk", state: "queued", percent: 0, phases: phases(), kbId: null, kbRef: null, error: null, report: null, agentIds: [], boundAgentIds: [], createdAt: 1, updatedAt: 2, ...over });

interface Server { jobs: any[]; puts: Array<{ offset: number; sha: string; bytes: Uint8Array; fileId: string }>; received: Map<string, number>; script: any[]; [k: string]: any }
function server(opts: { jobs?: any[]; drift?: boolean; previewError?: any; catalog?: any[] } = {}) {
  const s: Server = { jobs: opts.jobs ?? [], puts: [], received: new Map(), script: [], created: null, agent: { ...agent }, bound: [], drifted: false };
  const find = (id: string) => s.jobs.find(j => j.jobId === id);
  const handler = async (path: string, options?: any): Promise<any> => {
    const method = options?.method ?? "GET";
    if (path === P + "/capabilities") return { schema_version: "knowloom.managed-capabilities.v1", features: ["kb.list", "kb.get"] };
    if (path === P + "/kbs") return { kbs: [kb] };
    if (path === "/knowledge/sources") return { sources: [] };
    if (path === "/knowledge/visible") return { sources: [{ sourceId: "self", kind: "self", label: "本账号", available: true }], kbs: [] };
    if (path === "/agents" && method === "GET") return [s.agent];
    if (path === "/agents/agent-local" && method === "PATCH") { s.agent = { ...s.agent, revision: s.agent.revision + 1, knowloomKbs: options.body.knowloomKbs }; return s.agent; }
    if (path === "/knowledge/dingtalk/preview") {
      if (opts.previewError) throw opts.previewError;
      return { roots: [{ link: options.body.links[0], ok: true, node: { nodeId: "space", title: "产品空间", type: "space", includable: true, children: [
        { nodeId: "d1", title: "FAQ", type: "doc", includable: true }, { nodeId: "d2", title: "价格表", type: "doc", includable: false, skipReason: "sheet" },
        { nodeId: "f1", title: "手册", type: "folder", includable: true, children: [{ nodeId: "d3", title: "安装", type: "doc", includable: true }, { nodeId: "d4", title: "机密", type: "doc", includable: false, skipReason: "no_permission" }] }] } }], totals: { docs: 2, skipped: 2 } };
    }
    if (path === catalogPath) return opts.catalog ?? [];
    if (path === J && method === "GET") return { jobs: s.jobs };
    if (path === J && method === "POST") {
      s.created = options.body;
      const files = options.body.source.kind === "upload" ? options.body.source.files.map((f: any, i: number) => ({ fileId: "file-" + i, relPath: f.relPath, size: f.size, received: 0 })) : undefined;
      const job = view({ state: files ? "awaiting_upload" : "queued", sourceKind: options.body.source.kind, name: options.body.name, agentIds: options.body.agentIds ?? [], ...(files ? { files } : {}) });
      s.jobs = [job]; return job;
    }
    const m = /^\/knowledge\/create-jobs\/([^/?]+)(?:\/(files\/([^?]+)|start|retry|cancel|bindings))?(?:\?offset=(\d+))?$/.exec(path);
    if (m) {
      const job = find(m[1]!);
      if (m[3] !== undefined) {
        const have = s.received.get(m[3]) ?? 0, offset = Number(m[4]);
        if (opts.drift && !s.drifted && offset === MiB) { s.drifted = true; s.received.set(m[3], 2 * MiB); throw { status: 409, code: "offset_mismatch", message: "x", extra: { received: 2 * MiB } }; }
        if (offset !== (s.received.get(m[3]) ?? 0)) throw { status: 409, code: "offset_mismatch", message: "x", extra: { received: have } };
        const bytes = new Uint8Array(options.octet.bytes);
        s.puts.push({ offset, sha: options.octet.sha256, bytes, fileId: m[3] });
        s.received.set(m[3], offset + bytes.length);
        const f = job.files.find((x: any) => x.fileId === m[3]); f.received = offset + bytes.length;
        return { fileId: m[3], received: offset + bytes.length };
      }
      if (m[2] === "start") { job.state = "queued"; delete job.files; return job; }
      if (m[2] === "retry") { Object.assign(job, view({ state: "queued", percent: job.percent })); return job; }
      if (m[2] === "cancel") { job.state = "cancelled"; return job; }
      if (m[2] === "bindings") { job.boundAgentIds = [...job.boundAgentIds, options.body.agentId]; s.bound.push(options.body.agentId); return job; }
      if (s.script.length > 0 && job.state !== "awaiting_upload") Object.assign(job, s.script.length > 1 ? s.script.shift() : s.script[0]);
      return job;
    }
    throw new Error("Unexpected route " + method + " " + path);
  };
  return { s, handler };
}
async function setup(srv = server()) {
  const h = await featureHarness("./features/managed-knowledge/index.ts", "createManagedKnowledgePage", srv.handler, false, [{ pollMs: 15 }]);
  await h.page.refresh(); await flush();
  return { ...srv, h };
}
const body = (h: any) => h.document.body;
const text = (h: any) => h.document.body.textContent as string;
const writes = (h: any) => h.calls.filter((c: any) => c.options?.method && c.options.method !== "GET");
const bar = (h: any) => body(h).querySelector("[role=progressbar]");
async function until(cond: () => boolean, label: string) { for (let i = 0; i < 300; i++) { if (cond()) return; await Bun.sleep(5); await flush(); } throw new Error("timeout: " + label); }
function blob(name: string, data: Uint8Array | string, rel = "") {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return { name, size: bytes.length, webkitRelativePath: rel, slice: (a: number, b: number) => ({ arrayBuffer: async () => bytes.slice(a, b).buffer }) };
}
const pick = (h: any, id: string, files: any[]) => { const node: any = h.byId(id); node.files = files; node.dispatch("change"); };
const grey = (h: any) => body(h).querySelectorAll(".vk-file").filter((r: any) => r.className.includes("vk-grey")).map((r: any) => r.textContent as string);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("model", () => {
  test("classification mirrors the server allowlist, limits and hidden rule", () => {
    expect(classify("a/b.md", 5)).toBeNull();
    expect(classify("notes.txt", 5)).toBeNull();
    expect(classify("pack.zip", 5)).toBeNull();
    expect(classify("a.exe", 5)).toBe("unsupported_format");
    expect(classify("x/.git/config.md", 5)).toBe("hidden_path");
    expect(classify("../a.md", 5)).toBe("invalid_path");
    expect(classify("big.pdf", 16 * MiB + 1)).toBe("too_large");
    expect(totalsOf([{ size: 1, problem: null }, { size: 9, problem: "hidden_path" }])).toMatchObject({ files: 1, bytes: 1, skipped: 1, overFiles: false });
    expect(totalsOf(Array.from({ length: 5001 }, () => ({ size: 1, problem: null as null }))).overFiles).toBe(true);
  });
  test("counts per unit and the 95 to 100 rule", () => {
    expect(formatCount({ key: "collect", label: "", state: "done", done: 37, total: 37, unit: "docs" })).toBe("37/37 篇");
    expect(formatCount({ key: "upload", label: "", state: "active", done: 5 * MiB, total: 18 * MiB, unit: "bytes" })).toBe("5.0 MB / 18.0 MB");
    const done = parseJob(view({ state: "succeeded", percent: 95, kbId, kbRef: kbId, agentIds: ["a"] }))!;
    expect(displayPercent(done)).toBe(95);
    expect(displayPercent({ ...done, boundAgentIds: ["a"] })).toBe(100);
    expect(displayPercent({ ...done, agentIds: [] })).toBe(100);
    expect(displayPercent({ ...done, state: "building", percent: 99 })).toBe(95);
    expect(countSelection([{ link: "l", ok: true, node: { nodeId: "s", title: "s", type: "space", includable: true, children: [{ nodeId: "a", title: "a", type: "doc", includable: true }, { nodeId: "b", title: "b", type: "doc", includable: false }] } }], new Set(["a"]))).toEqual({ included: 0, skipped: 2 });
    const nested = { link: "l", ok: true, node: { nodeId: "p", title: "p", type: "doc", includable: true, children: [
      { nodeId: "c1", title: "c1", type: "doc", includable: true, children: [{ nodeId: "g1", title: "g1", type: "doc", includable: true }] },
      { nodeId: "c2", title: "c2", type: "doc", includable: true },
    ] } };
    expect(countSelection([nested], new Set())).toEqual({ included: 4, skipped: 0 });
    expect(countSelection([nested], new Set(["p"]))).toEqual({ included: 0, skipped: 4 });
    expect(countSelection([nested], new Set(["c1"]))).toEqual({ included: 2, skipped: 2 });
  });

  test("a failed child listing (listSkip) is visible, counted once and follows exclusions", () => {
    const roots = [{ link: "l", ok: true, node: { nodeId: "p", title: "p", type: "doc", includable: true, listSkip: "no_permission", children: [
      { nodeId: "c1", title: "c1", type: "doc", includable: true },
      { nodeId: "c2", title: "c2", type: "doc", includable: false, skipReason: "sheet" },
    ] } }];
    expect(countSelection(roots, new Set())).toEqual({ included: 2, skipped: 2 });
    expect(countSelection(roots, new Set(["p"]))).toEqual({ included: 0, skipped: 4 });
    expect(countSelection(roots, new Set(["c1"]))).toEqual({ included: 1, skipped: 3 });
    const parsed = parsePreview({ roots });
    expect(parsed![0]!.node).toMatchObject({ nodeId: "p", includable: true, listSkip: "no_permission" });
    expect(parsed![0]!.node!.children).toHaveLength(2);
  });
});

describe("request core", () => {
  const api = (calls: any[]) => createConsoleApi({ capture: () => ({ ...createScope().capture(), principal: { kind: "account", userId: "u" } }), fetch: async (path, init) => { calls.push({ path, init }); return Response.json({ received: 3 }); }, onRejected() {} });
  const sum = "a".repeat(64);
  test("octet bodies go out raw with the chunk hash, PUT only", async () => {
    const calls: any[] = [], request = api(calls).request;
    const bytes = new Uint8Array([1, 2, 3]);
    expect(await request("/knowledge/create-jobs/j/files/f?offset=0", { method: "PUT", octet: { bytes, sha256: sum } })).toEqual({ received: 3 });
    expect(calls[0].path).toBe("/api/admin/v1/knowledge/create-jobs/j/files/f?offset=0");
    expect(calls[0].init.body).toBe(bytes);
    expect(calls[0].init.headers.get("content-type")).toBe("application/octet-stream");
    expect(calls[0].init.headers.get("x-content-sha256")).toBe(sum);
    for (const bad of [{ method: "POST" as const, octet: { bytes, sha256: sum } }, { method: "PUT" as const, octet: { bytes, sha256: "xyz" } }, { method: "PUT" as const, octet: { bytes, sha256: sum }, body: {} }]) {
      await expect(request("/knowledge/create-jobs/j/files/f?offset=0", bad)).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(calls).toHaveLength(1);
  });
  test("kb-create error codes keep their code and inert extras", () => {
    const mismatch = responseError(409, { code: "offset_mismatch", received: 1048576 });
    expect(mismatch).toMatchObject({ status: 409, code: "offset_mismatch", extra: { received: 1048576 } });
    expect(responseError(422, { code: "unsupported_type", details: [{ relPath: "a.exe", reason: "unsupported_format" }, 7] }).extra).toEqual({ details: [{ relPath: "a.exe", reason: "unsupported_format" }] });
    expect(responseError(409, { code: "dws_login_required" }).code).toBe("dws_login_required");
    expect(responseError(400, { code: "something_else" }).code).toBe("request_failed");
  });
});

describe("wizard", () => {
  test("a building job exposes the live sharing checkbox without navigating away", async () => {
    const srv = server();
    srv.s.script = [view({ state: "building", percent: 40, kbId, kbRef: kbId })];
    let offered = false;
    const wrapped = { ...srv, handler: async (path: string, options?: any) => {
      if (path === "/api/auth/v1/knowledge-shares/offers") {
        if (options?.method === "POST") { offered = options.body.discoverable; return { kb: { kbId, name: kb.name, discoverable: offered } }; }
        return { kbs: [{ kbId, name: kb.name, discoverable: offered }] };
      }
      return srv.handler(path, options);
    } };
    const { h } = await setup(wrapped);
    h.button("新建知识库").click(); await flush();
    h.input("kb-create-links", "https://alidocs.dingtalk.com/i/nodes/abc");
    h.button("解析").click(); await flush(); h.button("下一步").click(); await flush();
    h.button("创建").click(); await flush();
    await until(() => !!body(h).querySelector(".vk-progress-sharing")?.querySelector("input"), "sharing during build");
    const checkbox = body(h).querySelector(".vk-progress-sharing").querySelector("input");
    expect(checkbox.checked).toBe(false);
    checkbox.checked = true; checkbox.dispatch("change");
    await until(() => offered, "sharing saved during build");
    expect(writes(h).at(-1).options.body).toEqual({ kbId, discoverable: true });
    h.dispose();
  });
  test("creation offers an unchecked sharing option and sends the explicit choice before upload starts", async () => {
    const { h, s } = await setup();
    h.button("新建知识库").click(); await flush(); h.button("上传").click(); await flush();
    pick(h, "kb-create-files", [blob("guide.pdf", "pdf")]); await flush();
    h.button("下一步").click(); await flush();
    const sharing: any = h.byId("kb-create-discoverable");
    expect(sharing.checked).toBe(false);
    expect(text(h)).toContain("愿意共享");
    sharing.checked = true; sharing.dispatch("change");
    h.input("kb-create-name", "共享指南"); h.button("创建").click();
    await until(() => s.jobs[0]?.state === "queued", "shared create");
    expect(s.created.discoverable).toBe(true);
    h.dispose();
  });
  test("the header makes 新建知识库 primary and keeps empty creation and KnowLoom sources available", async () => {
    const { h } = await setup();
    const actions = h.page.node.querySelector(".vl-page-actions");
    expect(actions.querySelector(".primary").textContent).toBe("新建知识库");
    expect(actions.querySelectorAll("button").find((b: any) => b.textContent === "接入 KnowLoom 来源").className).not.toContain("primary");
    h.button("新建知识库").click(); await flush();
    expect(body(h).querySelector(".vl-drawer")).not.toBeNull();
    expect(h.button("下一步").disabled).toBe(true);
    h.dispose();
    const second = await setup();
    expect(second.h.page.node.querySelector("#managed-create-name")).toBeNull();
    second.h.button("新建空知识库").click(); await flush();
    expect(second.h.byId("managed-create-name")).toBeTruthy();
    second.h.dispose();
  });

  test("the advanced build flow is collapsed behind 高级选项 on a KB detail", async () => {
    const { h } = await setup();
    h.page.node.querySelectorAll("tr").find((r: any) => r.dataset.rowId === "kb:" + kbId).click(); await flush();
    const pane = h.page.node.querySelector(".vk-pane");
    expect(pane.className).toContain("vk-simple");
    h.button("高级选项").click();
    expect(pane.className).not.toContain("vk-simple");
    h.dispose();
  });

  test("a KB detail appends DingTalk documents into that base instead of creating a new one", async () => {
    const { h, s } = await setup();
    h.page.node.querySelectorAll("tr").find((r: any) => r.dataset.rowId === "kb:" + kbId).click(); await flush();
    expect(text(h)).not.toContain("已有知识库暂不支持直接追加钉钉文档");
    h.button("导入文件夹 / 钉钉文档").click(); await flush();
    expect(text(h)).toContain("追加文档到");
    expect(body(h).querySelector("#managed-create-name")).toBeNull();
    h.input("kb-create-links", "https://alidocs.dingtalk.com/i/nodes/abc"); h.button("解析").click(); await flush();
    h.button("追加").click(); await flush();
    expect(s.created).toMatchObject({ name: "Existing KB", agentIds: [], targetKbId: kbId });
    expect(s.created.source).toMatchObject({ kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/abc"] });
    h.dispose();
  });

  test("upload tab greys unsupported and hidden files, shows totals and defaults the name", async () => {
    const { h, s } = await setup();
    h.button("新建知识库").click(); await flush();
    h.button("上传").click(); await flush();
    pick(h, "kb-create-folder", [blob("a.md", "abc", "手册/a.md"), blob("run.exe", "zz", "手册/run.exe"), blob(".env.md", "k", "手册/.env.md"), blob("deep.txt", "txt", "手册/sub/deep.txt")]);
    await flush();
    expect(grey(h)).toHaveLength(2);
    expect(grey(h).join("|")).toContain("暂不支持的格式");
    expect(grey(h).join("|")).toContain("隐藏文件");
    expect(text(h)).toContain("已选 2 个文件");
    expect(text(h)).toContain("跳过 2 项");
    h.button("下一步").click(); await flush();
    expect((h.byId("kb-create-name") as any).value).toBe("手册");
    h.input("kb-create-name", "   "); h.button("创建").click(); await flush();
    expect(text(h)).toContain("请填写知识库名称");
    expect(s.created).toBeNull();
    h.input("kb-create-name", "x".repeat(101)); h.button("创建").click(); await flush();
    expect(text(h)).toContain("不能超过 100");
    expect(s.created).toBeNull();
    h.dispose();
  });

  test("oversized files and totals block 下一步", async () => {
    const { h } = await setup();
    h.button("新建知识库").click(); await flush(); h.button("上传").click(); await flush();
    const big: any = blob("big.pdf", "x"); big.size = 17 * MiB;
    pick(h, "kb-create-files", [big]); await flush();
    expect(grey(h).join("")).toContain("超过 16 MiB");
    expect(h.button("下一步").disabled).toBe(true);
    h.dispose();
  });

  test("chunked upload sends 1 MiB octet chunks with hashes, resumes after offset_mismatch, then starts", async () => {
    const data = new Uint8Array(2 * MiB + 512 * 1024).map((_, i) => i % 251);
    const srv = server({ drift: true }); const { h, s } = await setup(srv);
    h.button("新建知识库").click(); await flush(); h.button("上传").click(); await flush();
    pick(h, "kb-create-files", [blob("big.pdf", data), blob("tiny.md", "hello")]); await flush();
    h.button("下一步").click(); await flush();
    h.input("kb-create-name", "我的库"); h.button("创建").click();
    await until(() => s.jobs[0]?.state === "queued", "start");
    expect(s.created).toMatchObject({ name: "我的库", source: { kind: "upload", files: [{ relPath: "big.pdf", size: data.length }, { relPath: "tiny.md", size: 5 }] } });
    const big = s.puts.filter(p => p.fileId === "file-0");
    // chunk 2 hit a mismatch (server already had 2 MiB): the client resumed from `received`, not from its own offset
    expect(big.map(p => p.offset)).toEqual([0, 2 * MiB]);
    expect(s.puts.find(p => p.fileId === "file-0" && p.offset === 0)!.bytes.length).toBe(MiB);
    for (const p of s.puts) expect(p.sha).toBe(sha(p.bytes));
    expect(s.puts.find(p => p.fileId === "file-1")!.bytes.length).toBe(5);
    expect(writes(h).filter((c: any) => c.path.endsWith("/start"))).toHaveLength(1);
    h.dispose();
  });

  test("DingTalk preview renders the tree, greys non-includable nodes and sends excludeNodeIds", async () => {
    const { h, s } = await setup();
    h.button("新建知识库").click(); await flush();
    h.input("kb-create-links", "https://alidocs.dingtalk.com/i/nodes/abc"); h.button("解析").click(); await flush();
    const rows = body(h).querySelectorAll(".vk-node");
    expect(rows).toHaveLength(6);
    expect(rows.filter((r: any) => r.className.includes("vk-grey")).map((r: any) => r.textContent).join("|")).toMatch(/表格暂不支持.*无权限|无权限.*表格暂不支持/);
    expect(text(h)).toContain("将收录 2 篇，跳过 2 项");
    h.byId("kb-node-d1").checked = false; h.byId("kb-node-d1").dispatch("change");
    expect(text(h)).toContain("将收录 1 篇，跳过 3 项");
    h.button("下一步").click(); await flush();
    expect((h.byId("kb-create-name") as any).value).toBe("产品空间");
    h.button("创建").click(); await flush();
    expect(s.created.source).toEqual({ kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/abc"], excludeNodeIds: ["d1"] });
    h.dispose();
  });

  test("a failed child listing shows its reason on the document row and counts in the summary", async () => {
    const srv = server();
    const inner = srv.handler;
    const wrapped = { ...srv, handler: async (path: string, options?: any): Promise<any> => {
      if (path === "/knowledge/dingtalk/preview") return { roots: [{ link: options.body.links[0], ok: true, node: { nodeId: "p", title: "总览", type: "doc", includable: true, listSkip: "no_permission", children: [{ nodeId: "c", title: "子页", type: "doc", includable: true }] } }], totals: { docs: 2, skipped: 1 } };
      return inner(path, options);
    } };
    const { h } = await setup(wrapped);
    h.button("新建知识库").click(); await flush();
    h.input("kb-create-links", "https://alidocs.dingtalk.com/i/nodes/abc"); h.button("解析").click(); await flush();
    const rows = body(h).querySelectorAll(".vk-node");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("子页列表无权限，子页未导入");
    expect(rows[0].className.includes("vk-grey")).toBe(false);
    expect(text(h)).toContain("将收录 2 篇，跳过 1 项");
    h.byId("kb-node-p").checked = false; h.byId("kb-node-p").dispatch("change");
    expect(text(h)).toContain("将收录 0 篇，跳过 3 项");
    h.dispose();
  });

  test("a login-required preview embeds the DWS login panel, or points at where to log in", async () => {
    const err = { status: 409, code: "dws_login_required", message: "需要先登录钉钉" };
    const dws = plugin("dws"); dws.display.name = "DWS";
    const withPanel = await setup(server({ previewError: err, catalog: [dws] }));
    withPanel.h.button("新建知识库").click(); await flush();
    withPanel.h.input("kb-create-links", "https://alidocs.dingtalk.com/i/nodes/abc"); withPanel.h.button("解析").click(); await flush(); await flush();
    expect(text(withPanel.h)).toContain("登录钉钉");
    expect(body(withPanel.h).querySelector(".plugin-management")).not.toBeNull();
    expect(withPanel.h.button("已登录，重新解析")).toBeTruthy();
    withPanel.h.dispose();
    const without = await setup(server({ previewError: err, catalog: [] }));
    without.h.button("新建知识库").click(); await flush();
    without.h.input("kb-create-links", "https://alidocs.dingtalk.com/i/nodes/abc"); without.h.button("解析").click(); await flush(); await flush();
    expect(text(without.h)).toContain("安装并连接钉钉");
    without.h.button("去连接钉钉").click(); await flush();
    expect(without.h.navigations).toEqual(["#personal/accounts/plugins/dws"]);
    without.h.dispose();
  });
});

describe("progress", () => {
  async function started(srv: ReturnType<typeof server>, agents: string[] = []) {
    const t = await setup(srv);
    t.h.button("新建知识库").click(); await flush();
    t.h.input("kb-create-links", "https://alidocs.dingtalk.com/i/nodes/abc"); t.h.button("解析").click(); await flush();
    t.h.button("下一步").click(); await flush();
    for (const id of agents) { const box = t.h.byId("kb-create-agent-" + id); box.checked = true; box.dispatch("change"); }
    t.h.button("创建").click(); await flush();
    return t;
  }
  const mark = (h: any, label: string) => body(h).querySelectorAll(".vk-phase").find((r: any) => r.textContent.includes(label));

  test("one bar, per-phase marks and counts, background note", async () => {
    const srv = server();
    srv.s.script = [
      view({ state: "collecting", percent: 12, phases: phases({ collect: { state: "active", done: 10, total: 37 } }) }),
      view({ state: "building", percent: 62, phases: phases({ collect: { state: "done", done: 37, total: 37 }, upload: { state: "done", done: 18 * MiB, total: 18 * MiB }, import: { state: "done", done: 1, total: 1 }, build: { state: "active", done: 21, total: 37, unit: "files" } }) }),
    ];
    const { h } = await started(srv);
    expect(bar(h).getAttribute("aria-valuenow")).toBe("0");
    await until(() => bar(h).getAttribute("aria-valuenow") === "12", "12%");
    expect(mark(h, "读取钉钉文档").dataset.state).toBe("active");
    expect(mark(h, "读取钉钉文档").textContent).toContain("10/37 篇");
    expect(text(h)).toContain("可以关闭此窗口，任务在后台继续。");
    await until(() => bar(h).getAttribute("aria-valuenow") === "62", "62%");
    expect(mark(h, "读取钉钉文档").textContent).toContain("✓");
    expect(mark(h, "读取钉钉文档").textContent).toContain("37/37 篇");
    expect(mark(h, "上传").textContent).toContain("18.0 MB / 18.0 MB");
    expect(mark(h, "建立索引").textContent).toContain("21/37 个文件");
    expect(mark(h, "发布").textContent).toContain("○");
    h.dispose();
  });

  test("success holds at 95 until the Agent is bound, then 100 with 已关联到, the report and a chat link", async () => {
    const srv = server();
    srv.s.script = [view({ state: "succeeded", percent: 95, kbId, kbRef: kbId, agentIds: ["agent-local"], phases: phases({ collect: { state: "done" }, upload: { state: "done" }, import: { state: "done" }, build: { state: "done" }, publish: { state: "done" } }),
      report: { included: 37, omitted: [{ path: "a/表.xlsx", reason: "sheet" }], skipped: [{ path: "b/机密", reason: "no_permission" }] } })];
    const { h, s } = await started(srv, ["agent-local"]);
    await until(() => s.bound.length === 1, "bound");
    const patch = writes(h).find((c: any) => c.path === "/agents/agent-local");
    expect(patch.options).toEqual({ method: "PATCH", body: { expectedRevision: 7, knowloomKbs: ["prior-kb", kbId] } });
    expect(writes(h).findIndex((c: any) => c.path === "/agents/agent-local")).toBeLessThan(writes(h).findIndex((c: any) => c.path.endsWith("/bindings")));
    await until(() => bar(h).getAttribute("aria-valuenow") === "100", "100%");
    expect(text(h)).toContain("已关联到 Reader");
    expect(text(h)).toContain("已收录 37 篇，未收录 2 项");
    expect(text(h)).toContain("表格暂不支持");
    h.button("去对话试问").click(); await flush();
    expect(h.navigations).toEqual(["#channels/sessions?agent=agent-local"]);
    h.dispose();
  });

  test("without Agents the success view is 100 at once; a revision conflict re-reads the Agent", async () => {
    const plain = server();
    plain.s.script = [view({ state: "succeeded", percent: 95, kbId, kbRef: kbId, report: { included: 3, omitted: [], skipped: [] } })];
    const a = await started(plain);
    await until(() => bar(a.h).getAttribute("aria-valuenow") === "100", "100 without agents");
    expect(writes(a.h).some((c: any) => c.path.startsWith("/agents"))).toBe(false);
    a.h.dispose();
    const conflict = server();
    conflict.s.script = [view({ state: "succeeded", percent: 95, kbId, kbRef: kbId, agentIds: ["agent-local"], report: { included: 1, omitted: [], skipped: [] } })];
    let first = true;
    const original = conflict.handler;
    const t = await setup({ ...conflict, handler: async (path: string, options?: any) => { if (path === "/agents/agent-local" && options?.method === "PATCH" && first) { first = false; conflict.s.agent.revision = 9; throw { status: 409, code: "revision_conflict", message: "x" }; } return original(path, options); } });
    t.h.button("新建知识库").click(); await flush();
    t.h.input("kb-create-links", "https://alidocs.dingtalk.com/i/nodes/abc"); t.h.button("解析").click(); await flush(); t.h.button("下一步").click(); await flush();
    const box = t.h.byId("kb-create-agent-agent-local"); box.checked = true; box.dispatch("change"); t.h.button("创建").click(); await flush();
    await until(() => conflict.s.bound.length === 1, "bound after conflict");
    const patches = writes(t.h).filter((c: any) => c.path === "/agents/agent-local");
    expect(patches.map((c: any) => c.options.body.expectedRevision)).toEqual([7, 9]);
    t.h.dispose();
  });

  test("failure is red with phase and reason, retry resumes; cancel asks first; stalled is stated", async () => {
    const srv = server();
    srv.s.script = [view({ state: "failed", percent: 40, error: { code: "build_failed", phase: "build" }, phases: phases({ build: { state: "failed" } }) })];
    const { h, s } = await started(srv);
    await until(() => body(h).querySelector(".vk-fail") !== null, "failure");
    expect(text(h)).toContain("创建失败：建立索引阶段，索引构建失败。");
    expect(bar(h).className).toContain("vk-bar-failed");
    s.script = [view({ state: "building", percent: 40, stalled: true, phases: phases({ build: { state: "active", done: 1, total: 4 } }) })];
    h.button("重试").click();
    await until(() => text(h).includes("KnowLoom 暂无响应，仍在等待"), "stalled");
    expect(writes(h).some((c: any) => c.path.endsWith("/retry"))).toBe(true);
    // cancel: declining does nothing, confirming posts
    h.button("取消").click(); await flush();
    h.button("继续创建").click(); await flush();
    expect(writes(h).some((c: any) => c.path.endsWith("/cancel"))).toBe(false);
    h.button("取消").click(); await flush();
    h.button("取消创建").click();
    await until(() => writes(h).some((c: any) => c.path.endsWith("/cancel")), "cancel");
    await until(() => text(h).includes("任务已取消"), "cancelled view");
    h.dispose();
  });

  test("a failed append cannot offer deletion of its existing knowledge base", async () => {
    const srv = server();
    srv.s.script = [view({ state: "failed", kbId: kb.kb_id, error: { code: "build_failed", phase: "build" } })];
    const { h } = await started(srv);
    await until(() => body(h).querySelector(".vk-fail") !== null, "failure");
    expect(text(h)).not.toContain("删除失败的知识库");
    expect(text(h)).toContain("重试");
    h.dispose();
  });

  test("a failed job still shows what did not land: the skip list, its reason and the permission hint", async () => {
    const srv = server();
    srv.s.script = [view({ state: "failed", percent: 30, error: { code: "nothing_to_import", phase: "collect" },
      report: { included: 0, omitted: [], skipped: [{ path: "PPU 运维工具使用指导书", reason: "no_permission" }] },
      phases: phases({ collect: { state: "failed", done: 1, total: 1, skipped: 1 } }) })];
    const { h } = await started(srv);
    await until(() => body(h).querySelector(".vk-fail") !== null, "failure");
    expect(text(h)).toContain("创建失败：读取钉钉文档阶段，没有可收录的文档");
    expect(text(h)).toContain("跳过 1 项");
    expect(text(h)).toContain("未收录 1 项");
    expect(text(h)).toContain("PPU 运维工具使用指导书 · 无权限");
    expect(text(h)).toContain("1 项因无权限被跳过");
    h.dispose();
  });

  test("polling stops when the drawer closes", async () => {
    const srv = server();
    srv.s.script = [view({ state: "building", percent: 30, phases: phases({ build: { state: "active" } }) })];
    const { h } = await started(srv);
    await until(() => bar(h).getAttribute("aria-valuenow") === "30", "30");
    h.button("关闭").click(); await flush();
    expect(body(h).querySelector(".vl-drawer")).toBeNull();
    const reads = () => h.calls.filter((c: any) => c.path === J + "/job-1").length;
    const before = reads(); await Bun.sleep(80);
    expect(reads()).toBe(before);
    h.dispose();
  });
});

describe("list rows and resume", () => {
  test("in-flight jobs become rows with 创建中 x% and a mini bar; failed and awaiting rows; succeeded dedupe", async () => {
    const jobs = [
      view({ jobId: "j-run", name: "进行中", state: "building", percent: 40, phases: phases({ build: { state: "active", done: 1, total: 2 } }) }),
      view({ jobId: "j-fail", name: "失败的", state: "failed", percent: 20, error: { code: "build_failed", phase: "build" } }),
      view({ jobId: "j-up", name: "没传完", sourceKind: "upload", state: "awaiting_upload", files: [{ fileId: "f", relPath: "a.md", size: 3, received: 0 }] }),
      view({ jobId: "j-ok", name: "已完成", state: "succeeded", percent: 95, kbId, kbRef: kbId, report: { included: 1, omitted: [], skipped: [] } }),
    ];
    const { h } = await setup(server({ jobs }));
    const rows = h.page.node.querySelectorAll("tr").filter((r: any) => r.dataset.rowId !== undefined);
    const status = (id: string) => rows.find((r: any) => r.dataset.rowId === "job:" + id)?.textContent as string;
    expect(status("j-run")).toContain("创建中 40%");
    expect(rows.find((r: any) => r.dataset.rowId === "job:j-run").querySelector(".vk-mini-fill").style.width).toBe("40%");
    expect(status("j-fail")).toContain("创建失败");
    expect(status("j-up")).toContain("上传未完成");
    expect(rows.find((r: any) => r.dataset.rowId === "job:j-ok")).toBeUndefined();
    expect(rows.find((r: any) => r.dataset.rowId === "kb:" + kbId)).toBeTruthy();
    rows.find((r: any) => r.dataset.rowId === "job:j-run").click(); await flush();
    expect(bar(h).getAttribute("aria-valuenow")).toBe("40");
    h.dispose();
  });

  test("a reloaded awaiting_upload job asks for the same files and resumes from received", async () => {
    const data = new Uint8Array(MiB + 100).map((_, i) => i % 200);
    const job = view({ jobId: "j-up", name: "没传完", sourceKind: "upload", state: "awaiting_upload", agentIds: [], files: [{ fileId: "file-0", relPath: "d/big.pdf", size: data.length, received: MiB }, { fileId: "file-1", relPath: "d/s.md", size: 2, received: 0 }] });
    const srv = server({ jobs: [job] }); srv.s.received.set("file-0", MiB);
    const { h, s } = await setup(srv);
    h.page.node.querySelectorAll("tr").find((r: any) => r.dataset.rowId === "job:j-up").click(); await flush();
    expect(text(h)).toContain("上传未完成");
    expect(h.button("重新选择文件继续")).toBeTruthy();
    expect(h.button("取消")).toBeTruthy();
    pick(h, "kb-resume-files", [blob("big.pdf", data, "d/big.pdf")]); await flush();
    expect(text(h)).toContain("还缺少 1 个文件");
    expect(s.puts).toHaveLength(0);
    pick(h, "kb-resume-files", [blob("s.md", "hi", "d/s.md")]);
    await until(() => s.jobs[0].state === "queued", "resumed and started");
    expect(s.puts.filter(p => p.fileId === "file-0").map(p => p.offset)).toEqual([MiB]);
    expect(s.puts.find(p => p.fileId === "file-0")!.bytes.length).toBe(100);
    h.dispose();
  });

  test("a succeeded job that still owes its Agent association is completed when opened", async () => {
    const job = view({ jobId: "j-bind", name: "待关联", state: "succeeded", percent: 95, kbId, kbRef: kbId, agentIds: ["agent-local"], report: { included: 2, omitted: [], skipped: [] } });
    const { h, s } = await setup(server({ jobs: [job] }));
    const row = h.page.node.querySelectorAll("tr").find((r: any) => r.dataset.rowId === "job:j-bind");
    expect(row.textContent).toContain("待关联 Agent");
    row.click();
    await until(() => s.bound.length === 1, "bound on open");
    await until(() => bar(h).getAttribute("aria-valuenow") === "100", "100");
    h.dispose();
  });
});
