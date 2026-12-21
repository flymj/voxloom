import { expect, test } from "bun:test";
import { ApiError } from "../../src/admin/console/client/core/errors.ts";
import { createHash } from "node:crypto";
import { commandId, parseReview, parseStage, safeOriginalURL } from "../../src/admin/console/client/features/managed-knowledge/model.ts";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";
import { MAX_KNOWLEDGE_SOURCE_URL_LENGTH, normalizeKnowledgeSourceUrl } from "../../src/config/settings.ts";

// Wire fixtures follow K managed_control._dto / _job_view (not the legacy catalog).
const P = "/knowledge/manage", uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const kbId = "kb_" + "a".repeat(32), otherId = "kb_" + "b".repeat(32), stageId = uuid(1), docId = uuid(2), versionId = uuid(3), sourceId = uuid(4), candidateId = uuid(5), jobId = "job_" + "a".repeat(32);
const digest = "a".repeat(64), time = "2026-09-28T00:00:00Z";
const kb = { kb_id: kbId, name: "Personal handbook", recipe: "minimal_fts", created_at: time, revision: 0, eligibility_generation: 0 };
const version = { version_id: versionId, document_id: docId, source_id: sourceId, revision: 1, created_at: time, filename: "notes.md", mime_type: "text/markdown", original_url: "https://example.org/notes", sha256: digest, size_bytes: 3 };
const document = { document_id: docId, version, source_ids: [sourceId], eligible: true, revoked: false };
const candidate = { schema_version: 1, owner_id: uuid(9), kb_id: kbId, candidate_id: candidateId, command_id: uuid(8), input_revision: 1, eligibility_generation: 0, input_manifest_hash: digest, build_id: "build-fixture", release_manifest_checksum: digest, status: "ready", document_ids: [docId], omissions: [], omissions_digest: null };
const job = { job_id: jobId, kb_id: kbId, kind: "buildup", state: "queued", request: { kind: "buildup", recipe: "minimal_fts", sources: [], force: false, replace_existing: false, managedBuild: { schema_version: "knowloom.managed-build.v1", command_id: uuid(8), input_revision: 1, eligibility_generation: 0 } }, stage: "queued", progress_current: 0, progress_total: 1, created_at: time, updated_at: time, started_at: null, finished_at: null, retry_of: null, result_build_id: null, cancel_requested: false, error_code: null, error_message: null };
const agent = { agentId: "agent-local", displayName: "Reader", revision: 7, kind: "local", enabled: true, knowloomKbs: ["prior-kb"] };
const features = ["kb.create", "kb.list", "kb.get", "kb.delete", "documents.list", "documents.get", "documents.history", "originals.download", "uploads.create", "uploads.begin", "uploads.chunk", "uploads.seal", "uploads.inspect", "uploads.import", "uploads.abort", "builds.submit", "jobs.list", "jobs.get", "jobs.events", "jobs.cancel", "jobs.retry", "candidates.list", "candidates.get", "publication.get", "publication.activate", "sources.disable", "documents.revoke"];
function fixture() {
  let revision = 0, state = "open", active = false, revoked = false, deleted = false;
  let currentJob: any = null, uploaded: any[] = [], entries: any[] = [], importRecovery: any = null, importReceipt: any = null;
  const stage = () => ({ stage_id: stageId, kb_id: kbId, state, uploads: uploaded, entries, omissions_digest: entries.some(e => e.outcome === "unsupported") ? digest : null, import_recovery: importRecovery, import_receipt: importReceipt });
  const publication = () => ({ kb_id: kbId, publication_revision: active ? 1 : 0, candidate_id: active ? candidateId : null, build_id: active ? candidate.build_id : null, activated_candidate_ids: active ? [candidateId] : [] });
  const handler = async (path: string, options?: any): Promise<any> => {
    const body = options?.body;
    if (path === P + "/capabilities") return { schema_version: "knowloom.managed-capabilities.v1", features };
    if (path === P + "/kbs") return options?.method === "POST" ? kb : { kbs: deleted ? [] : [kb, { ...kb, kb_id: otherId, name: "Other" }] };
    if (path === P + "/kbs/" + kbId + "/deletion-impact") return { agents: [{ agentId: "reader", displayName: "文档助手", revision: 1 }], shareCount: 2, groupCount: 1, discoverable: true, token: "d".repeat(64) };
    if (path === P + "/kbs/" + kbId + "?impact=" + "d".repeat(64) && options?.method === "DELETE") { deleted = true; return { kb_id: kbId, deleted: true }; }
    if (path === P + "/kbs/" + kbId) return { ...kb, revision };
    if (path === P + "/kbs/" + otherId) return { ...kb, kb_id: otherId, name: "Other" };
    if (path === P + "/uploads") return stage();
    if (path === P + "/uploads/" + stageId) return stage();
    if (path.endsWith("/begin")) { const view = { upload_id: uuid(20 + uploaded.length), ...body, offset: 0 }; uploaded.push(view); return view; }
    if (path.includes("/chunks/")) { const i = uploaded.findIndex(u => path.endsWith(u.upload_id)); uploaded[i] = { ...uploaded[i], offset: body.offset + Buffer.from(body.content_base64, "base64").length }; return uploaded[i]; }
    if (path.endsWith("/seal")) { state = "sealed"; entries = uploaded.map(u => ({ entry_id: uuid(30), upload_id: u.upload_id, archive_path: null, filename: u.filename, outcome: "accepted", reason: null, size_bytes: u.size_bytes, sha256: u.sha256, mime_type: "text/markdown" })); return stage(); }
    if (path.endsWith("/import")) {
      importRecovery ??= { command_id: body.command_id, expected_revision: body.expected_revision };
      if (importReceipt) return importReceipt;
      revision++; state = "imported";
      return importReceipt = { stage_id: stageId, kb_id: kbId, command_id: body.command_id, commit_command_id: uuid(40), revision, eligibility_generation: 0, documents: entries.filter(e => e.outcome === "accepted").map(e => ({ entry_id: e.entry_id, upload_id: e.upload_id, archive_path: e.archive_path, filename: e.filename, document_id: docId, version_id: versionId, source_id: sourceId })), omissions_digest: stage().omissions_digest };
    }
    if (path.endsWith("/abort")) { state = "aborted"; return stage(); }
    if (path.endsWith("/documents")) return { documents: revision && !revoked ? [document] : [] };
    if (path.endsWith("/documents/" + docId)) return { ...document, revoked, eligible: !revoked };
    if (path.endsWith("/history")) return { versions: [version] };
    if (path.includes("/originals/")) throw new Error("Originals must not use JSON request port");
    if (path.endsWith("/revoke") || path.endsWith("/disable")) { revoked = true; revision++; return { kb_id: kbId, command_id: body.command_id, revision, eligibility_generation: 1, document_ids: [docId], version_ids: [], source_ids: [sourceId] }; }
    if (path.endsWith("/builds")) { currentJob = { ...job, request: { ...job.request, managedBuild: { ...job.request.managedBuild, ...body } } }; return { job: currentJob }; }
    if (path.endsWith("/jobs")) return { jobs: currentJob ? [currentJob] : [], has_more: false };
    if (path === P + "/jobs/" + jobId) return { job: currentJob ?? job };
    if (path.includes("/events?")) return { events: path.includes("after=0&") ? [{ event_id: 1, job_id: jobId, kind: "submitted", stage: "queued", message: "Job accepted", progress_current: 0, progress_total: 1, created_at: time }] : [], next_cursor: 1, has_more: false };
    if (path.endsWith("/cancel")) { currentJob = { ...currentJob, state: "cancelled", cancel_requested: true }; return { job: currentJob }; }
    if (path.endsWith("/retry")) { currentJob = { ...job, retry_of: jobId, request: { ...job.request, managedBuild: { ...job.request.managedBuild, command_id: body.command_id } } }; return { job: currentJob }; }
    if (path.endsWith("/candidates")) return { candidates: revision ? [candidate] : [] };
    if (path.endsWith("/candidates/" + candidateId)) return { candidate, omissions: [], omissions_digest: null, stale: false };
    if (path.endsWith("/publication")) return publication();
    if (path.endsWith("/activate")) { active = true; return publication(); }
    if (path === "/agents") return [agent, { ...agent, agentId: "remote", kind: "qca" }];
    if (path === "/agents/agent-local") return { ...agent, knowloomKbs: body.knowloomKbs, revision: 8 };
    if (path === "/knowloom/kbs") return { markdown: "", kbs: [{ kbId, name: kb.name, path: "/fixture", state: "ready", queryable: active, docs: 1, recipe: "minimal_fts" }] };
    throw new Error("Unexpected fixture route: " + path);
  };
  return { handler, stage, setRevision(n: number) { revision = n; }, setJob(j: any) { currentJob = j; }, setStage(s: string, u: any[] = [], e: any[] = []) { state = s; uploaded = u; entries = e; }, setImportMetadata(recovery: unknown, receipt: unknown = null) { importRecovery = recovery; importReceipt = receipt; }, setActive() { active = true; }, revoke() { revoked = true; } };
}
async function setup(handler = fixture().handler, operator = false) {
  expect(await Bun.file(new URL("../../src/admin/console/client/features/managed-knowledge/index.ts", import.meta.url)).exists()).toBe(true);
  const h = await featureHarness("./features/managed-knowledge/index.ts", "createManagedKnowledgePage", handler, operator);
  // Only the current build step's controls are visible. Tests that are not about step visibility reach a control
  // by walking the stepper (a click on a step shows its controls), and the create form lives in a drawer.
  const base = h.button;
  h.button = (text: string) => {
    try { return base(text); } catch (error) {
      for (const step of h.page.node.querySelectorAll(".vl-step")) { step.click(); try { return base(text); } catch { /* next step */ } }
      throw error;
    }
  };
  const input = h.input;
  h.input = (id: string, value: string, event?: string) => {
    if (id === "managed-create-name" && !h.document.getElementById(id)) {
      base("新建空知识库").click();
    }
    return input(id, value, event);
  };
  return h;
}
type Harness = Awaited<ReturnType<typeof setup>>;
async function choose(h: Harness, id = kbId) { h.page.node.querySelectorAll("tr").find((row: any) => row.dataset.rowId === "kb:" + id).click(); await flush(); }
const selectedKb = (h: Harness) => (h.page.node.querySelectorAll("tr").find((row: any) => row.getAttribute("aria-selected") === "true")?.dataset.rowId ?? "").replace(/^kb:/, "");
async function confirm(h: Harness, label: string) { h.button(label).click(); await flush(); h.button("确认操作").click(); await flush(); }
function files(h: Harness, values: any[]) { const node: any = h.byId("managed-files"); node.files = values; node.dispatch("change"); }
const file = (name = "notes.md", text = "abc") => ({ name, size: text.length, arrayBuffer: async () => { const buffer = new ArrayBuffer(text.length); new Uint8Array(buffer).set(new TextEncoder().encode(text)); return buffer; } });
const writes = (h: Harness) => h.calls.filter(c => c.options?.method && c.options.method !== "GET");

