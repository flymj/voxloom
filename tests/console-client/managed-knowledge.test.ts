import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { commandId, parseReview, parseStage, safeOriginalURL } from "../../src/admin/console/client/features/managed-knowledge/model.ts";
import { deferred, featureHarness, flush } from "./support/feature-harness.ts";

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
const features = ["kb.create", "kb.list", "kb.get", "documents.list", "documents.get", "documents.history", "originals.download", "uploads.create", "uploads.begin", "uploads.chunk", "uploads.seal", "uploads.inspect", "uploads.import", "uploads.abort", "builds.submit", "jobs.list", "jobs.get", "jobs.events", "jobs.cancel", "jobs.retry", "candidates.list", "candidates.get", "publication.get", "publication.activate", "sources.disable", "documents.revoke"];
function fixture() {
  let revision = 0, state = "open", active = false, revoked = false;
  let currentJob: any = null, uploaded: any[] = [], entries: any[] = [], importRecovery: any = null, importReceipt: any = null;
  const stage = () => ({ stage_id: stageId, kb_id: kbId, state, uploads: uploaded, entries, omissions_digest: entries.some(e => e.outcome === "unsupported") ? digest : null, import_recovery: importRecovery, import_receipt: importReceipt });
  const publication = () => ({ kb_id: kbId, publication_revision: active ? 1 : 0, candidate_id: active ? candidateId : null, build_id: active ? candidate.build_id : null, activated_candidate_ids: active ? [candidateId] : [] });
  const handler = async (path: string, options?: any): Promise<any> => {
    const body = options?.body;
    if (path === P + "/capabilities") return { schema_version: "knowloom.managed-capabilities.v1", features };
    if (path === P + "/kbs") return options?.method === "POST" ? kb : { kbs: [kb, { ...kb, kb_id: otherId, name: "Other" }] };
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
  return featureHarness("./features/managed-knowledge/index.ts", "createManagedKnowledgePage", handler, operator);
}
type Harness = Awaited<ReturnType<typeof setup>>;
async function choose(h: Harness, id = kbId) { h.input("managed-kb", id, "change"); await flush(); }
async function confirm(h: Harness, label: string) { h.button(label).click(); await flush(); h.button("确认操作").click(); await flush(); }
function files(h: Harness, values: any[]) { const node: any = h.byId("managed-files"); node.files = values; node.dispatch("change"); }
const file = (name = "notes.md", text = "abc") => ({ name, size: text.length, arrayBuffer: async () => { const buffer = new ArrayBuffer(text.length); new Uint8Array(buffer).set(new TextEncoder().encode(text)); return buffer; } });
const writes = (h: Harness) => h.calls.filter(c => c.options?.method && c.options.method !== "GET");

test("managed page is lazy, personal-only, and unavailable is not an empty catalog", async () => {
  const h = await setup(); expect(h.calls).toHaveLength(0); await h.page.refresh(); expect(h.byId("managed-kb").value).toBe(""); expect(h.calls.every(c => c.path === P + "/capabilities" || c.path === P + "/kbs" || c.path.startsWith("/knowledge/s") || c.path === "/knowledge/visible")).toBe(true); h.dispose();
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
  f.setRevision(2); await h.page.refresh(); expect(h.byId("managed-kb").value).toBe(kbId); expect(h.page.node.textContent).toContain("重新暂存"); expect(importAttempts).toBe(1); expect(h.button("确认导入文档").disabled).toBe(true); h.dispose();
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
  await confirm(h, "提交构建任务"); expect(h.page.node.textContent).toContain("冲突"); expect(h.byId("managed-kb").value).toBe(kbId); h.dispose();
});

test("late KB, job and account responses cannot restore private content", async () => {
  const f = fixture(), late = deferred<any>(), lateJob = deferred<any>();
  const h = await setup(async (path, options) => path === P + "/kbs/" + otherId ? late.promise : path === P + "/jobs/" + jobId ? lateJob.promise : f.handler(path, options)); f.setJob(job); await h.page.refresh(); await choose(h); h.button("查看任务 " + jobId).click(); await flush(); await choose(h, otherId); await choose(h); late.resolve({ ...kb, kb_id: otherId, name: "PRIVATE LATE" }); lateJob.resolve({ job: { ...job, error_message: "PRIVATE JOB" } }); await flush(); expect(h.page.node.textContent).not.toContain("PRIVATE");
  const old = h.page.node; h.dispose(); expect(old.textContent).toBe(""); expect(writes(h)).toHaveLength(0);
});

test("history is metadata-only after revocation; originals never masquerade as JSON downloads", async () => {
  const f = fixture(); f.setRevision(1); const h = await setup(f.handler); await h.page.refresh(); await choose(h); h.button("历史 notes.md").click(); await flush(); expect(h.page.node.textContent).toContain(version.sha256); expect(h.button("下载原件 notes.md").disabled).toBe(false);
  await confirm(h, "撤销文档 notes.md"); expect(h.page.node.textContent).toContain("revoked"); h.button("历史 notes.md").click(); await flush(); expect(h.page.node.textContent).toContain("禁止读取正文"); expect(h.calls.some(c => c.path.includes("/originals/"))).toBe(false); h.dispose();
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
  const h = await setup(async (path, options) => { if (path.endsWith("/import")) throw { status: 409 }; return f.handler(path, options); }); await h.page.refresh(); await choose(h); await recover(h); await confirm(h, "继续导入"); expect(writes(h)[0]?.options.body).toEqual({ command_id: ledgerCommand, expected_revision: 4 }); h.button("检查暂存").click(); await flush(); await h.page.refresh(); expect(h.button("继续导入").disabled).toBe(true); expect(h.page.node.textContent).toContain("重新暂存"); expect(writes(h)).toHaveLength(1); expect(h.byId("managed-kb").value).toBe(kbId); h.dispose();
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
  const h = await setup(async (path, options) => { if (down) throw { status: 503 }; if (path === P + "/capabilities") return { schema_version: "knowloom.managed-capabilities.v1", features: ["kb.list", "kb.get"] }; return f.handler(path, options); }); await h.page.refresh(); await choose(h); h.button("读取可关联 Agent").click(); await flush(); expect(h.calls.some(c => c.path === "/agents")).toBe(false); down = true; await h.page.refresh(); expect(h.button("创建知识库").disabled || h.page.node.textContent.includes("不可用")).toBe(true); h.dispose();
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

// --- 我的 KB 来源 / 平台共享给我的 ---
const visibleRows = [
  { ref: "self-kb", source: "self", sourceId: "self", label: "self", kbId: "self-kb", name: "Self", queryable: true, docs: 1 },
  { ref: "p:k1/kb-a", source: "provisioned", sourceId: "p:k1", label: "Platform docs", kbId: "kb-a", name: "Shared A", queryable: true, docs: 7 },
  { ref: "p:k1/kb-b", source: "provisioned", sourceId: "p:k1", label: "Platform docs", kbId: "kb-b", name: "Shared B", queryable: false, docs: 2 },
];
async function sourcesSetup(initial: any[] = [{ sourceId: "mine", label: "My KL", url: "https://kl.example.org:8443/mcp", tokenConfigured: true }], testResult: any = { ok: true, kbs: [{ kbId: "x", name: "Remote X", queryable: true, docs: 3 }] }) {
  let list = [...initial]; const base = fixture().handler;
  const h = await setup(async (path: string, options?: any) => {
    if (path === "/knowledge/visible") return { kbs: visibleRows, sources: [] };
    if (path === "/knowledge/sources") return { sources: list };
    if (path.startsWith("/knowledge/sources/") && path.endsWith("/test")) return testResult;
    if (path.startsWith("/knowledge/sources/")) {
      const id = decodeURIComponent(path.split("/")[3]!);
      if (options?.method === "DELETE") { list = list.filter(x => x.sourceId !== id); return {}; }
      const exists = list.some(x => x.sourceId === id); list = [...list.filter(x => x.sourceId !== id), { sourceId: id, label: options.body.label, url: options.body.url, tokenConfigured: true }]; return { sourceId: id, created: !exists };
    }
    return base(path, options);
  });
  await h.page.refresh(); await flush(); return h;
}
test("sources section lists own sources and read-only platform shares grouped by label", async () => {
  const h = await sourcesSetup();
  const text = h.page.node.textContent;
  expect(text).toContain("My KL"); expect(text).toContain("mine"); expect(text).toContain("kl.example.org:8443"); expect(text).not.toContain("/mcp"); expect(text).toContain("令牌已配置");
  expect(text).toContain("Platform docs"); expect(text).toContain("Shared A · 7 篇"); expect(text).toContain("Shared B · 2 篇 · 不可检索"); expect(text).not.toContain("Self ·");
  h.dispose();
});
test("add source sends PUT with token; edit keeps sourceId immutable and omits blank token", async () => {
  const h = await sourcesSetup();
  h.button("添加来源").click(); await flush();
  h.input("managed-source-form-sourceId", "second"); h.input("managed-source-form-label", "Second"); h.input("managed-source-form-url", "https://two.example.org/mcp"); h.input("managed-source-form-token", "secret");
  h.button("保存来源").click(); await flush();
  expect(writes(h).at(-1)).toEqual({ path: "/knowledge/sources/second", options: { method: "PUT", body: { label: "Second", url: "https://two.example.org/mcp", token: "secret" } } });
  expect(h.page.node.textContent).toContain("Second");
  const editButtons = h.page.node.querySelectorAll("button").filter((b: any) => b.textContent === "编辑"); editButtons[0].click(); await flush();
  expect(h.byId("managed-source-form-sourceId").disabled).toBe(true); expect(h.page.node.textContent).toContain("留空则保持不变");
  h.input("managed-source-form-label", "Renamed"); h.button("保存来源").click(); await flush();
  const last = writes(h).at(-1)!; expect(last.path).toBe("/knowledge/sources/mine"); expect(last.options.method).toBe("PUT"); expect(last.options.body).toEqual({ label: "Renamed", url: "https://kl.example.org:8443/mcp" });
  h.dispose();
});
test("add source requires a token and a valid id client-side", async () => {
  const h = await sourcesSetup([]);
  h.button("添加来源").click(); await flush();
  h.input("managed-source-form-sourceId", "Bad Id"); h.input("managed-source-form-label", "L"); h.input("managed-source-form-url", "https://x.example.org/mcp");
  h.button("保存来源").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.input("managed-source-form-sourceId", "good"); h.button("保存来源").click(); await flush(); expect(writes(h)).toHaveLength(0); expect(h.page.node.textContent).toContain("令牌");
  h.dispose();
});
test("delete asks for confirmation and sends DELETE; cancel sends nothing", async () => {
  const h = await sourcesSetup();
  h.button("删除").click(); await flush(); h.button("取消").click(); await flush(); expect(writes(h)).toHaveLength(0);
  h.button("删除").click(); await flush(); h.button("确认删除").click(); await flush();
  expect(writes(h)).toEqual([{ path: "/knowledge/sources/mine", options: { method: "DELETE" } }]); expect(h.page.node.textContent).toContain("尚未添加自己的知识库来源");
  h.dispose();
});
test("test connection renders the KB list or a reason text", async () => {
  const ok = await sourcesSetup(); ok.button("测试连接").click(); await flush();
  expect(writes(ok)[0]).toEqual({ path: "/knowledge/sources/mine/test", options: { method: "POST" } }); expect(ok.page.node.textContent).toContain("Remote X（3 篇）"); ok.dispose();
  for (const [reason, text] of [["unauthorized", "令牌被拒绝"], ["unreachable", "无法连接"], ["invalid_response", "响应无效"]] as const) {
    const h = await sourcesSetup(undefined, { ok: false, reason }); h.button("测试连接").click(); await flush(); expect(h.page.node.textContent).toContain(text); h.dispose();
  }
});
test("an open source draft makes the page dirty", async () => {
  const h = await sourcesSetup(); h.button("添加来源").click(); await flush(); expect(h.page.isDirty()).toBe(false);
  h.input("managed-source-form-label", "typed"); expect(h.page.isDirty()).toBe(true); h.dispose();
});
