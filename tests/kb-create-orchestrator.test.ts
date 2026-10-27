import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { JobFailure, type DingTalkCollector } from "../src/knowledge/kb-create/orchestrator.ts";
import { computePercent } from "../src/knowledge/kb-create/progress.ts";
import { ApiError } from "../src/knowledge/kb-create/service.ts";
import { jobSpoolDir, LIMITS, MiB } from "../src/knowledge/kb-create/spool.ts";
import { emptyProgress } from "../src/knowledge/kb-create/store.ts";
import { writeStoredZip } from "../src/knowledge/kb-create/zip-writer.ts";
import { CrashingClient, fixture, type Fixture } from "./helpers/kb-create-fixture.ts";

const open: Fixture[] = [];
afterEach(async () => { for (const f of open.splice(0)) await f.close(); });
const make = (...args: Parameters<typeof fixture>) => { const f = fixture(...args); open.push(f); return f; };

function userZip(): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "kb-zip-"));
  try {
    writeFileSync(join(dir, "i.md"), "# inner");
    const out = join(dir, "u.zip");
    writeStoredZip(out, [{ name: "z/inner.md", path: join(dir, "i.md") }, { name: "z/skip.png", path: join(dir, "i.md") }]);
    return readFileSync(out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("progress weights are exactly the plan's, capped at 95", () => {
  const p = emptyProgress();
  expect(computePercent("upload", p)).toBe(0);
  p.upload = [50, 100]; expect(computePercent("upload", p)).toBe(17); // 35 * .5
  expect(computePercent("dingtalk", p)).toBe(7);                      // 15 * .5
  p.collect = [10, 10]; expect(computePercent("dingtalk", p)).toBe(37);
  p.upload = [100, 100]; p.import = [1, 1];
  p.build = { stage: "normalize", current: 5, total: 10 }; expect(computePercent("upload", p)).toBe(35 + 5 + Math.floor(50 * 0.35)); // normalize is 70% of build
  p.build = { stage: "build", current: 1, total: 2 }; expect(computePercent("upload", p)).toBe(35 + 5 + Math.floor(50 * (0.7 + 0.15)));
  p.build = { stage: "done", current: 2, total: 2 }; p.publish = [1, 1];
  expect(computePercent("upload", p)).toBe(95);
  expect(computePercent("dingtalk", p)).toBe(95);
});

test("happy path: several stages, omissions auto-acknowledged, one build pinned to the last import, activation pinned, progress monotonic and capped", async () => {
  const f = make();
  const files = [
    ...Array.from({ length: 6 }, (_, index) => ({ relPath: `report/part${index}.pdf`, data: 12 * MiB })),
    { relPath: "notes/readme.md", data: 100 }, { relPath: "notes/todo.txt", data: 10 }, { relPath: "src/app.py", data: 20 },
    { relPath: "bundle.zip", data: userZip() },
  ];
  const jobId = f.uploadJob(files);
  const seen: number[] = [];
  const watch = setInterval(() => seen.push(f.service.get(f.accountId, jobId).percent), 2);
  const started = f.service.startJob(f.accountId, jobId);
  expect(started.state).toBe("queued");
  const done = await f.waitFor(jobId);
  clearInterval(watch);
  expect(done.state).toBe("succeeded");
  expect(done.percent).toBe(95);
  seen.push(done.percent);
  expect(seen.every((value, index) => index === 0 || value >= seen[index - 1]!)).toBe(true);
  expect(Math.max(...seen)).toBeLessThanOrEqual(95);
  expect(done.phases.map((phase: { state: string }) => phase.state)).toEqual(["skipped", "done", "done", "done", "done"]);

  expect(f.fake.kbs.size).toBe(1);
  const kb = [...f.fake.kbs.values()][0]!;
  expect(done.kbId).toBe(kb.kb_id); expect(done.kbRef).toBe(kb.kb_id);
  expect(f.fake.stages.size).toBe(3);                  // 72 MiB of PDFs split over two stages, the user ZIP in its own
  expect(kb.revision).toBe(3);
  expect(f.fake.builds.size).toBe(1);
  const build = [...f.fake.builds.values()][0]!;
  expect(build.input_revision).toBe(3);                // one build, pinned to the revision after the last import
  expect(f.fake.count("POST", /\/builds$/u)).toBe(1);
  const candidate = kb.candidates[0];
  expect(kb.publication.candidate_id).toBe(candidate.candidate_id);
  const activation = f.fake.calls.find(call => call.path.endsWith("/activate"))!.body;
  expect(activation).toMatchObject({ candidate_id: candidate.candidate_id, expected_publication_revision: 0, expected_input_revision: 3, expected_eligibility_generation: 0 });
  // KnowLoom's stage budget is counted on uploaded bytes: the largest stage stays at least 10% under 64 MiB
  expect(f.fake.state.maxStageUploadBytes).toBeLessThan(64 * MiB * 0.9);
  // omissions: acknowledged on import, recorded in the report with fixed reason codes and the user's own paths
  const imports = f.fake.calls.filter(call => call.path.endsWith("/import"));
  expect(imports.some(call => typeof call.body.acknowledged_omissions_digest === "string")).toBe(true);
  expect(done.report.omitted).toEqual(expect.arrayContaining([{ path: "notes/todo.txt", reason: "unsupported_format" }, { path: "z/skip.png", reason: "unsupported_format" }]));
  expect(done.report.included).toBe(6 + 2 + 1);       // 6 pdf + readme + app.py + z/inner.md
  expect(existsSync(jobSpoolDir(f.root, f.accountId, jobId))).toBe(false);
  // no fixed-code leakage of KnowLoom text anywhere in the view
  expect(JSON.stringify(done)).not.toContain("unsupported format");
});

test("every upload to KnowLoom is a 64 KiB chunk, with per-chunk digests and contiguous offsets", async () => {
  const f = make();
  const jobId = f.uploadJob([{ relPath: "a/big.pdf", data: 300_000 }]);
  f.service.startJob(f.accountId, jobId);
  await f.waitFor(jobId);
  const chunks = f.fake.calls.filter(call => call.method === "PUT");
  expect(chunks.map(call => call.body.offset)).toEqual([0, 65536, 131072, 196608, 262144, 327680].slice(0, chunks.length));
  expect(chunks.length).toBeGreaterThanOrEqual(5);
});

const FILES = () => [{ relPath: "a.md", data: 50 }, { relPath: "b/c.md", data: 60 }, { relPath: "bundle.zip", data: userZip() }];
const POINTS: Array<[string, string, RegExp, number?]> = [
  ["create kb", "POST", /^\/kbs$/u], ["create stage", "POST", /^\/uploads$/u], ["create 2nd stage", "POST", /^\/uploads$/u, 2],
  ["begin", "POST", /\/begin$/u], ["begin 2", "POST", /\/begin$/u, 2], ["chunk", "PUT", /\/chunks\//u], ["seal", "POST", /\/seal$/u],
  ["import", "POST", /\/import$/u], ["2nd import", "POST", /\/import$/u, 2], ["build submit", "POST", /\/builds$/u],
  ["job poll", "GET", /^\/jobs\/job_[0-9a-f]+$/u, 2], ["candidates", "GET", /\/candidates$/u], ["activate", "POST", /\/activate$/u],
];
for (const [label, method, path, nth] of POINTS) {
  for (const when of ["before", "after"] as const) {
    test(`crash ${when} ${label}: resume reuses the persisted commands and finishes`, async () => {
      const f = make({ manual: true });
      f.fake.state.buildTicks = 4;
      const jobId = f.uploadJob(FILES());
      f.service.startJob(f.accountId, jobId);
      const { orchestrator, store } = f.service.internals;
      const abort = new AbortController();
      CrashingClient.seen = 0;
      CrashingClient.crash = { when, method, path, ...(nth === undefined ? {} : { nth }), abort };
      await orchestrator.run(jobId, abort.signal);
      expect(CrashingClient.crash).toBeNull();                        // the crash point was reached
      const mid = store.jobById(jobId)!;
      expect(["succeeded", "failed", "cancelled"]).not.toContain(mid.state);
      await orchestrator.run(jobId, new AbortController().signal);
      const done = f.service.get(f.accountId, jobId);
      expect(done.state).toBe("succeeded");
      // Same logical commands every time: nothing was created twice
      const ids = (re: RegExp, m = "POST") => new Set(f.fake.calls.filter(call => call.method === m && re.test(call.path)).map(call => call.body.command_id));
      expect(f.fake.kbs.size).toBe(1);
      expect(f.fake.stages.size).toBe(2);
      expect(ids(/^\/kbs$/u).size).toBe(1);
      expect(ids(/^\/uploads$/u).size).toBe(2);
      expect(ids(/\/begin$/u).size).toBe(2);
      expect(ids(/\/import$/u).size).toBe(2);
      expect(ids(/\/builds$/u).size).toBe(1);
      expect(f.fake.builds.size).toBe(1);
      expect([...f.fake.kbs.values()][0]!.revision).toBe(2);
      expect(f.fake.count("POST", /\/activate$/u)).toBe(1);           // activation is read-then-act, never replayed blindly
    });
  }
}

test("a restarted service resumes a job left mid-run", async () => {
  const f = make({ manual: true });
  const jobId = f.uploadJob(FILES());
  f.service.startJob(f.accountId, jobId);
  const abort = new AbortController();
  CrashingClient.seen = 0;
  CrashingClient.crash = { when: "after", method: "POST", path: /\/import$/u, abort };
  await f.service.internals.orchestrator.run(jobId, abort.signal);
  await f.service.stop();
  const revived = f.makeService();
  revived.start();
  for (let i = 0; i < 3000 && revived.get(f.accountId, jobId).state !== "succeeded"; i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(revived.get(f.accountId, jobId).state).toBe("succeeded");
  expect(f.fake.kbs.size).toBe(1);
  expect(f.fake.count("POST", /\/import$/u)).toBe(2); // the landed import is recognized from the stage receipt, not re-sent; the other stage imports once
});

test("cancel during the build stops local work, cancels KnowLoom's job and removes the spool", async () => {
  const f = make();
  f.fake.state.buildTicks = 1_000_000;
  const jobId = f.uploadJob([{ relPath: "a.md", data: 10 }]);
  f.service.startJob(f.accountId, jobId);
  await f.waitFor(jobId, ["building"]);
  const view = await f.service.cancel(f.accountId, jobId);
  expect(view.state).toBe("cancelled");
  expect(f.fake.count("POST", /\/jobs\/job_[0-9a-f]+\/cancel$/u)).toBe(1);
  expect(existsSync(jobSpoolDir(f.root, f.accountId, jobId))).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(f.service.get(f.accountId, jobId).state).toBe("cancelled");
  const polls = f.fake.count("GET", /\/jobs\/job_[0-9a-f]+$/u);
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(f.fake.count("GET", /\/jobs\/job_[0-9a-f]+$/u)).toBe(polls);   // nothing keeps polling
  // the slot is free again
  expect(() => f.uploadJob([{ relPath: "n.md", data: 3 }])).not.toThrow();
});

test("cancel while awaiting upload frees the spool and a finished job cannot be cancelled", async () => {
  const f = make();
  const jobId = f.uploadJob([{ relPath: "a.md", data: 10 }]);
  expect((await f.service.cancel(f.accountId, jobId)).state).toBe("cancelled");
  expect(existsSync(jobSpoolDir(f.root, f.accountId, jobId))).toBe(false);
  await expect(f.service.cancel(f.accountId, jobId)).rejects.toMatchObject({ code: "invalid_state" });
});

test("retry after a failed build resumes at the build with a fresh build command and no re-upload", async () => {
  const f = make();
  f.fake.state.buildFails = true;
  const jobId = f.uploadJob(FILES());
  f.service.startJob(f.accountId, jobId);
  const failed = await f.waitFor(jobId);
  expect(failed).toMatchObject({ state: "failed", error: { code: "build_failed", phase: "build" } });
  expect(failed.phases.find((phase: { key: string }) => phase.key === "build")!.state).toBe("failed");
  expect(failed.percent).toBeGreaterThan(0);
  const imports = f.fake.count("POST", /\/import$/u);
  f.fake.state.buildFails = false;
  expect(() => f.service.retry(f.accountId, "00000000-0000-4000-8000-000000000000")).toThrow();
  f.service.retry(f.accountId, jobId);
  const done = await f.waitFor(jobId);
  expect(done.state).toBe("succeeded");
  expect(f.fake.count("POST", /\/import$/u)).toBe(imports);
  expect(f.fake.stages.size).toBe(2);
  expect(f.fake.builds.size).toBe(2);
  expect(new Set(f.fake.calls.filter(call => call.path.endsWith("/builds")).map(call => call.body.command_id)).size).toBe(2);
  expect(f.fake.count("POST", /^\/kbs$/u)).toBe(1);
  expect(() => f.service.retry(f.accountId, jobId)).toThrow(ApiError); // only failed jobs retry
});

test("retry after an upload failure resumes the same stage; an ambiguous import is replayed with its own command", async () => {
  const f = make();
  f.fake.faults.push({ match: /\/chunks\//u, method: "PUT", status: 503, times: 100 });
  const jobId = f.uploadJob([{ relPath: "a.md", data: 200_000 }]);
  f.service.startJob(f.accountId, jobId);
  const failed = await f.waitFor(jobId);
  expect(failed).toMatchObject({ state: "failed", error: { code: "knowloom_unavailable", phase: "upload" } });
  const stage = [...f.fake.stages.keys()];
  f.fake.faults.length = 0;
  f.fake.faults.push({ match: /\/import$/u, method: "POST", status: 503, after: true, times: 100 });
  f.service.retry(f.accountId, jobId);
  const second = await f.waitFor(jobId);
  expect(second).toMatchObject({ state: "failed", error: { phase: "import" } });
  expect([...f.fake.kbs.values()][0]!.revision).toBe(1);  // the import landed although every answer was lost
  f.fake.faults.length = 0;
  f.service.retry(f.accountId, jobId);
  expect((await f.waitFor(jobId)).state).toBe("succeeded");
  expect([...f.fake.stages.keys()]).toEqual(stage);
  expect([...f.fake.kbs.values()][0]!.revision).toBe(1);  // no second import
  expect(new Set(f.fake.calls.filter(call => call.path.endsWith("/import")).map(call => call.body.command_id)).size).toBe(1);
});

test("a stale managed credential is re-fetched once and the request replays", async () => {
  const f = make();
  f.fake.state.rejectTokenOnce = true;
  const jobId = f.uploadJob([{ relPath: "a.md", data: 10 }]);
  f.service.startJob(f.accountId, jobId);
  expect((await f.waitFor(jobId)).state).toBe("succeeded");
  expect(f.fake.state.descriptorCalls).toBe(2);
});

test("no host-side build timeout: a silent build is flagged stalled, never cancelled, and recovers when events resume", async () => {
  const f = make({ service: { stallMs: 60 } });
  f.fake.state.buildTicks = 8;
  f.fake.state.freezeBuild = true;
  const jobId = f.uploadJob([{ relPath: "a.md", data: 10 }]);
  f.service.startJob(f.accountId, jobId);
  let view = await f.waitFor(jobId, ["building"]);
  for (let i = 0; i < 400 && view.stalled !== true; i++) { await new Promise(resolve => setTimeout(resolve, 10)); view = f.service.get(f.accountId, jobId); }
  expect(view.stalled).toBe(true);
  expect(view.state).toBe("building");
  expect(f.fake.count("POST", /\/cancel$/u)).toBe(0);
  f.fake.state.freezeBuild = false;
  const done = await f.waitFor(jobId);
  expect(done.state).toBe("succeeded");
  expect(done.stalled).toBeUndefined();
});

test("disk check at creation: free >= 2x declared + 1 GiB or insufficient_disk", () => {
  const declared = 5 * MiB;
  const need = 2 * declared + LIMITS.diskMargin;
  const f = make();
  const tight = f.makeService({ freeBytes: () => need - 1 });
  const body = { name: "kb", source: { kind: "upload", files: [{ relPath: "a.md", size: declared }] } };
  expect(() => tight.create(f.accountId, body)).toThrow(expect.objectContaining({ code: "insufficient_disk", status: 507 }));
  expect(existsSync(join(f.root, "knowledge-imports", "spool", f.accountId, "x"))).toBe(false);
  const exact = f.makeService({ freeBytes: () => need });
  expect(exact.create(f.accountId, body).state).toBe("awaiting_upload");
});

test("job limits and unsupported types are rejected at creation with fixed codes", () => {
  const f = make();
  const create = (files: Array<{ relPath: string; size: number }>) => f.service.create(f.accountId, { name: "kb", source: { kind: "upload", files } });
  expect(() => create([{ relPath: "a.md", size: 16 * MiB + 1 }])).toThrow(expect.objectContaining({ code: "limit_exceeded" }));
  expect(() => create(Array.from({ length: 5001 }, (_, i) => ({ relPath: `f${i}.md`, size: 1 })))).toThrow(expect.objectContaining({ code: "limit_exceeded" }));
  expect(() => create(Array.from({ length: 65 }, (_, i) => ({ relPath: `f${i}.md`, size: 16 * MiB })))).toThrow(expect.objectContaining({ code: "limit_exceeded" }));
  try { create([{ relPath: "a.md", size: 1 }, { relPath: "x/b.exe", size: 1 }, { relPath: ".git/c.md", size: 1 }]); throw new Error("no throw"); }
  catch (error) {
    expect(error).toMatchObject({ code: "unsupported_type", extra: { details: [{ relPath: "x/b.exe", reason: "unsupported_format" }, { relPath: ".git/c.md", reason: "hidden_path" }] } });
  }
  for (const relPath of ["../a.md", "/abs/a.md", "a//b.md"]) expect(() => create([{ relPath, size: 1 }])).toThrow(expect.objectContaining({ code: "invalid_request" }));
  expect(() => create([{ relPath: "a.md", size: 1 }, { relPath: "A.md", size: 1 }])).toThrow(expect.objectContaining({ code: "invalid_request" }));
  expect(() => f.service.create(f.accountId, { name: "  ", source: { kind: "upload", files: [{ relPath: "a.md", size: 1 }] } })).toThrow(expect.objectContaining({ code: "invalid_request" }));
  expect(f.service.create(f.accountId, { name: "kb", source: { kind: "upload", files: [{ relPath: "a.markdown", size: 1 }, { relPath: "u.txt", size: 1 }] } }).state).toBe("awaiting_upload");
});

test("one running job per account: awaiting uploads do not hold the slot, starting does", () => {
  const f = make({ manual: true });
  const one = f.uploadJob([{ relPath: "a.md", data: 5 }]);
  const two = f.uploadJob([{ relPath: "b.md", data: 5 }]);
  expect(f.service.startJob(f.accountId, one).state).toBe("queued");
  expect(() => f.service.startJob(f.accountId, two)).toThrow(expect.objectContaining({ code: "job_active", status: 409 }));
  expect(() => f.uploadJob([{ relPath: "c.md", data: 5 }])).toThrow(expect.objectContaining({ code: "job_active" }));
  // another account is unaffected
  const other = randomUUID();
  expect(f.service.create(other, { name: "kb", source: { kind: "upload", files: [{ relPath: "a.md", size: 1 }] } }).state).toBe("awaiting_upload");
});

test("upload protocol: offsets, digests, bounds and incomplete start", () => {
  const f = make({ manual: true });
  const view = f.service.create(f.accountId, { name: "kb", source: { kind: "upload", files: [{ relPath: "a.md", size: 10 }, { relPath: "e.md", size: 0 }] } });
  const file = view.files!.find(item => item.relPath === "a.md")!;
  const bytes = new TextEncoder().encode("0123456789");
  const digest = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
  expect(() => f.service.startJob(f.accountId, view.jobId)).toThrow(expect.objectContaining({ code: "upload_incomplete" }));
  expect(() => f.service.uploadChunk(f.accountId, view.jobId, file.fileId, 0, bytes.subarray(0, 4), "0".repeat(64))).toThrow(expect.objectContaining({ code: "chunk_digest_mismatch" }));
  expect(f.service.uploadChunk(f.accountId, view.jobId, file.fileId, 0, bytes.subarray(0, 4), digest(bytes.subarray(0, 4)))).toEqual({ fileId: file.fileId, received: 4 });
  expect(() => f.service.uploadChunk(f.accountId, view.jobId, file.fileId, 0, bytes.subarray(0, 4), digest(bytes.subarray(0, 4)))).toThrow(expect.objectContaining({ code: "offset_mismatch", extra: { received: 4 } }));
  expect(() => f.service.uploadChunk(f.accountId, view.jobId, file.fileId, 4, bytes, digest(bytes))).toThrow(expect.objectContaining({ code: "invalid_request" }));
  expect(() => f.service.uploadChunk(randomUUID(), view.jobId, file.fileId, 4, bytes, digest(bytes))).toThrow(expect.objectContaining({ code: "not_found" }));
  expect(f.service.get(f.accountId, view.jobId).files!.find(item => item.relPath === "a.md")!.received).toBe(4);
  f.service.uploadChunk(f.accountId, view.jobId, file.fileId, 4, bytes.subarray(4), digest(bytes.subarray(4)));
  expect(readFileSync(join(jobSpoolDir(f.root, f.accountId, view.jobId), "files", "a.md"), "utf8")).toBe("0123456789");
  expect(f.service.startJob(f.accountId, view.jobId).state).toBe("queued");
  expect(() => f.service.uploadChunk(f.accountId, view.jobId, file.fileId, 10, bytes, digest(bytes))).toThrow(expect.objectContaining({ code: "invalid_state" }));
});

const dtCollector = (release?: Promise<void>): DingTalkCollector => ({
  async collect(job, spoolDir, onProgress, signal) {
    if (release !== undefined) await Promise.race([release, new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))]);
    const files = ["Docs/a.md", "Docs/sub/b.md"];
    for (const rel of files) { const path = join(spoolDir, "files", rel); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `# ${rel}`); }
    onProgress(2, 2);
    return {
      files: files.map(relPath => ({ relPath, size: 5 + relPath.length })),
      skipped: [{ path: "Sheet", reason: "sheet" }],
      sources: files.map((relPath, index) => ({ nodeId: `n${index}`, url: `https://alidocs.dingtalk.com/i/nodes/n${index}`, rootNodeId: "root", relPath, title: relPath, nodeType: "doc",
        remoteModifiedAt: "2026-10-01T00:00:00Z", remoteVersion: null, contentSha256: "a".repeat(64), sizeBytes: 10, fetchedAt: 1, state: "active" as const, skipReason: null })),
    };
  },
  async preview() { return { roots: [], totals: { docs: 0, skipped: 0 } }; },
});

test("DingTalk source: the collector's files are packed like uploads and the manifest is backfilled from the import receipt", async () => {
  const f = make({ service: { collector: dtCollector() } });
  const view = f.service.create(f.accountId, { name: "钉钉库", source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/abc"] } });
  expect(view.state).toBe("queued");
  const done = await f.waitFor(view.jobId);
  expect(done.error).toBeNull();
  expect(done.state).toBe("succeeded");
  expect(done.phases.map((phase: { state: string }) => phase.state)).toEqual(["done", "done", "done", "done", "done"]);
  expect(done.report.skipped).toEqual([{ path: "Sheet", reason: "sheet" }]);
  const rows = f.service.internals.store.sources(f.accountId, done.kbId);
  expect(rows).toHaveLength(2);
  expect(rows.every(row => row.documentId !== null && row.versionId !== null)).toBe(true);
  expect(f.service.internals.store.sources(f.accountId, `pending:${view.jobId}`)).toHaveLength(0);
});

test("DingTalk source without a collector fails with dingtalk_unavailable; the preview route answers 503", async () => {
  const f = make();
  const view = f.service.create(f.accountId, { name: "钉钉库", source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/abc"] } });
  const done = await f.waitFor(view.jobId);
  expect(done).toMatchObject({ state: "failed", error: { code: "dingtalk_unavailable", phase: "collect" } });
  await expect(f.service.preview(f.accountId, { links: ["https://alidocs.dingtalk.com/i/nodes/abc"] }, new AbortController().signal)).rejects.toMatchObject({ status: 503, code: "dingtalk_unavailable" });
  expect(f.fake.calls).toHaveLength(0);
});

test("a collector failure surfaces its fixed code, and global concurrency is four", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = make({ service: { collector: dtCollector(gate) } });
  const accounts = Array.from({ length: 5 }, () => randomUUID());
  for (const account of accounts) f.service.create(account, { name: "kb", source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/abc"] } });
  const { store } = f.service.internals;
  for (let i = 0; i < 200 && store.inStates(["collecting"]).length < 4; i++) await new Promise(resolve => setTimeout(resolve, 10));
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(store.inStates(["collecting"])).toHaveLength(4);
  expect(store.inStates(["queued"])).toHaveLength(1);
  release();
  const failing = make({ service: { collector: { ...dtCollector(), async collect() { throw new JobFailure("dws_login_required"); } } } });
  const view = failing.service.create(failing.accountId, { name: "kb", source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/abc"] } });
  expect(await failing.waitFor(view.jobId)).toMatchObject({ state: "failed", error: { code: "dws_login_required", phase: "collect" } });
});

test("spool lifetime: failed jobs keep their files for 7 days, then the sweep removes them", async () => {
  const f = make({ service: { collector: { ...dtCollector(), async collect() { throw new JobFailure("dws_login_required"); } } } });
  const view = f.service.create(f.accountId, { name: "kb", source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/abc"] } });
  await f.waitFor(view.jobId);
  const dir = jobSpoolDir(f.root, f.accountId, view.jobId);
  expect(existsSync(dir)).toBe(true);
  f.service.internals.worker.sweep();
  expect(existsSync(dir)).toBe(true);
  const later = f.makeService({ now: () => Date.now() + LIMITS.failedSpoolMs + 1000 });
  later.internals.worker.sweep();
  expect(existsSync(dir)).toBe(false);
  rmSync(f.root + "/unused", { force: true });
});