test("managed page is lazy, personal-only, and unavailable is not an empty catalog", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); expect(selectedKb(h)).toBe(""); expect(h.calls.every(c => c.path === "/api/auth/v1/knowledge-shares/offers" || c.path === P + "/capabilities" || c.path === P + "/kbs" || c.path.startsWith("/knowledge/s") || c.path === "/knowledge/visible" || c.path === "/agents" || c.path === "/knowledge/create-jobs")).toBe(true); h.dispose();
  const op = await setup(undefined, true); await op.page.refresh(); expect(op.calls).toHaveLength(0); expect(op.page.node.textContent).toContain("个人账号"); op.dispose();
  const bad = await setup(async () => { throw { status: 503, message: "SECRET" }; }); await bad.page.refresh(); expect(bad.page.node.textContent).toContain("不可用"); expect(bad.page.node.textContent).not.toContain("暂无知识库"); expect(bad.page.node.textContent).not.toContain("SECRET"); bad.dispose();
});

test("full explicit create upload seal import durable job review activate and Agent association", async () => {
  const f = fixture(), h = await setup(f.handler); await h.page.refresh(); h.input("managed-create-name", "My KB"); h.button("创建知识库").click(); await flush();
  expect(writes(h)[0]?.options.body).toMatchObject({ name: "My KB" }); expect(writes(h)[0]?.options.body.command_id).toMatch(/^[0-9a-f-]{36}$/);
  await confirm(h, "创建上传暂存"); files(h, [file()]); h.button("上传所选文件").click(); await flush(); expect(h.page.node.textContent).toContain("3 / 3");
  expect(writes(h).some(c => c.path.endsWith("/import") || c.path.endsWith("/builds"))).toBe(false);
  await confirm(h, "封存并检查"); expect(h.page.node.textContent).toContain("accepted"); await confirm(h, "确认导入文档");
  expect(h.page.node.textContent).toContain("notes.md"); await confirm(h, "提交构建任务"); expect(h.page.node.textContent).toContain(jobId); expect(h.page.isBusy()).toBe(false);
  expect(writes(h).some(c => c.path.endsWith("/activate") || c.path.startsWith("/agents"))).toBe(false);
  h.button("审阅候选 " + candidateId).click(); await flush(); await confirm(h, "激活此候选");
  expect(writes(h).find(c => c.path.endsWith("/activate"))?.options.body).toEqual({ candidate_id: candidateId, expected_publication_revision: 0, expected_input_revision: 1, expected_eligibility_generation: 0 });
  h.button("读取可关联 Agent").click(); await flush(); expect(h.byId("managed-agent").value).toBe(""); h.input("managed-agent", agent.agentId, "change"); await confirm(h, "关联所选 Agent");
  expect(writes(h).at(-1)).toEqual({ path: "/agents/agent-local", options: { method: "PATCH", body: { expectedRevision: 7, knowloomKbs: ["prior-kb", kbId] } } });
  expect(h.page.node.textContent).toContain("已关联"); h.dispose();
});

test("unknown mutation retry preserves immutable command and body, discard warns", async () => {
  const f = fixture(); let attempts = 0;
  const h = await setup(async (path, options) => { if (path === P + "/kbs" && options?.method === "POST" && ++attempts === 1) throw { status: 503 }; return f.handler(path, options); }); await h.page.refresh(); h.input("managed-create-name", "Original"); h.button("创建知识库").click(); await flush();
  expect(h.page.node.textContent).toContain("结果未知"); h.input("managed-create-name", "Changed"); h.button("创建知识库").click(); await flush(); expect(attempts).toBe(1);
  h.button("重试原操作").click(); await flush(); expect(writes(h)).toHaveLength(2); expect(writes(h)[1]?.options.body).toEqual(writes(h)[0]?.options.body); h.dispose();
  const unknown = await setup(async (path, options) => { if (options?.method) throw { status: 503 }; return f.handler(path, options); }); await unknown.page.refresh(); unknown.input("managed-create-name", "Unknown"); unknown.button("创建知识库").click(); await flush(); const leaving = unknown.page.beforeLeave(); await flush(); expect(unknown.document.body.textContent).toContain("可能已在服务端完成"); unknown.button("放弃并离开").click(); expect(await leaving).toBe(true); unknown.dispose();
});

test("import omissions require exact acknowledgement; stale stage cannot silently rebase", async () => {
  const f = fixture(); const accepted = { entry_id: uuid(31), upload_id: uuid(20), archive_path: "notes.md", filename: "notes.md", outcome: "accepted", reason: null, size_bytes: 3, sha256: digest, mime_type: "text/markdown" };
  let importAttempts = 0;
  const h = await setup(async (path, options) => { if (path.endsWith("/seal")) { f.setStage("sealed", [], [accepted, { ...accepted, entry_id: uuid(32), filename: "skip.exe", outcome: "unsupported", reason: "unsupported_extension", sha256: null, mime_type: null }]); return f.stage(); } if (path.endsWith("/import")) { importAttempts++; throw { status: 409 }; } return f.handler(path, options); }); await h.page.refresh(); await choose(h); await confirm(h, "创建上传暂存"); await confirm(h, "封存并检查");
  expect(h.page.node.textContent).toContain("skip.exe"); expect(h.button("确认导入文档").disabled).toBe(true);
  const ack = h.byId("managed-import-ack"); ack.checked = true; ack.dispatch("change"); await confirm(h, "确认导入文档"); expect(writes(h).at(-1)?.options.body.acknowledged_omissions_digest).toBe(digest);
  f.setRevision(2); await h.page.refresh(); expect(selectedKb(h)).toBe(kbId); expect(h.page.node.textContent).toContain("重新暂存"); expect(importAttempts).toBe(1); expect(h.button("确认导入文档").disabled).toBe(true); h.dispose();
});

test("pause aborts only client; inspect then choose identical file resumes acknowledged offset", async () => {
  const f = fixture(), late = deferred<any>(); let chunks = 0;
  const h = await setup(async (path, options) => { if (path.includes("/chunks/") && ++chunks === 1) { const result = await f.handler(path, options); late.resolve(result); return new Promise(() => {}); } return f.handler(path, options); }); await h.page.refresh(); await choose(h); await confirm(h, "创建上传暂存"); files(h, [file()]); h.button("上传所选文件").click(); await flush();
  expect(h.page.isBusy()).toBe(true); h.button("暂停上传").click(); await flush(); expect(h.page.isBusy()).toBe(false); expect(writes(h).some(c => c.path.endsWith("/abort"))).toBe(false);
  h.button("检查上传进度").click(); await flush(); h.button("继续上传").click(); await flush(); expect(h.page.node.textContent).toContain("3 / 3"); expect(chunks).toBe(1); h.dispose();
});

test("jobs cancel retry are explicit and active build conflict does not replace selected KB", async () => {
  const f = fixture(); f.setRevision(1); f.setJob(job);
  const h = await setup(async (path, options) => { if (path.endsWith("/builds")) throw { status: 409 }; return f.handler(path, options); }); await h.page.refresh(); await choose(h); h.button("查看任务 " + jobId).click(); await flush(); expect(h.page.isBusy()).toBe(false);
  await confirm(h, "取消构建任务"); expect(writes(h).at(-1)?.options.body).toEqual({}); await confirm(h, "重试构建任务"); expect(writes(h).at(-1)?.options.body.command_id).toMatch(/^[0-9a-f-]{36}$/);
  await confirm(h, "提交构建任务"); expect(h.page.node.textContent).toContain("冲突"); expect(selectedKb(h)).toBe(kbId); h.dispose();
});

test("late KB, job and account responses cannot restore private content", async () => {
  const f = fixture(), late = deferred<any>(), lateJob = deferred<any>();
  const h = await setup(async (path, options) => path === P + "/kbs/" + otherId ? late.promise : path === P + "/jobs/" + jobId ? lateJob.promise : f.handler(path, options)); f.setJob(job); await h.page.refresh(); await choose(h); h.button("查看任务 " + jobId).click(); await flush(); await choose(h, otherId); await choose(h); late.resolve({ ...kb, kb_id: otherId, name: "PRIVATE LATE" }); lateJob.resolve({ job: { ...job, error_message: "PRIVATE JOB" } }); await flush(); expect(h.page.node.textContent).not.toContain("PRIVATE");
  const old = h.page.node; h.dispose(); expect(old.textContent).toBe(""); expect(writes(h)).toHaveLength(0);
});

test("history is metadata-only after revocation; originals never masquerade as JSON downloads", async () => {
  const f = fixture(); f.setRevision(1); const h = await setup(f.handler); await h.page.refresh(); await choose(h); h.button("历史 notes.md").click(); await flush(); expect(h.page.node.textContent).toContain(version.sha256); expect(h.button("下载原件 notes.md").disabled).toBe(false);
  await confirm(h, "撤销文档 notes.md"); expect(h.page.node.textContent).toContain("已撤销"); expect(h.page.node.textContent).toContain("成功 0 · 待处理 0 · 失败 0 · 不可用 1"); h.button("历史 notes.md").click(); await flush(); expect(h.page.node.textContent).toContain("禁止读取正文"); expect(h.calls.some(c => c.path.includes("/originals/"))).toBe(false); h.dispose();
});

test("upload listing is capability-gated; absent capability supports explicit stage ID recovery", async () => {
  const f = fixture(); const h = await setup(f.handler); await h.page.refresh(); await choose(h); expect(h.calls.some(c => c.path.includes("/uploads?"))).toBe(false); h.input("managed-recover-stage", stageId); h.button("恢复暂存").click(); await flush(); expect(h.page.node.textContent).toContain(stageId); h.dispose();
  const listed = await setup(async (path, options) => path === P + "/capabilities" ? { schema_version: "knowloom.managed-capabilities.v1", features: [...features, "uploads.list"] } : path.includes("/uploads?") ? { stages: [{ stage_id: stageId, kb_id: kbId, state: "open", upload_count: 1, entry_count: 0, omissions_digest: null }], next_cursor: null } : f.handler(path, options)); await listed.page.refresh(); await choose(listed); expect(listed.page.node.textContent).toContain(stageId); expect(listed.calls.some(c => c.path === P + "/kbs/" + kbId + "/uploads?limit=25&state=active")).toBe(true); listed.dispose();
});

test("review conflict requires fresh explicit review and refuses unusable candidate", async () => {
  const f = fixture(); f.setRevision(1); let conflicts = 0, unusable = false;
  const h = await setup(async (path, options) => { if (path.endsWith("/activate")) { conflicts++; throw { status: 409 }; } if (path.endsWith("/candidates/" + candidateId)) return { candidate: unusable ? { ...candidate, status: "unusable", build_id: null } : candidate, omissions: [], omissions_digest: null, stale: false }; return f.handler(path, options); }); await h.page.refresh(); await choose(h); h.button("审阅候选 " + candidateId).click(); await flush(); await confirm(h, "激活此候选"); expect(h.button("激活此候选").disabled).toBe(true); await h.page.refresh(); expect(h.button("激活此候选").disabled).toBe(true); expect(conflicts).toBe(1); unusable = true; h.button("重新审阅候选").click(); await flush(); expect(h.button("激活此候选").disabled).toBe(true); h.dispose();
});

test("binary original download uses scoped byte port, validates content hash, and revokes Blob URLs", async () => {
  const f = fixture(); f.setRevision(1); const sha = createHash("sha256").update("abc").digest("hex");
  const created: string[] = [], revoked: string[] = []; const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { const id: `blob:${string}` = `blob:fixture-${created.length}`; created.push(id); return id; }; URL.revokeObjectURL = id => { revoked.push(id); };
  let h: Harness | undefined;
  try {
    h = await setup(async (path, options) => {
      if (path.endsWith("/documents/" + docId)) return { ...document, version: { ...version, sha256: sha } };
      if (path.endsWith("/history")) return { versions: [{ ...version, sha256: sha }] };
      if (path.includes("/originals/")) { expect(options.responseType).toBe("bytes"); expect(options.signal).toBeInstanceOf(AbortSignal); return { bytes: new TextEncoder().encode("abc"), contentType: "application/octet-stream" }; }
      return f.handler(path, options);
    }); await h.page.refresh(); await choose(h); h.button("历史 notes.md").click(); await flush(); h.button("下载原件 notes.md").click(); await flush();
    expect(created).toHaveLength(1); expect(h.page.node.querySelectorAll("a").some((n: any) => n.download === "notes.md" && n.href === created[0])).toBe(true);
    h.button("关闭原件下载").click(); expect(revoked).toEqual(created); h.button("下载原件 notes.md").click(); await flush(); h.dispose(); expect(revoked).toEqual(created);
  } finally { h?.dispose(); URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test("late original bytes after document switch and read denial never create a download", async () => {
  const f = fixture(); f.setRevision(1); const pending = deferred<any>(); let denied = false;
  const h = await setup(async (path, options) => { if (path.includes("/originals/")) { if (denied) throw { status: 403 }; return pending.promise; } return f.handler(path, options); }); await h.page.refresh(); await choose(h); h.button("历史 notes.md").click(); await flush(); h.button("下载原件 notes.md").click(); await flush();
  h.button("历史 notes.md").click(); await flush(); pending.resolve({ bytes: new Uint8Array(3), contentType: "application/octet-stream" }); await flush(); expect(h.page.node.querySelectorAll("a").some((n: any) => n.download)).toBe(false);
  denied = true; h.button("下载原件 notes.md").click(); await flush(); expect(h.page.node.textContent).toContain("访问被拒绝"); expect(h.page.node.querySelectorAll("a").some((n: any) => n.download)).toBe(false); h.dispose();
});

test("retry selects the newly allocated durable job instead of treating its identity change as stale", async () => {
  const f = fixture(); f.setRevision(1); f.setJob({ ...job, state: "interrupted" }); const newId = "job_" + "c".repeat(32);
  const h = await setup(async (path, options) => {
    if (path.endsWith("/retry")) { const next = { ...job, job_id: newId, retry_of: jobId, request: { ...job.request, managedBuild: { ...job.request.managedBuild, command_id: options.body.command_id } } }; f.setJob(next); return { job: next }; }
    if (path === P + "/jobs/" + newId) return { job: { ...job, job_id: newId, retry_of: jobId } };
    if (path.includes(newId + "/events")) return { events: [], next_cursor: 0, has_more: false };
    return f.handler(path, options);
  }); await h.page.refresh(); await choose(h); h.button("查看任务 " + jobId).click(); await flush(); await confirm(h, "重试构建任务"); expect(h.page.node.textContent).toContain(newId); expect(h.page.node.textContent).not.toContain("结果未知"); expect(h.page.isDirty()).toBe(false); h.dispose();
});

test("recovered uploads require explicit inspection and SHA verification with the original command", async () => {
  const f = fixture(), sha = createHash("sha256").update("abc").digest("hex"), upload = { upload_id: uuid(20), command_id: uuid(50), filename: "notes.md", size_bytes: 3, offset: 1, sha256: sha }; f.setStage("open", [upload]);
  const h = await setup(f.handler); await h.page.refresh(); await choose(h); h.input("managed-recover-stage", stageId); h.button("恢复暂存").click(); await flush(); files(h, [file("notes.md", "xyz")]); h.button("检查上传进度").click(); await flush(); h.button("继续上传").click(); await flush(); expect(writes(h)).toHaveLength(0);
  files(h, [file()]); h.button("检查上传进度").click(); await flush(); h.button("继续上传").click(); await flush(); expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.options.body.offset).toBe(1); expect(writes(h)[0]?.path).toContain("/chunks/" + upload.upload_id); h.dispose();
});

test("old file reads after pause and replacement cannot begin an upload", async () => {
  const f = fixture(), buffer = deferred<ArrayBuffer>(); const h = await setup(f.handler); await h.page.refresh(); await choose(h); await confirm(h, "创建上传暂存");
  files(h, [{ name: "notes.md", size: 3, arrayBuffer: () => buffer.promise }]); h.button("上传所选文件").click(); await flush(); h.button("暂停上传").click(); files(h, [file()]); buffer.resolve(await file().arrayBuffer()); await flush(); expect(writes(h).some(c => c.path.endsWith("/begin"))).toBe(false);
  h.button("检查上传进度").click(); await flush(); h.button("继续上传").click(); await flush(); expect(writes(h).filter(c => c.path.endsWith("/begin"))).toHaveLength(1); h.dispose();
});

test("candidate omissions are exactly acknowledged and inconsistent review DTOs fail closed", async () => {
  const omission = { document_id: uuid(61), version_id: uuid(62), filename: "bad.pdf", reason: "conversion_failed" }, partial = { ...candidate, omissions: [omission], omissions_digest: digest };
  const f = fixture(); f.setRevision(1); const h = await setup(async (path, options) => path.endsWith("/candidates/" + candidateId) ? { candidate: partial, omissions: [omission], omissions_digest: digest, stale: false } : f.handler(path, options)); await h.page.refresh(); await choose(h); h.button("审阅候选 " + candidateId).click(); await flush(); expect(h.button("激活此候选").disabled).toBe(true); const ack = h.byId("managed-activation-ack"); ack.checked = true; ack.dispatch("change"); await confirm(h, "激活此候选"); expect(writes(h).at(-1)?.options.body.acknowledged_omissions_digest).toBe(digest); h.dispose();
  expect(() => parseReview({ candidate: partial, omissions: [], omissions_digest: null, stale: false }, kbId, candidateId)).toThrow();
});

const ledgerCommand = uuid(70);
const ledgerUpload = { upload_id: uuid(20), command_id: uuid(50), filename: "archive.zip", size_bytes: 3, sha256: digest, offset: 3 };
const ledgerEntry = { entry_id: uuid(30), upload_id: ledgerUpload.upload_id, archive_path: "notes.md", filename: "notes.md", outcome: "accepted", reason: null, size_bytes: 3, sha256: digest, mime_type: "text/markdown" };
const ledgerReceipt = { stage_id: stageId, kb_id: kbId, command_id: ledgerCommand, commit_command_id: uuid(40), revision: 1, eligibility_generation: 0, documents: [{ entry_id: ledgerEntry.entry_id, upload_id: ledgerUpload.upload_id, archive_path: ledgerEntry.archive_path, filename: ledgerEntry.filename, document_id: docId, version_id: versionId, source_id: sourceId }], omissions_digest: null };
async function recover(h: Harness, id = stageId) { h.input("managed-recover-stage", id); h.button("恢复暂存").click(); await flush(); }

test("ledger recovery restores immutable import payload without internal-ID inputs or automatic writes", async () => {
  const f = fixture(); f.setRevision(4); f.setStage("importing", [ledgerUpload], [ledgerEntry, { ...ledgerEntry, entry_id: uuid(31), archive_path: "skip.exe", filename: "skip.exe", outcome: "unsupported", reason: "unsupported_extension" }]); f.setImportMetadata({ command_id: ledgerCommand, expected_revision: 4 });
  const h = await setup(f.handler); await h.page.refresh(); await choose(h); await recover(h);
  expect(h.page.node.querySelector("#managed-recover-command")).toBeNull(); expect(h.page.node.querySelector("#managed-recover-revision")).toBeNull(); expect(writes(h)).toHaveLength(0);
  expect(h.page.node.textContent).toContain("skip.exe"); expect(h.page.node.textContent).toContain("固定输入修订 4");
  await confirm(h, "继续导入"); expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.options.body).toEqual({ command_id: ledgerCommand, expected_revision: 4, acknowledged_omissions_digest: digest }); expect(h.page.node.textContent).toContain("已导入 notes.md"); h.dispose();
});

for (const state of ["imported", "importing", "aborted"]) test("confirmed ledger receipt in " + state + " is displayed without repeating the import", async () => {
  const f = fixture(); f.setRevision(2); f.setStage(state, [ledgerUpload], [ledgerEntry]); f.setImportMetadata({ command_id: ledgerCommand, expected_revision: 0 }, ledgerReceipt);
  const h = await setup(f.handler); await h.page.refresh(); await choose(h); await recover(h); expect(h.page.node.textContent).toContain("已导入 notes.md"); expect(h.page.node.textContent).toContain(versionId); expect(h.page.node.textContent).toContain("导入回执"); expect(h.page.node.querySelectorAll("button").some((b: any) => ["继续导入", "确认导入文档"].includes(b.textContent))).toBe(false); expect(writes(h)).toHaveLength(0); h.dispose();
});

test("unreserved recovered stage permits first import only after explicit confirmation", async () => {
  const f = fixture(); f.setStage("sealed", [ledgerUpload], [ledgerEntry]);
  const h = await setup(f.handler); await h.page.refresh(); await choose(h); await recover(h); expect(writes(h)).toHaveLength(0); expect(h.page.node.querySelector("#managed-recover-command")).toBeNull(); await confirm(h, "确认导入文档"); expect(writes(h)).toHaveLength(1); expect(writes(h)[0]?.options.body.expected_revision).toBe(0); expect(writes(h)[0]?.options.body.command_id).toMatch(/^[0-9a-f-]{36}$/); h.dispose();
});

test("missing server recovery fields are unsupported, not an unreserved stage", async () => {
  const f = fixture(); f.setStage("sealed", [ledgerUpload], [ledgerEntry]);
  const h = await setup(async (path, options) => { const raw = await f.handler(path, options); if (path === P + "/uploads/" + stageId) { const { import_recovery: _r, import_receipt: _p, ...legacy } = raw; return legacy; } return raw; }); await h.page.refresh(); await choose(h); await recover(h); expect(h.page.node.textContent).toContain("服务恢复能力不足"); expect(h.page.node.querySelector("#managed-recover-command")).toBeNull(); expect(h.button("确认导入文档").disabled).toBe(true); expect(writes(h)).toHaveLength(0); h.dispose();
});

test("ledger-pinned source conflict never rebases after inspect or refresh", async () => {
  const f = fixture(); f.setRevision(7); f.setStage("importing", [ledgerUpload], [ledgerEntry]); f.setImportMetadata({ command_id: ledgerCommand, expected_revision: 4 });
  const h = await setup(async (path, options) => { if (path.endsWith("/import")) throw { status: 409 }; return f.handler(path, options); }); await h.page.refresh(); await choose(h); await recover(h); await confirm(h, "继续导入"); expect(writes(h)[0]?.options.body).toEqual({ command_id: ledgerCommand, expected_revision: 4 }); h.button("检查暂存").click(); await flush(); await h.page.refresh(); expect(h.button("继续导入").disabled).toBe(true); expect(h.page.node.textContent).toContain("重新暂存"); expect(writes(h)).toHaveLength(1); expect(selectedKb(h)).toBe(kbId); h.dispose();
});

test("ledger receipt resolves an unknown in-page import without a retry POST", async () => {
  const f = fixture(); const h = await setup(async (path, options) => { const raw = await f.handler(path, options); if (path.endsWith("/import")) throw { status: 503 }; return raw; }); await h.page.refresh(); await choose(h); await confirm(h, "创建上传暂存"); files(h, [file()]); h.button("上传所选文件").click(); await flush(); await confirm(h, "封存并检查"); await confirm(h, "确认导入文档"); expect(h.page.node.textContent).toContain("结果未知"); h.button("检查暂存").click(); await flush(); expect(h.page.node.textContent).toContain("已导入 notes.md"); expect(h.page.node.textContent).not.toContain("结果未知"); expect(h.page.isDirty()).toBe(false); expect(writes(h).filter(c => c.path.endsWith("/import"))).toHaveLength(1); h.dispose();
});

test("unknown import inspected before retry preserves the conflict fence on its original pin", async () => {
  const f = fixture(); let attempts = 0;
  const h = await setup(async (path, options) => {
    if (path.endsWith("/import")) { if (++attempts === 1) { const s = f.stage(); f.setStage("importing", s.uploads, s.entries); f.setImportMetadata({ command_id: options.body.command_id, expected_revision: options.body.expected_revision }); throw { status: 503 }; } throw { status: 409 }; }
    return f.handler(path, options);
  }); await h.page.refresh(); await choose(h); await confirm(h, "创建上传暂存"); files(h, [file()]); h.button("上传所选文件").click(); await flush(); await confirm(h, "封存并检查"); await confirm(h, "确认导入文档"); h.button("检查暂存").click(); await flush(); h.button("继续导入").click(); await flush();
  expect(attempts).toBe(2); expect(h.button("继续导入").disabled).toBe(true); const imports = writes(h).filter(c => c.path.endsWith("/import")); expect(imports[1]?.options.body).toEqual(imports[0]?.options.body); expect(h.page.node.textContent).toContain("重新暂存"); h.dispose();
});

test("pre-import stage inspection cannot overwrite the subsequently confirmed receipt", async () => {
  const f = fixture(), slow = deferred<any>(); f.setStage("importing", [ledgerUpload], [ledgerEntry]); f.setImportMetadata({ command_id: ledgerCommand, expected_revision: 0 }); const before = structuredClone(f.stage()); let inspections = 0;
  const h = await setup(async (path, options) => path === P + "/uploads/" + stageId && ++inspections === 2 ? slow.promise : f.handler(path, options)); await h.page.refresh(); await choose(h); await recover(h); h.button("检查暂存").click(); await flush(); await confirm(h, "继续导入"); slow.resolve(before); await flush();
  expect(h.page.node.textContent).toContain("导入回执"); expect(h.page.node.textContent).toContain("已导入 notes.md"); expect(h.page.node.querySelectorAll("button").some((b: any) => b.textContent === "继续导入")).toBe(false); expect(writes(h)).toHaveLength(1); h.dispose();
});

test("malformed or cross-stage recovery and receipt bindings fail closed", () => {
  const base = { stage_id: stageId, kb_id: kbId, state: "importing", uploads: [ledgerUpload], entries: [ledgerEntry], omissions_digest: null, import_recovery: { command_id: ledgerCommand, expected_revision: 0 }, import_receipt: ledgerReceipt };
  expect(parseStage(base, kbId, stageId)).toMatchObject({ import_recovery: base.import_recovery, import_receipt: ledgerReceipt });
  for (const recovery of [{ command_id: "not-a-uuid", expected_revision: 0 }, { command_id: ledgerCommand, expected_revision: -1 }, { command_id: ledgerCommand, expected_revision: 0, expectedRevision: 1 }, null]) expect(() => parseStage({ ...base, import_recovery: recovery }, kbId, stageId)).toThrow();
  for (const receipt of [{ ...ledgerReceipt, kb_id: otherId }, { ...ledgerReceipt, stage_id: uuid(71) }, { ...ledgerReceipt, command_id: uuid(72) }, { ...ledgerReceipt, omissions_digest: digest }, { ...ledgerReceipt, documents: [] }, { ...ledgerReceipt, revision: 0 }]) expect(() => parseStage({ ...base, import_receipt: receipt }, kbId, stageId)).toThrow();
});

test("late ledger receipt cannot restore a previous KB scope", async () => {
  const f = fixture(), slow = deferred<any>(); const h = await setup(async (path, options) => path === P + "/uploads/" + stageId ? slow.promise : f.handler(path, options)); await h.page.refresh(); await choose(h); await recover(h); h.input("managed-recover-stage", ""); await choose(h, otherId); slow.resolve({ stage_id: stageId, kb_id: kbId, state: "imported", uploads: [ledgerUpload], entries: [ledgerEntry], omissions_digest: null, import_recovery: { command_id: ledgerCommand, expected_revision: 0 }, import_receipt: ledgerReceipt }); await flush(); expect(h.page.node.textContent).not.toContain("已导入 notes.md"); expect(writes(h)).toHaveLength(0); h.dispose();
});

test("unknown import and activation retries reuse original immutable payloads", async () => {
  for (const operation of ["import", "activate"]) {
    const f = fixture(); f.setRevision(1); let count = 0;
    const h = await setup(async (path, options) => { if (path.endsWith("/" + operation)) { const value = await f.handler(path, options); if (++count === 1) throw { status: 503 }; return value; } return f.handler(path, options); }); await h.page.refresh(); await choose(h);
    if (operation === "import") { await confirm(h, "创建上传暂存"); files(h, [file()]); h.button("上传所选文件").click(); await flush(); await confirm(h, "封存并检查"); await confirm(h, "确认导入文档"); }
    else { h.button("审阅候选 " + candidateId).click(); await flush(); await confirm(h, "激活此候选"); }
    expect(h.page.node.textContent).toContain("结果未知"); await h.page.refresh(); expect(count).toBe(1); h.button(operation === "import" ? "继续导入" : "重试原操作").click(); await flush(); const attempts = writes(h).filter(c => c.path.endsWith("/" + operation)); expect(attempts).toHaveLength(2); expect(attempts[1]?.options.body).toEqual(attempts[0]?.options.body); h.dispose();
  }
});

test("UUID fallback is canonical on HTTP and source links reject credentials or dangerous schemes", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  try {
    for (const crypto of [undefined, { getRandomValues(bytes: Uint8Array) { bytes.fill(17); return bytes; } }]) {
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: crypto }); expect(commandId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  } finally { if (original) Object.defineProperty(globalThis, "crypto", original); }
  for (const value of ["javascript:alert(1)", "data:text/html,hi", "https://u:p@host/file", "https://host/file?token=SECRET", "https://host/file#token", "//host/file", "https://host\\evil/file"]) expect(safeOriginalURL(value)).toBeNull(); expect(safeOriginalURL("https://example.org/notes")).toBe("https://example.org/notes");
});

test("create form remains usable after selecting an existing knowledge base", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); h.input("managed-create-name", "Another"); h.button("创建知识库").click(); await flush(); expect(writes(h).some(c => c.path === P + "/kbs")).toBe(true); h.dispose();
});

test("malformed import receipt cannot display committed per-file outcomes", async () => {
  const f = fixture(); const h = await setup(async (path, options) => { const raw = await f.handler(path, options); return path.endsWith("/import") ? { ...raw, omissions_digest: digest } : raw; }); await h.page.refresh(); await choose(h); await confirm(h, "创建上传暂存"); files(h, [file()]); h.button("上传所选文件").click(); await flush(); await confirm(h, "封存并检查"); await confirm(h, "确认导入文档"); expect(h.page.node.textContent).toContain("结果未知"); expect(h.page.node.textContent).not.toContain("已导入 notes.md"); h.dispose();
});

test("managed page uses existing dense system classes and recovery forms remain real drafts", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h); expect(h.page.node.classList.contains("page")).toBe(true); expect(h.page.node.dataset.feature).toBe("managed-knowledge");
  h.input("managed-recover-stage", stageId); expect(h.page.isDirty()).toBe(true); const leaving = h.page.beforeLeave(); await flush(); h.button("继续编辑").click(); expect(await leaving).toBe(false); expect(h.byId("managed-recover-stage").value).toBe(stageId); expect(h.page.node.querySelector("textarea")).toBeNull(); h.dispose();
});

test("new stage confirmation cannot discard an unknown upload outcome without inspection", async () => {
  const f = fixture(); const h = await setup(async (path, options) => { if (path.endsWith("/begin")) { await f.handler(path, options); throw { status: 503 }; } return f.handler(path, options); }); await h.page.refresh(); await choose(h); await confirm(h, "创建上传暂存"); files(h, [file()]); h.button("上传所选文件").click(); await flush(); h.button("创建上传暂存").click(); await flush();
  expect(h.document.body.textContent).toContain("上传结果尚未确认"); h.button("取消").click(); await flush(); expect(writes(h).filter(c => c.path === P + "/uploads")).toHaveLength(1); h.dispose();
});

test("stale publication response cannot overwrite an explicit activation", async () => {
  const f = fixture(); f.setRevision(1); const slow = deferred<any>(); let reads = 0;
  const h = await setup(async (path, options) => path.endsWith("/publication") && ++reads === 1 ? slow.promise : f.handler(path, options)); await h.page.refresh(); await choose(h); h.button("审阅候选 " + candidateId).click(); await flush(); await confirm(h, "激活此候选");
  slow.resolve({ kb_id: kbId, publication_revision: 0, candidate_id: null, build_id: null, activated_candidate_ids: [] }); await flush(); expect(h.page.node.textContent).toContain("发布修订 1"); h.dispose();
});

test("selected active job polls only reads at bounded one-second intervals and dispose clears timer", async () => {
  const timers = new Map<number, () => void>(); let sequence = 0; const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void, delay: number) => { expect(delay).toBe(1000); const id = ++sequence; timers.set(id, fn); return id; }) as any;
  globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as any;
  let h: Harness | undefined;
  try {
    const f = fixture(); f.setJob(job); h = await setup(f.handler); await h.page.refresh(); await choose(h); expect(timers.size).toBe(0); h.button("查看任务 " + jobId).click(); await flush(); expect(timers.size).toBe(1); expect(h.page.isBusy()).toBe(false);
    const tick = [...timers.values()][0]!; timers.clear(); tick(); await flush(); expect(writes(h)).toHaveLength(0); expect(timers.size).toBe(1); expect(h.calls.filter(c => c.path === P + "/jobs/" + jobId)).toHaveLength(2); h.dispose(); expect(timers.size).toBe(0);
  } finally { h?.dispose(); globalThis.setTimeout = set; globalThis.clearTimeout = clear; }
});

test("uploads are sequential and account disposal erases file drafts and fences late bytes", async () => {
  const f = fixture(), first = deferred<any>(); let calls = 0;
  const h = await setup(async (path, options) => { if (path.includes("/chunks/") && ++calls === 1) return first.promise; return f.handler(path, options); }); await h.page.refresh(); await choose(h); await confirm(h, "创建上传暂存"); files(h, [file(), file("second.md")]); h.button("上传所选文件").click(); await flush(); expect(writes(h).filter(c => c.path.endsWith("/begin"))).toHaveLength(1); expect(h.page.isBusy()).toBe(true);
  const node = h.page.node, picker = h.byId("managed-files"); h.dispose(); expect(picker.value).toBe(""); first.resolve({ ...f.stage().uploads[0], offset: 3 }); await flush(); expect(writes(h).filter(c => c.path.endsWith("/begin"))).toHaveLength(1); expect(node.textContent).toBe(""); expect(h.notices).toHaveLength(0);
});

test("Agent binding CAS conflicts retain selection and require fresh explicit confirmation", async () => {
  const f = fixture(); f.setRevision(1); f.setActive(); let attempts = 0;
  const h = await setup(async (path, options) => { if (options?.method === "PATCH") { attempts++; throw { status: 409 }; } return f.handler(path, options); }); await h.page.refresh(); await choose(h); h.button("读取可关联 Agent").click(); await flush(); h.input("managed-agent", agent.agentId, "change"); await confirm(h, "关联所选 Agent"); expect(h.byId("managed-agent").value).toBe(agent.agentId); expect(h.button("关联所选 Agent").disabled).toBe(true); expect(attempts).toBe(1); h.dispose();
});

test("missing capabilities and an unavailable refresh block subsequent stale mutation controls", async () => {
  const f = fixture(); let down = false;
  const h = await setup(async (path, options) => { if (down && path === P + "/capabilities") throw { status: 503 }; return f.handler(path, options); }); await h.page.refresh(); await choose(h); const oldCreate = h.button("创建上传暂存"); down = true; await h.page.refresh(); oldCreate.click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.document.body.querySelector("dialog")).toBeNull(); h.dispose();
  const limited = await setup(async (path, options) => path === P + "/capabilities" ? { schema_version: "knowloom.managed-capabilities.v1", features: ["kb.list"] } : f.handler(path, options)); await limited.page.refresh(); await choose(limited); expect(limited.calls.some(c => c.path === P + "/kbs/" + kbId)).toBe(false); limited.dispose();
});

test("capability omission never authorizes hidden reads or writes and unavailable refresh locks stale actions", async () => {
  const f = fixture(); let down = false;
  const h = await setup(async (path, options) => { if (down) throw { status: 503 }; if (path === P + "/capabilities") return { schema_version: "knowloom.managed-capabilities.v1", features: ["kb.list", "kb.get"] }; return f.handler(path, options); }); await h.page.refresh(); await choose(h); const agentReads = h.calls.filter(c => c.path === "/agents").length; h.button("读取可关联 Agent").click(); await flush(); expect(h.calls.filter(c => c.path === "/agents").length).toBe(agentReads); down = true; await h.page.refresh(); h.button("新建空知识库").click(); await flush(); expect(h.document.body.querySelector(".vl-drawer")).toBeNull(); expect(h.page.node.textContent).toContain("不可用"); h.dispose();
});

test("operator library page names the concrete path to personal knowledge", async () => {
  // An operator sees no controls here by design; the notice must say what to
  // do instead of leaving a dead end that reads as a broken page.
  const h = await setup(fixture().handler, true);
  await h.page.refresh(); await flush();
  const text = h.page.node.textContent;
  expect(text).toContain("个人知识库需要个人账号登录");
  expect(text).toContain("帐号登录");
  h.dispose();
});

// --- 知识库 list: own managed KBs, own KnowLoom sources, platform shares (spec 6.9) ---
const visibleRows = [
  { ref: kbId, source: "self", sourceId: "self", label: "self", kbId, name: "Personal handbook", queryable: true, docs: 1 },
  { ref: "u:mine/x", source: "user", sourceId: "u:mine", label: "My KL", kbId: "x", name: "Remote X", queryable: true, docs: 3 },
  { ref: "p:k1/kb-a", source: "provisioned", sourceId: "p:k1", label: "Platform docs", kbId: "kb-a", name: "Shared A", queryable: true, docs: 7 },
  { ref: "p:k1/kb-b", source: "provisioned", sourceId: "p:k1", label: "Platform docs", kbId: "kb-b", name: "Shared B", queryable: false, docs: 2 },
];
const visibleSources = [{ sourceId: "self", kind: "self", label: "self", available: true }, { sourceId: "u:mine", kind: "user", label: "My KL", available: true }, { sourceId: "p:k1", kind: "provisioned", label: "Platform docs", available: true }];
const SECRET = "tok-SECRET-123456";
async function sourcesSetup(o: { sources?: any[]; test?: any; agents?: any[]; kbs?: any[]; down?: string[]; visible?: { kbs: any[]; sources: any[] } | (() => { kbs: any[]; sources: any[] }) } = {}) {
  let list = [...(o.sources ?? [{ sourceId: "mine", label: "My KL", url: "https://kl.example.org:8443/mcp", tokenConfigured: true }])]; const base = fixture().handler;
  const down = new Set(o.down ?? []); const testResult = o.test ?? { ok: true, kbs: [{ kbId: "x", name: "Remote X", queryable: true, docs: 3 }] };
  const h = await setup(async (path: string, options?: any) => {
    for (const prefix of down) if (path === prefix || path.startsWith(prefix + "/")) throw { status: 503, message: "SECRET internal" };
    if (path === "/knowledge/visible") return typeof o.visible === "function" ? o.visible() : o.visible ?? { kbs: visibleRows, sources: visibleSources };
    if (path === "/knowledge/sources") return { sources: list };
    if (path.startsWith("/knowledge/sources/") && path.endsWith("/test")) return typeof testResult === "function" ? testResult() : testResult;
    if (path.startsWith("/knowledge/sources/")) {
      const id = decodeURIComponent(path.split("/")[3]!);
      if (options?.method === "DELETE") { list = list.filter(x => x.sourceId !== id); return {}; }
      list = [...list.filter(x => x.sourceId !== id), { sourceId: id, label: options.body.label, url: options.body.url, tokenConfigured: true }]; return { sourceId: id };
    }
    if (path === "/agents" && o.agents) return o.agents;
    if (path === P + "/kbs" && o.kbs && !options?.method) return { kbs: o.kbs };
    return base(path, options);
  });
  await h.page.refresh(); await flush();
  if (o.down?.some(path => path === "/knowledge/sources" || path === "/knowledge/visible")) await waitForCatalogError(h);
  return h;
}
const rowOf = (h: Harness, id: string): any => h.page.node.querySelectorAll("tr").find((row: any) => row.dataset.rowId === id);
const pick = async (h: Harness, id: string) => { rowOf(h, id).click(); await flush(); };
const menu = async (h: Harness, id: string, label: string) => { rowOf(h, id).querySelector(".vl-row-menu").click(); h.button(label).click(); await flush(); };
const pane = (h: Harness) => h.page.node.querySelector(".vk-detail");
const bars = (h: Harness) => h.page.node.querySelectorAll(".vl-bar-error");
async function waitForCatalogError(h: Harness) {
  const deadline = Date.now() + 2000;
  while (bars(h).length === 0 && Date.now() < deadline) await Bun.sleep(5);
  expect(bars(h).length).toBeGreaterThan(0);
}
const drawerText = (h: Harness) => h.document.body.querySelector(".vl-drawer")?.textContent ?? "";
const agentsUsing = [{ ...agent, knowloomKbs: ["u:mine/x", kbId] }, { ...agent, agentId: "other", displayName: "Other agent", knowloomKbs: ["p:k1/kb-a"] }, { ...agent, agentId: "idle", displayName: "Idle", knowloomKbs: [] }];

test("knowledge source parsing rejects coercions, invalid URLs and duplicate ids", async () => {
  const { parseSources } = await import("../../src/admin/console/client/features/managed-knowledge/sources.ts");
  const mine = { sourceId: "mine", label: "My KL", url: "https://kl.example.org/mcp", tokenConfigured: true };
  expect(parseSources({ sources: [mine] })).toEqual([mine]);
  expect(parseSources({ sources: [{ ...mine, url: "https://kl.example.org/mcp/" }] })).toEqual([{ ...mine, url: "https://kl.example.org/mcp/" }]);
  expect(parseSources({ sources: [] })).toEqual([]);
  for (const url of [
    "https://example.com/mcp?x=1",
    "https://example.com/other",
    "https://user@example.com/mcp",
    "https://example.com/mcp#x",
    "https://example.com/" + "a".repeat(2_000) + "/mcp",
  ]) expect(parseSources({ sources: [{ ...mine, url }] }), url).toBeNull();
  const prefix = "https://example.com/", suffix = "/mcp";
  const atLimit = prefix + "a".repeat(MAX_KNOWLEDGE_SOURCE_URL_LENGTH - prefix.length - suffix.length) + suffix;
  expect(atLimit).toHaveLength(MAX_KNOWLEDGE_SOURCE_URL_LENGTH);
  expect(normalizeKnowledgeSourceUrl(atLimit)).toBe(atLimit + "/");
  expect(parseSources({ sources: [{ ...mine, url: atLimit }] })).not.toBeNull();
  expect(parseSources({ sources: [{ ...mine, url: prefix + "a" + atLimit.slice(prefix.length) }] })).toBeNull();
  for (const payload of [
    {}, [], { sources: {} },
    { sources: [{ ...mine, sourceId: "not a source" }] },
    { sources: [{ ...mine, sourceId: 7 }] },
    { sources: [{ ...mine, label: null }] },
    { sources: [{ ...mine, url: 7 }] },
    { sources: [{ ...mine, url: "not a url" }] },
    { sources: [{ ...mine, tokenConfigured: 1 }] },
    { sources: [mine, { ...mine }] },
  ]) expect(parseSources(payload)).toBeNull();
});

test("the list shows name, origin, status badge, usage and time with the 本人/平台共享 counts", async () => {
  const h = await sourcesSetup({ agents: agentsUsing });
  const text = h.page.node.textContent;
  expect(text).toContain("知识库"); expect(text).toContain("本人 3 · 平台共享 2");
  expect(h.page.node.querySelectorAll("th").map((th: any) => th.textContent).slice(0, 5)).toEqual(["名称", "来源", "状态", "用于", "更新时间"]);
  const cells = (id: string) => rowOf(h, id).querySelectorAll("td").map((td: any) => td.textContent);
  expect(cells("kb:" + kbId).slice(0, 4)).toEqual(["Personal handbook", "本人", "可用", "用于 1 个 Agent"]);
  expect(cells("kb:" + otherId).slice(0, 3)).toEqual(["Other", "本人", "未激活"]);
  expect(cells("source:mine").slice(0, 4)).toEqual(["My KL", "本人", "可用", "用于 1 个 Agent"]);
  expect(cells("shared:p:k1/kb-a").slice(0, 4)).toEqual(["Shared A", "平台共享", "可用", "用于 1 个 Agent"]);
  expect(cells("shared:p:k1/kb-b").slice(0, 3)).toEqual(["Shared B", "平台共享", "不可用"]);
  expect(rowOf(h, "kb:" + kbId).querySelectorAll(".vl-badge").map((b: any) => b.dataset.kind)).toEqual(["ok"]);
  expect(rowOf(h, "shared:p:k1/kb-b").querySelectorAll(".vl-badge")[0].dataset.kind).toBe("error");
  for (const gone of ["DWS", "已有目录与会话实例知识", "创建 → 上传", "我的 KB 来源", "平台共享给我的", "状态未知，不是空知识库"]) expect(text).not.toContain(gone);
  expect(h.page.node.querySelectorAll("a").length).toBe(0); expect(text).not.toContain("/mcp");
  h.dispose();
});

test("queued work never masks a stale self catalog as currently available or authorized", async () => {
  const f = fixture(); f.setRevision(1); f.setJob(job);
  const h = await setup(async (path: string, options?: any) => {
    if (path === "/knowledge/visible") return {
      kbs: visibleRows.slice(1),
      sources: visibleSources.map(source => source.sourceId === "self" ? { ...source, available: false } : source),
    };
    if (path === "/knowledge/sources") return { sources: [{ sourceId: "mine", label: "My KL", url: "https://kl.example.org/mcp", tokenConfigured: true }] };
    return f.handler(path, options);
  });
  await h.page.refresh(); await flush(); await pick(h, "kb:" + kbId);
  expect(rowOf(h, "kb:" + kbId).querySelectorAll("td")[2].textContent).toBe("历史快照");
  const heading = pane(h).querySelector(".vk-head").textContent;
  expect(heading).toContain("历史快照");
  expect(heading).toContain("当前可用性与授权未确认");
  expect(pane(h).querySelector(".vk-head").querySelectorAll(".vl-badge").map((badge: any) => badge.textContent)).toEqual(["历史快照"]);
  expect(heading).not.toContain("本人已授权");
  expect(pane(h).querySelector("#managed-knowledge-jobs")?.textContent ?? pane(h).textContent).toContain("queued");
  h.dispose();
});

test("an unavailable knowledge service shows exactly one Chinese error bar with retry, not an empty list", async () => {
  const h = await sourcesSetup({ down: [P, "/knowledge/sources", "/knowledge/visible"] });
  expect(bars(h)).toHaveLength(1); expect(bars(h)[0].textContent).toContain("知识库服务暂不可用"); expect(bars(h)[0].textContent).toContain("重试");
  const text = h.page.node.textContent; expect(text).not.toContain("SECRET"); expect(text).not.toContain("还没有知识库"); expect(text).not.toContain("状态未知，不是空知识库");
  expect(h.page.node.querySelectorAll("tr").filter((row: any) => row.dataset.rowId)).toHaveLength(0);
  const before = h.calls.length; bars(h)[0].querySelector("button").click(); await flush(); expect(h.calls.length).toBeGreaterThan(before); expect(bars(h)).toHaveLength(1);
  h.dispose();
  const partial = await sourcesSetup({ down: ["/knowledge/sources"] }); expect(bars(partial)).toHaveLength(1); expect(rowOf(partial, "kb:" + kbId)).toBeTruthy(); partial.dispose();
  const healthy = await sourcesSetup(); expect(bars(healthy)).toHaveLength(0); healthy.dispose();
});

test("failed and malformed visible refreshes retain every last-known row as an unconfirmed historical snapshot", async () => {
  let mode: "ready" | "down" | "missing-sources" | "bad-available" = "ready";
  const base = fixture().handler;
  const h = await setup(async (path: string, options?: any) => {
    if (path === "/knowledge/visible") {
      if (mode === "down") throw { status: 503 };
      if (mode === "missing-sources") return { kbs: [{ ...visibleRows[2], name: "must not replace history" }] };
      if (mode === "bad-available") return { kbs: [], sources: visibleSources.map(source => ({ ...source, available: 1 })) };
      return { kbs: visibleRows, sources: visibleSources };
    }
    if (path === "/knowledge/sources") return { sources: [{ sourceId: "mine", label: "My KL", url: "https://kl.example.org/mcp", tokenConfigured: true }] };
    if (path === "/agents") return agentsUsing;
    return base(path, options);
  });
  await h.page.refresh(); await flush();
  expect(rowOf(h, "shared:p:k1/kb-a")).toBeTruthy();
  expect(rowOf(h, "source:mine").querySelectorAll("td")[3].textContent).toBe("用于 1 个 Agent");
  for (const next of ["down", "missing-sources", "bad-available"] as const) {
    mode = next; await h.page.refresh(); await flush();
    if (next === "down") await waitForCatalogError(h);
    for (const id of ["kb:" + kbId, "source:mine", "shared:p:k1/kb-a", "shared:p:k1/kb-b"]) {
      expect(rowOf(h, id), id).toBeTruthy();
      expect(rowOf(h, id).querySelectorAll("td")[2].textContent).toBe("历史快照");
      expect(rowOf(h, id).querySelector(".vl-badge").dataset.kind).not.toBe("ok");
    }
    expect(rowOf(h, "source:mine").querySelectorAll("td")[3].textContent).toBe("用于 1 个 Agent");
    expect(h.page.node.textContent).toContain("本人 3 · 平台共享 2");
    expect(h.page.node.textContent).toContain("当前可用性与授权未确认");
    expect(bars(h)[0].textContent).toContain("stale");
    expect(h.page.node.textContent).not.toContain("must not replace history");
  }
  await pick(h, "shared:p:k1/kb-a");
  expect(pane(h).textContent).toContain("历史快照");
  expect(pane(h).textContent).toContain("当前可用性与平台授权未确认");
  expect(pane(h).textContent).not.toContain("平台共享给你的知识库");
  await pick(h, "source:mine");
  expect(pane(h).textContent).toContain("历史快照");
  expect(pane(h).textContent).toContain("当前可用性与授权未确认");
  h.dispose();
});

test("an invalid sources refresh keeps the last-known own source stale without poisoning fresh visible rows", async () => {
  let malformed = false;
  const h = await sourcesSetup({ sources: [{ sourceId: "mine", label: "My KL", url: "https://kl.example.org/mcp", tokenConfigured: true }] });
  const baseRequest = h.context.request;
  // Replace the scoped request port with the same guarded fixture plus a switchable sources response.
  h.context.request = async (path: string, options?: any) => {
    if (path === "/knowledge/sources" && malformed) return { sources: [
      { sourceId: "mine", label: "Replacement must not win", url: "https://replacement.example.org/mcp", tokenConfigured: false },
      { sourceId: "mine", label: "Duplicate", url: "https://duplicate.example.org/mcp", tokenConfigured: true },
    ] };
    return baseRequest(path, options);
  };
  malformed = true; await h.page.refresh(); await flush();
  expect(rowOf(h, "source:mine").querySelectorAll("td")[0].textContent).toBe("My KL");
  expect(rowOf(h, "source:mine").querySelectorAll("td")[2].textContent).toBe("历史快照");
  expect(rowOf(h, "shared:p:k1/kb-a").querySelectorAll("td")[2].textContent).toBe("可用");
  expect(bars(h)[0].textContent).toContain("stale");
  await pick(h, "source:mine");
  expect(pane(h).textContent).toContain("当前可用性与授权未确认");
  expect(pane(h).textContent).not.toContain("replacement.example.org");
  h.dispose();
});

test("partial refreshes merge by source: failed self/user/provisioned rows stay stale while successful sources replace or clear", async () => {
  let phase: "full" | "self-user-down" | "provisioned-down" | "provisioned-empty" = "full";
  const h = await sourcesSetup({ agents: agentsUsing, visible: () => {
    if (phase === "self-user-down") return {
      kbs: [visibleRows[2]],
      sources: [
        { sourceId: "self", kind: "self", label: "self", available: false },
        { sourceId: "u:mine", kind: "user", label: "My KL", available: false },
        { sourceId: "p:k1", kind: "provisioned", label: "Platform docs", available: true },
      ],
    };
    if (phase === "provisioned-down") return {
      kbs: visibleRows.slice(0, 2),
      sources: visibleSources.map(source => source.sourceId === "p:k1" ? { ...source, available: false } : source),
    };
    if (phase === "provisioned-empty") return {
      kbs: visibleRows.slice(0, 2),
      sources: visibleSources,
    };
    return { kbs: visibleRows, sources: visibleSources };
  } });
  expect(rowOf(h, "shared:p:k1/kb-b")).toBeTruthy();

  phase = "self-user-down"; await h.page.refresh(); await flush();
  for (const id of ["kb:" + kbId, "source:mine"]) expect(rowOf(h, id).querySelectorAll("td")[2].textContent).toBe("历史快照");
  expect(rowOf(h, "shared:p:k1/kb-a").querySelectorAll("td")[2].textContent).toBe("可用");
  expect(rowOf(h, "shared:p:k1/kb-b")).toBeUndefined();
  await pick(h, "source:mine");
  expect(pane(h).textContent).toContain("Remote X");
  expect(pane(h).textContent).toContain("历史快照");
  expect(pane(h).textContent).toContain("当前可用性与授权未确认");

  phase = "provisioned-down"; await h.page.refresh(); await flush();
  expect(rowOf(h, "kb:" + kbId).querySelectorAll("td")[2].textContent).toBe("可用");
  expect(rowOf(h, "source:mine").querySelectorAll("td")[2].textContent).toBe("可用");
  expect(rowOf(h, "shared:p:k1/kb-a").querySelectorAll("td")[2].textContent).toBe("历史快照");
  expect(rowOf(h, "shared:p:k1/kb-b")).toBeUndefined();
  await pick(h, "shared:p:k1/kb-a");
  expect(pane(h).textContent).toContain("当前可用性与平台授权未确认");

  phase = "provisioned-empty"; await h.page.refresh(); await flush();
  expect(rowOf(h, "shared:p:k1/kb-a")).toBeUndefined();
  expect(rowOf(h, "kb:" + kbId)).toBeTruthy();
  expect(rowOf(h, "source:mine")).toBeTruthy();
  expect(bars(h)).toHaveLength(0);
  h.dispose();
});

test("an initially partial catalog does not invent history, but marks unavailable sources as unconfirmed rather than revoked", async () => {
  const h = await sourcesSetup({ visible: {
    kbs: [visibleRows[2]],
    sources: [
      { sourceId: "self", kind: "self", label: "self", available: false },
      { sourceId: "u:mine", kind: "user", label: "My KL", available: false },
      { sourceId: "p:k1", kind: "provisioned", label: "Platform docs", available: true },
    ],
  } });
  expect(rowOf(h, "shared:p:k1/kb-a")).toBeTruthy();
  expect(rowOf(h, "shared:p:k1/kb-b")).toBeUndefined();
  expect(rowOf(h, "shared:u:mine/x")).toBeUndefined();
  expect(rowOf(h, "kb:" + kbId).querySelectorAll("td")[2].textContent).toBe("历史快照");
  expect(rowOf(h, "source:mine").querySelectorAll("td")[2].textContent).toBe("历史快照");
  expect(bars(h)).toHaveLength(1);
  expect(bars(h)[0].textContent).toContain("部分来源");
  h.dispose();
});

test("an empty library offers the DingTalk wizard", async () => {
  const h = await sourcesSetup({ sources: [], kbs: [] });
  const empty = h.page.node.querySelector(".vl-empty"); expect(empty).toBeTruthy(); expect(empty.querySelectorAll("p")).toHaveLength(1);
  expect(empty.textContent).toContain("还没有知识库"); expect(h.page.node.querySelectorAll("button").filter((b: any) => b.textContent === "新建知识库")).toHaveLength(1);
  expect(h.page.node.querySelectorAll("button").filter((b: any) => b.textContent === "新建空知识库")).toHaveLength(1);
  expect(h.page.node.textContent).toContain("本人 0 · 平台共享 2");
  h.button("新建知识库").click(); await flush(); expect(h.document.body.querySelector(".vl-drawer")).toBeTruthy(); h.dispose();
});

test("an empty knowledge base can be deleted only after explicit confirmation", async () => {
  const h = await setup(); await h.page.refresh(); await choose(h);
  const text = pane(h).textContent;
  expect(text).toContain("导入文件夹 / 钉钉文档"); expect(text).toContain("知识库为空；删除后无法恢复");
  h.button("删除知识库").click(); await flush();
  expect(writes(h).filter(c => c.options?.method === "DELETE")).toHaveLength(0);
  h.button("确认操作").click(); await flush();
  const call = writes(h).find(c => c.options?.method === "DELETE");
  expect(call?.path).toBe(P + "/kbs/" + kbId + "?impact=" + "d".repeat(64));
  expect(call?.options.body.command_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(rowOf(h, "kb:" + kbId)).toBeFalsy();
  expect(pane(h).querySelector(".vk-pane")?.hidden).toBe(true);
  h.dispose();
});

test("a non-empty knowledge base can be deleted after a cascade warning", async () => {
  const f = fixture(); f.setRevision(1);
  const h = await setup(f.handler); await h.page.refresh(); await choose(h);
  expect(pane(h).textContent).toContain("删除会一并清理");
  h.button("删除知识库").click(); await flush();
  expect(h.document.body.textContent).toContain("全部文档、版本与构建产物将被永久删除");
  expect(h.document.body.textContent).toContain("文档助手");
  expect(h.document.body.textContent).toContain("1 个群");
  expect(writes(h).filter(c => c.options?.method === "DELETE")).toHaveLength(0);
  h.button("确认操作").click(); await flush();
  const call = writes(h).find(c => c.options?.method === "DELETE");
  expect(call?.path).toBe(P + "/kbs/" + kbId + "?impact=" + "d".repeat(64));
  expect(rowOf(h, "kb:" + kbId)).toBeFalsy();
  expect(h.page.node.textContent).toContain("已删除知识库「Personal handbook」。");
  h.dispose();
});

test("add drawer: address and write-only token, tested before it closes; the token is never rendered", async () => {
  const h = await sourcesSetup();
  h.button("接入 KnowLoom 来源").click(); await flush();
  expect(h.byId("kb-source-token").type).toBe("password"); expect(drawerText(h)).toContain("KnowLoom MCP 地址"); expect(drawerText(h)).toContain("填写"); expect(drawerText(h)).toContain("测试连接");
  h.input("kb-source-url", "https://two.example.org/mcp"); expect(h.byId("kb-source-label").value).toBe("two.example.org"); expect(h.byId("kb-source-id").value).toBe("two-example-org");
  h.input("kb-source-token", SECRET);
  h.button("保存并测试连接").click(); await flush();
  expect(writes(h).map(c => [c.path, c.options.method])).toEqual([["/knowledge/sources/two-example-org", "PUT"], ["/knowledge/sources/two-example-org/test", "POST"]]);
  expect(writes(h)[0]?.options.body).toEqual({ label: "two.example.org", url: "https://two.example.org/mcp", token: SECRET });
  expect(h.document.body.querySelector(".vl-drawer")).toBeNull(); expect(h.document.body.textContent).not.toContain(SECRET);
  expect(rowOf(h, "source:two-example-org").getAttribute("aria-selected")).toBe("true"); expect(pane(h).textContent).toContain("令牌：已配置"); expect(pane(h).textContent).not.toContain(SECRET);
  h.dispose();
});

test("add drawer validates locally and maps a failed connection beside the field in Chinese", async () => {
  const h = await sourcesSetup({ test: { ok: false, reason: "unauthorized" } });
  h.button("接入 KnowLoom 来源").click(); await flush();
  h.input("kb-source-url", "ftp://example.org/mcp"); h.input("kb-source-token", "x"); h.button("保存并测试连接").click(); await flush();
  expect(writes(h)).toHaveLength(0); expect(drawerText(h)).toContain("地址须为 http 或 https");
  h.input("kb-source-url", "http://example.org/mcp"); h.button("保存并测试连接").click(); await flush();
  expect(writes(h).map(c => c.options.method)).toEqual(["PUT", "POST"]);
  h.button("取消").click(); await flush();
  h.button("接入 KnowLoom 来源").click(); await flush();
  for (const url of ["https://example.com/mcp?x=1", "https://example.com/other", "https://user@example.com/mcp", "https://example.com/mcp#x"]) {
    h.input("kb-source-url", url); h.button("保存并测试连接").click(); await flush();
    expect(writes(h), url).toHaveLength(2);
  }
  h.input("kb-source-url", "https://x.example.org/mcp"); h.input("kb-source-token", ""); h.button("保存并测试连接").click(); await flush();
  expect(writes(h)).toHaveLength(2); expect(drawerText(h)).toContain("必须填写令牌");
  h.input("kb-source-token", SECRET); h.button("保存并测试连接").click(); await flush();
  // Saved, but the probe was refused: the drawer stays open on the failing step with the fixed reason text.
  expect(writes(h).map(c => c.options.method)).toEqual(["PUT", "POST", "PUT", "POST"]); expect(h.document.body.querySelector(".vl-drawer")).toBeTruthy();
  expect(drawerText(h)).toContain("凭据被拒绝，请重新填写或重新授权"); expect(drawerText(h)).toContain("来源已保存，但连接未通过"); expect(h.document.body.textContent).not.toContain(SECRET);
  expect(rowOf(h, "source:x-example-org").querySelectorAll("td")[2].textContent).toBe("不可用");
  // A retry reuses the same source id instead of creating a duplicate.
  h.input("kb-source-token", SECRET + "2"); h.button("保存并测试连接").click(); await flush(); expect(writes(h).slice(-2).every(c => c.path.startsWith("/knowledge/sources/x-example-org"))).toBe(true);
  h.dispose();
});

test("an open source draft makes the page dirty and asks before it is dropped", async () => {
  const h = await sourcesSetup(); h.button("接入 KnowLoom 来源").click(); await flush(); expect(h.page.isDirty()).toBe(false);
  h.input("kb-source-label", "typed"); expect(h.page.isDirty()).toBe(true);
  const leaving = h.page.beforeLeave(); await flush(); expect(h.document.body.textContent).toContain("放弃未保存的输入"); h.button("继续编辑").click(); expect(await leaving).toBe(false);
  const again = h.page.beforeLeave(); await flush(); h.button("放弃输入").click(); expect(await again).toBe(true); h.dispose();
});

test("own sources: row menu edits (id fixed, blank token omitted), tests and deletes", async () => {
  const h = await sourcesSetup();
  rowOf(h, "source:mine").querySelector(".vl-row-menu").click();
  expect(h.page.node.querySelectorAll(".vl-menu-item").map((b: any) => b.textContent)).toEqual(["编辑", "测试连接", "删除"]); h.button("编辑").click(); await flush();
  expect(h.byId("kb-source-id").disabled).toBe(true); expect(h.byId("kb-source-token").value).toBe(""); expect(drawerText(h)).toContain("留空则保持不变");
  h.input("kb-source-label", "Renamed"); h.button("保存并测试连接").click(); await flush();
  const put = writes(h).find(c => c.options.method === "PUT")!; expect(put.path).toBe("/knowledge/sources/mine"); expect(put.options.body).toEqual({ label: "Renamed", url: "https://kl.example.org:8443/mcp" });
  await menu(h, "source:mine", "测试连接"); expect(writes(h).at(-1)).toEqual({ path: "/knowledge/sources/mine/test", options: { method: "POST" } });
  const before = writes(h).length; await menu(h, "source:mine", "删除"); h.button("取消").click(); await flush(); expect(writes(h)).toHaveLength(before);
  await menu(h, "source:mine", "删除"); h.button("确认删除").click(); await flush();
  expect(writes(h).at(-1)).toEqual({ path: "/knowledge/sources/mine", options: { method: "DELETE" } }); expect(rowOf(h, "source:mine")).toBeUndefined(); expect(h.page.node.textContent).toContain("本人 2 · 平台共享 2");
  h.dispose();
});

test("own source detail: connection line without values, 测试连接 result and token rotation", async () => {
  const h = await sourcesSetup(); await pick(h, "source:mine");
  const text = pane(h).textContent; expect(text).toContain("My KL"); expect(text).toContain("来源：本人"); expect(text).toContain("可用"); expect(text).toContain("kl.example.org:8443"); expect(text).toContain("令牌：已配置");
  expect(text).toContain("Remote X · 3 篇"); expect(text).not.toContain("https://");
  h.button("测试连接").click(); await flush(); expect(pane(h).textContent).toContain("连接成功，可见知识库：Remote X（3 篇）");
  h.button("轮换").click(); await flush(); expect(drawerText(h)).toContain("轮换令牌"); expect(h.document.body.querySelector("#kb-source-url")).toBeNull();
  h.input("kb-source-token", SECRET); h.button("保存并测试连接").click(); await flush();
  expect(writes(h).find(c => c.options.method === "PUT")?.options.body).toEqual({ label: "My KL", url: "https://kl.example.org:8443/mcp", token: SECRET });
  expect(h.document.body.querySelector(".vl-drawer")).toBeNull(); expect(h.document.body.textContent).not.toContain(SECRET);
  h.dispose();
  for (const [reason, label] of [["unauthorized", "凭据被拒绝"], ["unreachable", "连不上服务"], ["invalid_response", "不是 MCP 服务"]] as const) {
    const bad = await sourcesSetup({ test: { ok: false, reason } }); await pick(bad, "source:mine"); bad.button("测试连接").click(); await flush(); expect(pane(bad).textContent).toContain(label); expect(rowOf(bad, "source:mine").querySelectorAll("td")[2].textContent).toBe("不可用"); bad.dispose();
  }
});

test("platform-shared rows are read-only: 查看 only, no edit, test, delete or token controls", async () => {
  const h = await sourcesSetup();
  rowOf(h, "shared:p:k1/kb-a").querySelector(".vl-row-menu").click(); expect(h.page.node.querySelectorAll(".vl-menu-item").map((b: any) => b.textContent)).toEqual(["查看"]); h.button("查看").click(); await flush();
  expect(rowOf(h, "shared:p:k1/kb-a").getAttribute("aria-selected")).toBe("true");
  const text = pane(h).textContent; expect(text).toContain("Shared A"); expect(text).toContain("来源：平台共享（Platform docs）"); expect(text).toContain("只读"); expect(text).toContain("7 篇");
  const labels = pane(h).querySelectorAll("button").filter((b: any) => !b.hidden && !b.ancestors().some((p: any) => p.hidden)).map((b: any) => b.textContent);
  for (const forbidden of ["编辑", "删除", "测试连接", "轮换", "配置令牌"]) expect(labels).not.toContain(forbidden);
  expect(writes(h)).toHaveLength(0); h.dispose();
});

test("the detail lists the Agents using a row with 去管理 into that Agent's editor", async () => {
  const h = await sourcesSetup({ agents: agentsUsing }); await pick(h, "source:mine");
  expect(pane(h).textContent).toContain("用于 1 个 Agent"); expect(pane(h).querySelectorAll(".vk-used-row")).toHaveLength(1);
  h.button("去管理").click(); expect(h.navigations).toEqual(["#agents/agent-local"]);
  await pick(h, "kb:" + kbId); expect(pane(h).textContent).toContain("用于 1 个 Agent");
  await pick(h, "kb:" + otherId); expect(pane(h).textContent).toContain("用于 0 个 Agent"); h.dispose();
  const unknown = await sourcesSetup({ down: ["/agents"] }); await pick(unknown, "source:mine"); expect(pane(unknown).textContent).toContain("用量未知");
  expect(rowOf(unknown, "source:mine").querySelectorAll("td")[3].textContent).toBe("—"); unknown.dispose();
});

test("the managed build flow is a stepper inside the detail pane showing only the current step's controls", async () => {
  const h = await sourcesSetup();
  expect(pane(h).querySelectorAll(".vl-stepper")).toHaveLength(1); expect(h.page.node.textContent).not.toContain("创建 → 上传 / ZIP");
  await pick(h, "kb:" + kbId);
  const stepper = pane(h).querySelector(".vl-stepper"); expect(stepper.querySelectorAll("li").map((li: any) => li.textContent)).toEqual(["创建", "上传", "检查导入", "构建", "审阅", "激活", "关联 Agent"]);
  const current = () => stepper.querySelector('[aria-current="step"]')?.textContent;
  const visibleOnly = (label: string) => h.document.body.querySelectorAll("button").some((b: any) => b.textContent === label && !b.hidden && !b.ancestors().some((p: any) => p.hidden));
  expect(current()).toBe("上传"); expect(visibleOnly("创建上传暂存")).toBe(true); expect(visibleOnly("提交构建任务")).toBe(false); expect(visibleOnly("读取可关联 Agent")).toBe(false);
  // Clicking a step only changes what is shown, never the progress.
  stepper.querySelectorAll("li")[6].click(); expect(current()).toBe("上传"); expect(visibleOnly("读取可关联 Agent")).toBe(true); expect(visibleOnly("创建上传暂存")).toBe(false);
  h.dispose();
  const built = fixture(); built.setRevision(1); built.setJob(job);
  const later = await setup(async (path: string, options?: any) => {
    if (path === "/knowledge/visible") return { kbs: visibleRows, sources: visibleSources };
    if (path === "/knowledge/sources") return { sources: [{ sourceId: "mine", label: "My KL", url: "https://kl.example.org/mcp", tokenConfigured: true }] };
    return built.handler(path, options);
  }); await later.page.refresh(); await flush(); await choose(later);
  const next = later.page.node.querySelector(".vl-stepper"); expect(next.querySelector('[aria-current="step"]').textContent).toBe("构建");
  expect(later.document.body.querySelectorAll("button").some((x: any) => x.textContent === "提交构建任务" && !x.hidden && !x.ancestors().some((p: any) => p.hidden))).toBe(true);
  expect(rowOf(later, "kb:" + kbId).querySelectorAll("td")[2].textContent).toBe("构建中");
  later.dispose();
});

 test("own managed KB offers default off and save an explicit discovery choice", async () => {
 const f = fixture(); const h = await setup(async (path, options) => path === "/api/auth/v1/knowledge-shares/offers" ? options?.method === "POST" ? { kb: { kbId, name: kb.name, discoverable: options.body.discoverable } } : { kbs: [{ kbId, name: kb.name, discoverable: false }] } : f.handler(path, options));
 await h.page.refresh(); await choose(h);
 const box = h.byId("knowledge-offer-" + kbId); expect(box.checked).toBe(false); box.checked = true; box.dispatch("change"); await flush();
 expect(writes(h).at(-1)).toMatchObject({path: "/api/auth/v1/knowledge-shares/offers", options: {body: {kbId, discoverable:true}}});
 expect(h.page.node.textContent).toContain("允许管理员发现并选择共享给群"); h.dispose();
 });

test("offer load cannot apply after account changes and disposal", async () => {
  for (const dispose of [false, true]) {
    const wait = deferred<any>(), f = fixture();
    const h = await setup(async (path, options) => path === "/api/auth/v1/knowledge-shares/offers" ? wait.promise : f.handler(path, options));
    await h.page.refresh(); await choose(h);
    if (dispose) h.dispose(); else h.context.session.user = { ...h.context.session.user, userId: "other-account" };
    wait.resolve({ kbs: [{ kbId, name: kb.name, discoverable: true }] }); await flush();
    expect(h.page.node.querySelector("#knowledge-offer-" + kbId)).toBe(null);
    if (!dispose) h.dispose();
  }
});

test("failed offers fail closed and never show controls for unavailable own resources", async () => {
  const f = fixture(), h = await setup(async (path, options) => { if (path === "/api/auth/v1/knowledge-shares/offers") throw new Error("private failure"); return f.handler(path, options); });
  await h.page.refresh(); await choose(h);
  expect(h.page.node.querySelector("#knowledge-offer-" + kbId)).toBe(null);
  expect(h.page.node.textContent).toContain("共享意愿暂时无法读取"); expect(h.page.node.textContent).not.toContain("private failure"); h.dispose();
});

test("transient catalog reads recover without leaving a service unavailable banner", async () => {
  const f = fixture(), attempts = new Map<string, number>();
  const paths = [P + "/capabilities", P + "/kbs", "/knowledge/sources", "/knowledge/visible"];
  const h = await setup(async (path, options) => {
    if (paths.includes(path)) {
      const n = (attempts.get(path) ?? 0) + 1; attempts.set(path, n);
      if (n === 1) throw new ApiError(503, "managed_unavailable", "SECRET");
    }
    if (path === "/knowledge/sources") return { sources: [] };
    if (path === "/knowledge/visible") return { kbs: [], sources: [{ sourceId: "self", kind: "self", label: "self", available: true }] };
    return f.handler(path, options);
  });
  await h.page.refresh(); await flush();
  expect(rowOf(h, "kb:" + kbId)).toBeTruthy(); expect(bars(h)).toHaveLength(0);
  expect(writes(h)).toHaveLength(0); h.dispose();
});

test("catalog errors distinguish personal managed reads from source metadata failures", async () => {
  const managed = await sourcesSetup({ down: [P] });
  expect(bars(managed)[0].textContent).toContain("本人知识库目录"); managed.dispose();
  const metadata = await sourcesSetup({ down: ["/knowledge/sources"] });
  expect(bars(metadata)[0].textContent).toContain("来源配置");
  expect(bars(metadata)[0].textContent).not.toContain("本人知识库目录"); metadata.dispose();
});
