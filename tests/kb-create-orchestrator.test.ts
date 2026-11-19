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

test("creation sharing opt-in is durable and applied only to the account's created KB before build", async () => {
  const offered: Array<[string, string]> = [];
  const f = make({ service: { setDiscoverable: (owner, kbId) => { offered.push([owner, kbId]); } } });
  const job = f.service.create(f.accountId, { name: "可共享", discoverable: true, source: { kind: "upload", files: [{ relPath: "a.md", size: 0 }] } });
  expect(f.service.internals.store.jobById(job.jobId)?.ctx.discoverable).toBe(true);
  expect(offered).toEqual([]);
  f.service.startJob(f.accountId, job.jobId);
  const done = await f.waitFor(job.jobId);
  expect(done.state).toBe("succeeded");
  expect(offered).toEqual([[f.accountId, done.kbId]]);
  expect(done.discoverable).toBe(true);
  expect(f.service.internals.store.jobById(job.jobId)?.ctx.offerApplied).toBe(true);
});

test("creation does not offer private KBs or accept a non-boolean sharing flag", async () => {
  const offered: string[] = [];
  const f = make({ service: { setDiscoverable: (_owner, kbId) => { offered.push(kbId); } } });
  const source = { kind: "upload", files: [{ relPath: "a.md", size: 0 }] };
  expect(() => f.service.create(f.accountId, { name: "invalid", source, discoverable: "true" })).toThrow(ApiError);
  const job = f.service.create(f.accountId, { name: "private", source });
  f.service.startJob(f.accountId, job.jobId);
  expect((await f.waitFor(job.jobId)).state).toBe("succeeded");
  expect(offered).toEqual([]);
  expect(() => f.service.create(f.accountId, { name: "append", source, targetKbId: "kb_" + "a".repeat(32), discoverable: true })).toThrow(ApiError);
});

test("failed discovery setup can be retried without re-uploading or creating a second knowledge base", async () => {
  let fail = true;
  const f = make({ service: { setDiscoverable: () => { if (fail) throw new Error("temporarily unavailable"); } } });
  const job = f.service.create(f.accountId, { name: "recover", discoverable: true, source: { kind: "upload", files: [{ relPath: "a.md", size: 0 }] } });
  f.service.startJob(f.accountId, job.jobId);
  const failed = await f.waitFor(job.jobId);
  expect(failed.error).toEqual({ code: "sharing_unavailable", phase: "build" });
  expect(f.fake.builds.size).toBe(0);
  fail = false;
  f.service.retry(f.accountId, job.jobId);
  const done = await f.waitFor(job.jobId);
  expect(done.state).toBe("succeeded");
  expect(done.kbId).toBe(failed.kbId);
  expect(f.fake.kbs.size).toBe(1);
});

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
  expect(failed.report.includedFiles ?? []).toEqual([]);
  expect(failed.report.omitted).toEqual(expect.arrayContaining([
    { path: "a.md", reason: "build_failed" },
    { path: "b/c.md", reason: "build_failed" },
    { path: "z/inner.md", reason: "build_failed" },
    { path: "z/skip.png", reason: "unsupported_format" },
  ]));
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

test("discard cleans only the failed creation's stages and never an append to an existing KB", async () => {
  const f = make();
  f.fake.faults.push({ match: /\/chunks\//u, method: "PUT", status: 503, times: 100 });
  const jobId = f.uploadJob([{ relPath: "a.md", data: 200_000 }]);
  f.service.startJob(f.accountId, jobId);
  const failed = await f.waitFor(jobId);
  expect(failed).toMatchObject({ state: "failed", createdKb: true });
  const ownStage = [...f.fake.stages.values()][0]!;
  const otherStageId = randomUUID();
  f.fake.stages.set(otherStageId, { ...ownStage, stage_id: otherStageId });
  const original = f.service.internals.store.jobById(jobId)!;
  f.service.internals.store.update(jobId, { ctx: { ...original.ctx, targetKbId: failed.kbId! } }, Date.now());
  expect(f.service.get(f.accountId, jobId).createdKb).toBe(false);
  await expect(f.service.discard(f.accountId, jobId)).rejects.toMatchObject({ code: "invalid_state" });
  expect(f.fake.count("POST", /\/abort$/u)).toBe(0);
  f.service.internals.store.update(jobId, { ctx: original.ctx }, Date.now());
  expect((await f.service.discard(f.accountId, jobId)).state).toBe("cancelled");
  expect(ownStage.state).toBe("aborted");
  expect(f.fake.stages.get(otherStageId)!.state).toBe("open");
  expect((await f.service.discard(f.accountId, jobId)).state).toBe("cancelled");
  expect(f.fake.count("POST", /\/abort$/u)).toBe(1);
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

test("a DingTalk source whose every document is skipped fails with nothing_to_import and still reports why", async () => {
  const skippedOnly: DingTalkCollector = {
    async collect(_job, _spoolDir, onProgress) {
      onProgress(1, 1);
      return { files: [], skipped: [{ path: "Docs/机密.md", reason: "no_permission" }], sources: [] };
    },
    async preview() { return { roots: [], totals: { docs: 0, skipped: 0 } }; },
  };
  const f = make({ service: { collector: skippedOnly } });
  const view = f.service.create(f.accountId, { name: "空库", source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/abc"] } });
  const done = await f.waitFor(view.jobId);
  expect(done).toMatchObject({ state: "failed", error: { code: "nothing_to_import", phase: "collect" } });
  expect(done.report!.skipped).toEqual([{ path: "Docs/机密.md", reason: "no_permission" }]);
  const collect = done.phases.find((phase: { key: string }) => phase.key === "collect")!;
  expect(collect).toMatchObject({ state: "failed", done: 1, total: 1, skipped: 1 });
});

test("DingTalk retry recollects after all sources were denied", async () => {
  let permitted = false;
  let collects = 0;
  const base = dtCollector();
  const collector: DingTalkCollector = { ...base, async collect(...args) {
    collects++;
    if (!permitted) return { files: [], skipped: [{ path: "Docs/a.md", reason: "no_permission" }], sources: [] };
    return base.collect(...args);
  } };
  const f = make({ manual: true, service: { collector } });
  const { orchestrator, store } = f.service.internals;
  const jobId = f.service.create(f.accountId, { name: "kb", source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
  await orchestrator.run(jobId, new AbortController().signal);
  expect(f.service.get(f.accountId, jobId)).toMatchObject({ state: "failed", error: { code: "nothing_to_import" } });
  permitted = true;
  f.service.retry(f.accountId, jobId);
  await orchestrator.run(jobId, new AbortController().signal);
  const done = f.service.get(f.accountId, jobId);
  expect(done.state).toBe("succeeded");
  expect(collects).toBe(2);
  expect(done.report!.skipped.some(item => item.reason === "no_permission")).toBe(false);
  expect(store.sources(f.accountId, done.kbId!).every(row => row.documentId && row.versionId)).toBe(true);
});

for (const reason of ["no_permission", "unsupported"] as const) {
  test(`DingTalk append with all sources skipped for ${reason} fails without changing existing sources`, async () => {
    let skipped = false;
    const base = dtCollector();
    const collector: DingTalkCollector = {
      ...base,
      async collect(...args) {
        if (!skipped) return base.collect(...args);
        return { files: [], skipped: [{ path: "Docs/a.md", reason }], sources: [] };
      },
    };
    const f = make({ manual: true, service: { collector } });
    const { orchestrator, store } = f.service.internals;
    const create = (targetKbId?: string) => f.service.create(f.accountId, { name: "kb", targetKbId, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
    const first = create();
    await orchestrator.run(first, new AbortController().signal);
    const kbId = f.service.get(f.accountId, first).kbId as string;
    const before = store.sources(f.accountId, kbId);
    skipped = true;
    const second = create(kbId);
    await orchestrator.run(second, new AbortController().signal);
    expect(f.service.get(f.accountId, second)).toMatchObject({ state: "failed", error: { code: "nothing_to_import", phase: "collect" }, report: { skipped: [{ path: "Docs/a.md", reason }] } });
    expect(store.sources(f.accountId, kbId)).toEqual(before);
  });
}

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

test("append to an existing knowledge base: a same-named document is revoked after the new version is imported", async () => {
  const f = make();
  const first = f.uploadJob([{ relPath: "guide.md", data: 40 }, { relPath: "other.md", data: 30 }]);
  f.service.startJob(f.accountId, first);
  const created = await f.waitFor(first);
  expect(created.state).toBe("succeeded");
  const kbId = created.kbId as string;
  expect([...f.fake.kbs.get(kbId)!.docs.values()].map(doc => doc.filename).sort()).toEqual(["guide.md", "other.md"]);

  const second = f.uploadJob([{ relPath: "guide.md", data: 90 }, { relPath: "fresh.md", data: 20 }], "测试 KB", kbId);
  f.service.startJob(f.accountId, second);
  const done = await f.waitFor(second);
  expect(done.error).toBeNull();
  expect(done.state).toBe("succeeded");
  expect(done.kbId).toBe(kbId);
  // exactly one knowledge base was ever created, and the append reused it
  expect(f.fake.kbs.size).toBe(1);
  expect(f.fake.count("POST", /^\/kbs$/u)).toBe(1);
  // the replaced version is gone from the eligible set instead of living beside the new one
  const documents = [...f.fake.kbs.get(kbId)!.docs.values()];
  expect(documents.filter(doc => !doc.revoked).map(doc => doc.filename).sort()).toEqual(["fresh.md", "guide.md", "other.md"]);
  expect(documents.filter(doc => doc.revoked).map(doc => doc.filename)).toEqual(["guide.md"]);
  expect(f.fake.calls.filter(call => call.path.endsWith("/revoke"))).toHaveLength(1);
  expect(f.fake.calls.findLastIndex(call => call.path.endsWith("/import"))).toBeLessThan(f.fake.calls.findIndex(call => call.path.endsWith("/revoke")));
  // the append still publishes: a rebuild is what makes the new version searchable
  expect(f.fake.calls.filter(call => call.path.endsWith("/activate"))).toHaveLength(2);
});

test("ordinary folder append replaces only the same imported path", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  const first = f.uploadJob([{ relPath: "a/guide.md", data: 40 }, { relPath: "b/guide.md", data: 30 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const before = [...f.fake.kbs.get(kbId)!.docs.values()];
  const second = f.uploadJob([{ relPath: "a/guide.md", data: 90 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(before.find(doc => doc.archive_path === "a/guide.md")!.revoked).toBe(true);
  expect(before.find(doc => doc.archive_path === "b/guide.md")!.revoked).toBe(false);
});

test("ordinary folder append distinguishes path case", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  const first = f.uploadJob([{ relPath: "a/guide.md", data: 40 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId!;
  const original = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
  const second = f.uploadJob([{ relPath: "A/guide.md", data: 30 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(original.revoked).toBe(false);
});

test("ZIP append replaces only the imported member path, not another directory or the outer ZIP name", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  const first = f.uploadJob([{ relPath: "z/inner.md", data: 40 }, { relPath: "other/inner.md", data: 30 }, { relPath: "bundle.zip.md", data: 20 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const before = [...f.fake.kbs.get(kbId)!.docs.values()];
  const second = f.uploadJob([{ relPath: "bundle.zip", data: userZip() }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(before.find(doc => doc.archive_path === "z/inner.md")!.revoked).toBe(true);
  expect(before.find(doc => doc.archive_path === "other/inner.md")!.revoked).toBe(false);
  expect(before.find(doc => doc.archive_path === "bundle.zip.md")!.revoked).toBe(false);
  const kb = f.fake.kbs.get(kbId)!;
  const build = [...f.fake.builds.values()].at(-1)!;
  expect(build.input_revision).toBe(kb.revision);
  expect(build.generation).toBe(kb.eligibility_generation);
});

test("ZIP duplicate omitted members appear only once in the report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-duplicate-zip-"));
  let zip: Buffer;
  try {
    writeFileSync(join(dir, "item"), "contents");
    writeStoredZip(join(dir, "bundle.zip"), [
      { name: "ok.md", path: join(dir, "item") },
      { name: "skip.png", path: join(dir, "item") },
      { name: "skip.png", path: join(dir, "item") },
    ]);
    zip = readFileSync(join(dir, "bundle.zip"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const f = make({ manual: true });
  const jobId = f.uploadJob([{ relPath: "bundle.zip", data: zip }]);
  f.service.startJob(f.accountId, jobId);
  await f.service.internals.orchestrator.run(jobId, new AbortController().signal);
  const done = f.service.get(f.accountId, jobId);
  expect(done.state).toBe("succeeded");
  expect(done.report!.included).toBe(1);
  expect(done.report!.omitted).toEqual([{ path: "skip.png", reason: "unsupported_format" }]);
});

test("duplicate accepted ZIP paths cannot produce an ambiguous receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-duplicate-receipt-"));
  let zip: Buffer;
  try {
    writeFileSync(join(dir, "item"), "contents");
    writeStoredZip(join(dir, "bundle.zip"), [
      { name: "same.md", path: join(dir, "item") },
      { name: "same.md", path: join(dir, "item") },
    ]);
    zip = readFileSync(join(dir, "bundle.zip"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const f = make({ manual: true });
  const jobId = f.uploadJob([{ relPath: "bundle.zip", data: zip }]);
  f.service.startJob(f.accountId, jobId);
  await f.service.internals.orchestrator.run(jobId, new AbortController().signal);
  const failed = f.service.get(f.accountId, jobId);
  expect(failed).toMatchObject({ state: "failed", error: { code: "knowloom_response_invalid", phase: "import" } });
  expect(failed.report!.omitted.map(item => item.path)).toEqual(["same.md"]);
  expect(existsSync(join(jobSpoolDir(f.root, f.accountId, jobId), "files", "bundle.zip"))).toBe(true);
});

for (const [phase, method, path] of [["upload", "PUT", /\/chunks\//u], ["import", "POST", /\/import$/u]] as const) {
  test(`${phase} failure reports each pending file once`, async () => {
    const f = make({ manual: true });
    const jobId = f.uploadJob([{ relPath: "a.md", data: 40 }, { relPath: "b.md", data: 30 }]);
    f.fake.faults.push({ match: path, method, status: 503, times: 100 });
    f.service.startJob(f.accountId, jobId);
    await f.service.internals.orchestrator.run(jobId, new AbortController().signal);
    const failed = f.service.get(f.accountId, jobId);
    expect(failed.state).toBe("failed");
    const paths = [...failed.report!.omitted, ...failed.report!.skipped].map(item => item.path).sort();
    expect(paths).toEqual(["a.md", "b.md"]);
  });
}

for (const [phase, method, path] of [["upload", "PUT", /\/chunks\//u], ["seal", "POST", /\/seal$/u], ["import", "POST", /\/import$/u]] as const) {
  test(`local replacement ${phase} failure leaves the old document active`, async () => {
    const f = make({ manual: true });
    const { orchestrator } = f.service.internals;
    const first = f.uploadJob([{ relPath: "guide.md", data: 40 }]);
    f.service.startJob(f.accountId, first);
    await orchestrator.run(first, new AbortController().signal);
    const kbId = f.service.get(f.accountId, first).kbId as string;
    const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
    const second = f.uploadJob([{ relPath: "guide.md", data: 90 }], "kb", kbId);
    f.service.startJob(f.accountId, second);
    f.fake.faults.push({ match: path, method, status: 503, times: 100 });
    await orchestrator.run(second, new AbortController().signal);
    expect(f.service.get(f.accountId, second).state).toBe("failed");
    expect(old.revoked).toBe(false);
    expect(f.fake.calls.filter(call => call.path.endsWith("/revoke"))).toHaveLength(0);
    f.fake.faults.length = 0;
    f.service.retry(f.accountId, second);
    await orchestrator.run(second, new AbortController().signal);
    expect(f.service.get(f.accountId, second).state).toBe("succeeded");
    expect(old.revoked).toBe(true);
    const kb = f.fake.kbs.get(kbId)!;
    expect([...kb.docs.values()].filter(doc => !doc.revoked)).toHaveLength(1);
    const build = [...f.fake.builds.values()].at(-1)!;
    expect([build.input_revision, build.generation]).toEqual([kb.revision, kb.eligibility_generation]);
  });
}

test("DingTalk receipts match source paths renamed during packing", async () => {
  let sha = "a".repeat(64);
  const base = dtCollector();
  const collector: DingTalkCollector = {
    ...base,
    async collect(...args) {
      const result = await base.collect(...args);
      const oldPath = join(args[1], "files", "Docs/a.md");
      writeFileSync(join(args[1], "files", "Docs/a.markdown"), readFileSync(oldPath));
      result.files[0]!.relPath = "Docs/a.markdown";
      result.sources[0]!.relPath = "Docs/a.markdown";
      result.sources[0]!.contentSha256 = sha;
      return result;
    },
  };
  const f = make({ manual: true, service: { collector } });
  const { orchestrator, store } = f.service.internals;
  const create = (targetKbId?: string) => f.service.create(f.accountId, { name: "kb", targetKbId, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
  const first = create();
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const original = store.sources(f.accountId, kbId)[0]!;
  expect(original.documentId).not.toBeNull();
  sha = "b".repeat(64);
  const second = create(kbId);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(store.sources(f.accountId, kbId)[0]).toMatchObject({ state: "active", jobId: second, contentSha256: sha });
  expect(store.sources(f.accountId, kbId)[0]!.documentId).not.toBe(original.documentId);
});

test("local replacement invalidates the DingTalk source and the next sync imports it again", async () => {
  const f = make({ manual: true, service: { collector: dtCollector() } });
  const { orchestrator, store } = f.service.internals;
  const create = (targetKbId?: string) => f.service.create(f.accountId, { name: "kb", targetKbId, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
  const first = create();
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const before = store.sources(f.accountId, kbId);
  const local = f.uploadJob([{ relPath: "Docs/a.md", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, local);
  const abort = new AbortController();
  CrashingClient.seen = 0;
  CrashingClient.crash = { when: "after", method: "POST", path: /\/revoke$/u, abort };
  await orchestrator.run(local, abort.signal);
  expect(CrashingClient.crash).toBeNull();
  await orchestrator.run(local, new AbortController().signal);
  expect(f.service.get(f.accountId, local).state).toBe("succeeded");
  expect(store.sources(f.accountId, kbId)[0]).toMatchObject({ documentId: before[0]!.documentId, state: "revoked" });
  const sync = create(kbId);
  await orchestrator.run(sync, new AbortController().signal);
  expect(f.service.get(f.accountId, sync).state).toBe("succeeded");
  const updated = store.sources(f.accountId, kbId);
  expect(updated[0]).toMatchObject({ state: "active", jobId: sync });
  expect(updated[0]!.documentId).not.toBe(before[0]!.documentId);
  expect(updated[1]).toEqual(before[1]!);
});

test("DingTalk append preserves committed sources until receipt and invalidates revoked sources", async () => {
  let refresh = false;
  const base = dtCollector();
  const collector: DingTalkCollector = {
    ...base,
    async collect(...args) {
      const result = await base.collect(...args);
      if (!refresh) return result;
      result.files = result.files.filter(file => file.relPath === "Docs/a.md");
      result.sources = result.sources.map((source, index) => index === 0
        ? { ...source, contentSha256: "b".repeat(64) }
        : { ...source, state: "skipped", skipReason: "no_permission" });
      result.skipped = [{ path: "Docs/sub/b.md", reason: "no_permission" }];
      return result;
    },
  };
  const f = make({ manual: true, service: { collector } });
  const { orchestrator, store } = f.service.internals;
  const create = (targetKbId?: string) => f.service.create(f.accountId, { name: "kb", targetKbId, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
  const first = create();
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const before = store.sources(f.accountId, kbId);
  refresh = true;
  const second = create(kbId);
  f.fake.faults.push({ match: /\/chunks\//u, method: "PUT", status: 503, times: 100 });
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("failed");
  expect(store.sources(f.accountId, kbId)).toEqual(before);
  expect(f.fake.calls.filter(call => call.path.endsWith("/revoke"))).toHaveLength(0);

  f.fake.faults.length = 0;
  f.service.retry(f.accountId, second);
  const afterImport = new AbortController();
  CrashingClient.seen = 0;
  CrashingClient.crash = { when: "after", method: "POST", path: /\/import$/u, abort: afterImport };
  await orchestrator.run(second, afterImport.signal);
  expect(CrashingClient.crash).toBeNull();
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  const updated = store.sources(f.accountId, kbId);
  expect(updated[0]).toMatchObject({ contentSha256: "b".repeat(64), state: "active", jobId: second });
  expect(updated[0]!.documentId).not.toBe(before[0]!.documentId);
  expect(updated[1]).toEqual(before[1]!);
});

test("DingTalk append preserves a changed source skipped by packing while importing another", async () => {
  let refresh = false;
  const base = dtCollector();
  const collector: DingTalkCollector = {
    ...base,
    async collect(...args) {
      const result = await base.collect(...args);
      if (refresh) {
        writeFileSync(join(args[1], "files", "Docs/a.md"), new Uint8Array(LIMITS.uploadBytes));
        result.sources = result.sources.map(source => ({ ...source, contentSha256: "b".repeat(64) }));
      }
      return result;
    },
  };
  const f = make({ manual: true, service: { collector } });
  const { orchestrator, store } = f.service.internals;
  const create = (targetKbId?: string) => f.service.create(f.accountId, { name: "kb", targetKbId, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
  const first = create();
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const before = store.sources(f.accountId, kbId);
  refresh = true;
  const second = create(kbId);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second)).toMatchObject({ state: "succeeded", report: { skipped: expect.arrayContaining([{ path: "Docs/a.md", reason: "too_large_for_archive" }]) } });
  const after = store.sources(f.accountId, kbId);
  expect(after[0]).toEqual(before[0]!);
  expect(after[1]).toMatchObject({ jobId: second, state: "active", contentSha256: "b".repeat(64) });
  expect(f.fake.kbs.get(kbId)!.docs.get(before[0]!.documentId!)!.revoked).toBe(false);
});

test("DingTalk append preserves a source rejected when the stage is sealed", async () => {
  let refresh = false;
  const base = dtCollector();
  const collector: DingTalkCollector = {
    ...base,
    async collect(...args) {
      const result = await base.collect(...args);
      if (refresh) {
        writeFileSync(join(args[1], "files", "Docs/a.txt"), "unsupported");
        result.files[0] = { relPath: "Docs/a.txt", size: 11 };
        result.sources = result.sources.map((source, index) => ({ ...source, relPath: index === 0 ? "Docs/a.txt" : source.relPath, contentSha256: "b".repeat(64) }));
      }
      return result;
    },
  };
  const f = make({ manual: true, service: { collector } });
  const { orchestrator, store } = f.service.internals;
  const create = (targetKbId?: string) => f.service.create(f.accountId, { name: "kb", targetKbId, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
  const first = create();
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const before = store.sources(f.accountId, kbId);
  refresh = true;
  const second = create(kbId);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second)).toMatchObject({ state: "succeeded", report: { omitted: expect.arrayContaining([{ path: "Docs/a.txt", reason: "unsupported_format" }]) } });
  const after = store.sources(f.accountId, kbId);
  expect(after[0]).toEqual(before[0]!);
  expect(after[1]).toMatchObject({ jobId: second, state: "active", contentSha256: "b".repeat(64) });
  expect(f.fake.kbs.get(kbId)!.docs.get(before[0]!.documentId!)!.revoked).toBe(false);
});

test("DingTalk append preserves a source whose receipt lacks its new version ID", async () => {
  let refresh = false;
  const base = dtCollector();
  const collector: DingTalkCollector = { ...base, async collect(...args) {
    const result = await base.collect(...args);
    if (refresh) result.sources = result.sources.map(source => ({ ...source, contentSha256: "b".repeat(64) }));
    return result;
  } };
  const f = make({ manual: true, service: { collector } });
  const { orchestrator, store } = f.service.internals;
  const create = (targetKbId?: string) => f.service.create(f.accountId, { name: "kb", targetKbId, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
  const first = create();
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const before = store.sources(f.accountId, kbId);
  refresh = true;
  f.fake.state.invalidReceiptPath = "Docs/a.md";
  const second = create(kbId);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second)).toMatchObject({ state: "failed", error: { code: "knowloom_response_invalid", phase: "import" } });
  expect(store.sources(f.accountId, kbId)[0]).toEqual(before[0]!);
  expect(f.fake.kbs.get(kbId)!.docs.get(before[0]!.documentId!)!.revoked).toBe(false);
  expect(existsSync(join(jobSpoolDir(f.root, f.accountId, second), "files", "Docs/a.md"))).toBe(true);
  const stage = [...f.fake.stages.values()].at(-1)!;
  const doc = [...f.fake.kbs.get(kbId)!.docs.values()].find(item => item.archive_path === "Docs/a.md" && item.document_id !== before[0]!.documentId)!;
  stage.import_receipt.documents.find((item: any) => item.archive_path === "Docs/a.md").version_id = doc.version_id;
  f.service.retry(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(f.fake.kbs.get(kbId)!.docs.get(before[0]!.documentId!)!.revoked).toBe(true);
});

test("a receipt missing an accepted document preserves the spool and permits recovery", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  const jobId = f.uploadJob([{ relPath: "a.md", data: 40 }, { relPath: "b.md", data: 30 }]);
  f.fake.state.missingReceiptPath = "b.md";
  f.service.startJob(f.accountId, jobId);
  await orchestrator.run(jobId, new AbortController().signal);
  const failed = f.service.get(f.accountId, jobId);
  expect(failed).toMatchObject({ state: "failed", error: { code: "knowloom_response_invalid", phase: "import" } });
  expect(existsSync(join(jobSpoolDir(f.root, f.accountId, jobId), "files", "a.md"))).toBe(true);
  const stage = [...f.fake.stages.values()][0]!;
  stage.import_receipt.documents.push([...f.fake.kbs.get(failed.kbId!)!.docs.values()].find(doc => doc.archive_path === "b.md"));
  f.service.retry(f.accountId, jobId);
  await orchestrator.run(jobId, new AbortController().signal);
  expect(f.service.get(f.accountId, jobId).state).toBe("succeeded");
});

test("DingTalk append resumes a lost second-batch receipt without overwriting earlier committed sources", async () => {
  let refresh = false;
  const collector: DingTalkCollector = {
    async collect(_job, spoolDir, onProgress) {
      const names = refresh ? Array.from({ length: 231 }, (_, index) => `Docs/${String(index).padStart(3, "0")}.md`) : ["Docs/000.md", "Docs/230.md"];
      for (const relPath of names) {
        const path = join(spoolDir, "files", relPath);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, refresh ? "new" : "old");
      }
      onProgress(names.length, names.length);
      return {
        files: names.map(relPath => ({ relPath, size: 3 })), skipped: [],
        sources: names.map(relPath => ({ nodeId: relPath, url: "https://alidocs.dingtalk.com/i/nodes/root", rootNodeId: "root", relPath, title: relPath, nodeType: "doc", remoteModifiedAt: null, remoteVersion: null, contentSha256: (refresh ? "b" : "a").repeat(64), sizeBytes: 3, fetchedAt: 1, state: "active" as const, skipReason: null })),
      };
    },
    async preview() { return { roots: [], totals: { docs: 0, skipped: 0 } }; },
  };
  const f = make({ manual: true, service: { collector } });
  const { orchestrator, store } = f.service.internals;
  const create = (targetKbId?: string) => f.service.create(f.accountId, { name: "kb", targetKbId, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
  const first = create();
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const before = store.sources(f.accountId, kbId);
  refresh = true;
  const second = create(kbId);
  const abort = new AbortController();
  CrashingClient.seen = 0;
  CrashingClient.crash = { when: "after", method: "POST", path: /\/import$/u, nth: 2, abort };
  await orchestrator.run(second, abort.signal);
  expect(CrashingClient.crash).toBeNull();
  const during = store.sources(f.accountId, kbId);
  expect(during).toHaveLength(231);
  expect(during[0]).toMatchObject({ jobId: second, state: "active", contentSha256: "b".repeat(64) });
  expect(during[230]).toEqual(before[1]!);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  const after = store.sources(f.accountId, kbId);
  expect(after[0]).toEqual(during[0]!);
  expect(after[230]).toMatchObject({ jobId: second, state: "active", contentSha256: "b".repeat(64) });
  expect(after[230]!.documentId).not.toBe(before[1]!.documentId);
  expect(after.every(row => row.documentId !== null && row.versionId !== null)).toBe(true);
});

test("DingTalk append replays the receipt after sources commit but before batch state is saved", async () => {
  let refresh = false;
  const base = dtCollector();
  const collector: DingTalkCollector = {
    ...base,
    async collect(...args) {
      const result = await base.collect(...args);
      if (refresh) result.sources = result.sources.map(source => ({ ...source, contentSha256: "b".repeat(64) }));
      return result;
    },
  };
  const f = make({ manual: true, service: { collector } });
  const { orchestrator, store } = f.service.internals;
  const create = (targetKbId?: string) => f.service.create(f.accountId, { name: "kb", targetKbId, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } }).jobId;
  const first = create();
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  refresh = true;
  const second = create(kbId);
  const abort = new AbortController();
  const upsert = store.upsertSources.bind(store);
  store.upsertSources = rows => { upsert(rows); abort.abort(); throw new Error("simulated crash after source commit"); };
  try { await orchestrator.run(second, abort.signal); }
  finally { store.upsertSources = upsert; }
  const committed = store.sources(f.accountId, kbId);
  expect(committed.every(row => row.jobId === second && row.state === "active" && row.documentId !== null)).toBe(true);
  expect(store.jobById(second)!.ctx.batches[0]!.cleaned).not.toBe(true);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(store.sources(f.accountId, kbId)).toEqual(committed);
  expect([...f.fake.kbs.get(kbId)!.docs.values()].filter(doc => !doc.revoked)).toHaveLength(2);
});

for (const [firstPath, secondPath] of [["docs/notes.md", "docs/notes.markdown"], ["docs/notes.markdown", "docs/notes.md"]] as const) {
  test(`upload append does not replace ${firstPath} with distinct source ${secondPath}`, async () => {
    const f = make({ manual: true });
    const { orchestrator } = f.service.internals;
    const first = f.uploadJob([{ relPath: firstPath, data: 10 }]);
    f.service.startJob(f.accountId, first);
    await orchestrator.run(first, new AbortController().signal);
    const kbId = f.service.get(f.accountId, first).kbId as string;
    const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
    const second = f.uploadJob([{ relPath: secondPath, data: 20 }], "kb", kbId);
    f.service.startJob(f.accountId, second);
    await orchestrator.run(second, new AbortController().signal);
    expect(f.service.get(f.accountId, second).state).toBe("succeeded");
    expect(old.revoked).toBe(false);
    expect([...f.fake.kbs.get(kbId)!.docs.values()].filter(doc => !doc.revoked)).toHaveLength(2);
  });
}

test("upload replacement follows the markdown source when its archive alias changes", async () => {
  const f = make({ manual: true });
  f.fake.state.acceptMarkdown = true;
  const { orchestrator } = f.service.internals;
  const first = f.uploadJob([{ relPath: "docs/notes.markdown", data: 10 }, { relPath: "docs/notes.md", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()];
  expect(old.map(doc => doc.archive_path).sort()).toEqual(["docs/notes.markdown", "docs/notes.md"]);
  const second = f.uploadJob([{ relPath: "docs/notes.markdown", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(old.find(doc => doc.archive_path === "docs/notes.markdown")!.revoked).toBe(true);
  expect(old.find(doc => doc.archive_path === "docs/notes.md")!.revoked).toBe(false);
});

test("upload replacement follows the markdown source when a new sibling prevents renaming", async () => {
  const f = make({ manual: true });
  f.fake.state.acceptMarkdown = true;
  const { orchestrator } = f.service.internals;
  const first = f.uploadJob([{ relPath: "docs/notes.markdown", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
  expect(old.archive_path).toBe("docs/notes.md");
  const second = f.uploadJob([{ relPath: "docs/notes.markdown", data: 20 }, { relPath: "docs/notes.md", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(old.revoked).toBe(true);
  expect([...f.fake.kbs.get(kbId)!.docs.values()].filter(doc => !doc.revoked).map(doc => doc.archive_path).sort()).toEqual(["docs/notes.markdown", "docs/notes.md"]);
});

for (const [source, replaced] of [["z/inner.md", true], ["z/inner.markdown", false]] as const) {
  test(`upload append matches ZIP members by source path: ${source}`, async () => {
    const f = make({ manual: true });
    const { orchestrator } = f.service.internals;
    const first = f.uploadJob([{ relPath: "bundle.zip", data: userZip() }]);
    f.service.startJob(f.accountId, first);
    await orchestrator.run(first, new AbortController().signal);
    const kbId = f.service.get(f.accountId, first).kbId as string;
    const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
    const second = f.uploadJob([{ relPath: source, data: 20 }], "kb", kbId);
    f.service.startJob(f.accountId, second);
    await orchestrator.run(second, new AbortController().signal);
    expect(f.service.get(f.accountId, second).state).toBe("succeeded");
    expect(old.revoked).toBe(replaced);
  });
}

test("ZIP append does not replace a markdown source that used the member's alias", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  const first = f.uploadJob([{ relPath: "z/inner.markdown", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
  const second = f.uploadJob([{ relPath: "bundle.zip", data: userZip() }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(old.revoked).toBe(false);
});

test("upload append preserves documents whose historical pack plan is missing", async () => {
  const f = make({ manual: true });
  const { orchestrator, store } = f.service.internals;
  const first = f.uploadJob([{ relPath: "docs/notes.md", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
  const historical = store.jobById(first)!;
  delete historical.ctx.plan;
  store.update(first, { ctx: historical.ctx }, Date.now());
  const second = f.uploadJob([{ relPath: "docs/notes.md", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(old.revoked).toBe(false);
});

test("upload replacement uses receipt paths rather than version filenames", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  const first = f.uploadJob([{ relPath: "a/guide.md", data: 10 }, { relPath: "b/guide.md", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()];
  const second = f.uploadJob([{ relPath: "a/guide.md", data: 20 }, { relPath: "guide.md", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(old.find(doc => doc.archive_path === "a/guide.md")!.revoked).toBe(true);
  expect(old.find(doc => doc.archive_path === "b/guide.md")!.revoked).toBe(false);
});

test("upload replacement recovers a legacy stage receipt", async () => {
  const f = make({ manual: true });
  const { orchestrator, store } = f.service.internals;
  const first = f.uploadJob([{ relPath: "a/guide.md", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
  const job = store.jobById(first)!;
  for (const batch of job.ctx.batches) delete batch.documents;
  store.update(first, { ctx: job.ctx }, Date.now());
  const second = f.uploadJob([{ relPath: "a/guide.md", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(old.revoked).toBe(true);
});

test("legacy persisted filename-only replacement plans cannot revoke a different path", async () => {
  const f = make({ manual: true });
  const { orchestrator, store } = f.service.internals;
  const first = f.uploadJob([{ relPath: "other/guide.md", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
  const second = f.uploadJob([{ relPath: "guide.md", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  const abort = new AbortController();
  CrashingClient.seen = 0;
  CrashingClient.crash = { when: "before", method: "POST", path: /\/import$/u, abort };
  await orchestrator.run(second, abort.signal);
  const job = store.jobById(second)!;
  job.ctx.supersedes = [{ nodeId: "", relPath: "guide.md", documentId: old.document_id, commandId: randomUUID() }];
  delete job.ctx.uploadSupersedesVerified;
  store.update(second, { ctx: job.ctx }, Date.now());
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(old.revoked).toBe(false);
});

test("previously verified alias-based replacement plans are rechecked on resume", async () => {
  const f = make({ manual: true });
  const { orchestrator, store } = f.service.internals;
  const first = f.uploadJob([{ relPath: "docs/notes.markdown", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
  const second = f.uploadJob([{ relPath: "docs/notes.md", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  const abort = new AbortController();
  CrashingClient.seen = 0;
  CrashingClient.crash = { when: "before", method: "POST", path: /\/import$/u, abort };
  await orchestrator.run(second, abort.signal);
  const job = store.jobById(second)!;
  job.ctx.supersedes = [{ nodeId: "", relPath: "docs/notes.md", documentId: old.document_id, commandId: randomUUID() }];
  job.ctx.uploadSupersedesVerified = true;
  store.update(second, { ctx: job.ctx }, Date.now());
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(old.revoked).toBe(false);
});

test("previously verified alias-based plans still replace their known markdown source", async () => {
  const f = make({ manual: true });
  const { orchestrator, store } = f.service.internals;
  const first = f.uploadJob([{ relPath: "docs/notes.markdown", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
  const second = f.uploadJob([{ relPath: "docs/notes.markdown", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  const abort = new AbortController();
  CrashingClient.seen = 0;
  CrashingClient.crash = { when: "before", method: "POST", path: /\/import$/u, abort };
  await orchestrator.run(second, abort.signal);
  const job = store.jobById(second)!;
  job.ctx.supersedes = [{ nodeId: "", relPath: "docs/notes.md", documentId: old.document_id, commandId: randomUUID() }];
  job.ctx.uploadSupersedesVerified = true;
  store.update(second, { ctx: job.ctx }, Date.now());
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect(old.revoked).toBe(true);
});

test("upload append never guesses a legacy document path from its filename", async () => {
  const f = make({ manual: true });
  const { orchestrator, store } = f.service.internals;
  const first = f.uploadJob([{ relPath: "other/guide.md", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const old = [...f.fake.kbs.get(kbId)!.docs.values()][0]!;
  const job = store.jobById(first)!;
  for (const batch of job.ctx.batches) {
    delete (batch as any).documents;
    f.fake.stages.delete(batch.stageId!);
  }
  store.update(first, { ctx: job.ctx }, Date.now());
  const second = f.uploadJob([{ relPath: "guide.md", data: 20 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(old.revoked).toBe(false);
  expect(f.fake.calls.filter(call => call.path.endsWith("/revoke"))).toHaveLength(0);
});

test("report counts only distinct omissions of this import's document versions", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  const first = f.uploadJob([{ relPath: "old.md", data: 10 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  f.fake.state.candidateOmissions = docs => {
    const old = docs.find(doc => doc.archive_path === "old.md")!;
    const current = docs.find(doc => doc.archive_path === "new.md")!;
    const omission = (doc: typeof old) => ({ document_id: doc.document_id, version_id: doc.version_id, filename: doc.filename, reason: "unreadable" });
    return [omission(old), omission(old), omission(current), omission(current), { ...omission(current), version_id: "different-version" }];
  };
  const second = f.uploadJob([{ relPath: "new.md", data: 10 }, { relPath: "included.md", data: 10 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second)).toMatchObject({ state: "succeeded", report: { included: 1, omitted: [{ path: "new.md", reason: "unreadable" }] } });
});

test("conversion failures remain distinct omissions while the rest of a batch publishes", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  f.fake.state.candidateOmissions = docs => docs.filter(doc => doc.archive_path !== "included.md").map(doc => ({
    document_id: doc.document_id, version_id: doc.version_id, filename: doc.filename,
    reason: doc.archive_path === "slow.md" ? "conversion timed out" : "Insufficient text (92 chars), likely scanned PDF",
  }));
  const job = f.uploadJob([{ relPath: "slow.md", data: 10 }, { relPath: "scan.md", data: 10 }, { relPath: "included.md", data: 10 }]);
  f.service.startJob(f.accountId, job);
  await orchestrator.run(job, new AbortController().signal);
  expect(f.service.get(f.accountId, job)).toMatchObject({ state: "succeeded", report: { included: 1, omitted: [
    { path: "scan.md", reason: "scanned_pdf" },
    { path: "slow.md", reason: "conversion_timeout" },
  ] } });
});

test("candidate omissions use the uploaded path when packing renamed it", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  f.fake.state.candidateOmissions = docs => docs.map(doc => ({ document_id: doc.document_id, version_id: doc.version_id, filename: doc.filename, reason: "unreadable" }));
  const job = f.uploadJob([{ relPath: "docs/notes.markdown", data: 10 }]);
  f.service.startJob(f.accountId, job);
  await orchestrator.run(job, new AbortController().signal);
  expect(f.service.get(f.accountId, job)).toMatchObject({ state: "succeeded", report: { included: 0, omitted: [{ path: "docs/notes.markdown", reason: "unreadable" }] } });
});

test("a resumed legacy build cannot report a guessed count without its import receipt", async () => {
  const f = make({ manual: true });
  const { orchestrator, store } = f.service.internals;
  const jobId = f.uploadJob([{ relPath: "notes.md", data: 10 }]);
  f.service.startJob(f.accountId, jobId);
  const abort = new AbortController();
  CrashingClient.seen = 0;
  CrashingClient.crash = { when: "before", method: "POST", path: /\/builds$/u, abort };
  await orchestrator.run(jobId, abort.signal);
  const job = store.jobById(jobId)!;
  for (const batch of job.ctx.batches) {
    delete batch.documents;
    f.fake.stages.delete(batch.stageId!);
  }
  store.update(jobId, { ctx: job.ctx }, Date.now());
  f.fake.state.candidateOmissions = docs => docs.map(doc => ({ document_id: doc.document_id, version_id: doc.version_id, filename: doc.filename, reason: "unreadable" }));
  await orchestrator.run(jobId, new AbortController().signal);
  expect(f.service.get(f.accountId, jobId)).toMatchObject({ state: "failed", error: { code: "knowloom_response_invalid", phase: "build" } });
});

test("report deduplicates equal omissions across independent ZIP batches", async () => {
  const f = make({ manual: true });
  const { orchestrator } = f.service.internals;
  const job = f.uploadJob([{ relPath: "a.zip", data: userZip() }, { relPath: "b.zip", data: userZip() }]);
  f.service.startJob(f.accountId, job);
  await orchestrator.run(job, new AbortController().signal);
  expect(f.service.get(f.accountId, job)).toMatchObject({ state: "succeeded", report: { included: 2, omitted: [{ path: "z/skip.png", reason: "unsupported_format" }] } });
});

test("a previously persisted append resumes an ambiguous import without rescanning", async () => {
  const f = make({ manual: true });
  const { orchestrator, store } = f.service.internals;
  const first = f.uploadJob([{ relPath: "guide.md", data: 40 }]);
  f.service.startJob(f.accountId, first);
  await orchestrator.run(first, new AbortController().signal);
  const kbId = f.service.get(f.accountId, first).kbId as string;
  const second = f.uploadJob([{ relPath: "guide.md", data: 90 }], "kb", kbId);
  f.service.startJob(f.accountId, second);
  const abort = new AbortController();
  CrashingClient.seen = 0;
  CrashingClient.crash = { when: "after", method: "POST", path: /\/import$/u, abort };
  await orchestrator.run(second, abort.signal);
  expect(CrashingClient.crash).toBeNull();
  const job = store.jobById(second)!;
  delete job.ctx.supersedesPlanned;
  store.update(second, { ctx: job.ctx }, Date.now());
  await orchestrator.run(second, new AbortController().signal);
  expect(f.service.get(f.accountId, second).state).toBe("succeeded");
  expect([...f.fake.kbs.get(kbId)!.docs.values()].filter(doc => !doc.revoked)).toHaveLength(1);
  expect(f.fake.calls.filter(call => call.path.endsWith("/revoke"))).toHaveLength(1);
});

for (const [interruption, replaces] of [["build failure", true], ["lost import receipt", true], ["build failure", false], ["lost import receipt", false]] as const) {
  test(`local append survives ${interruption} without revoking its own import (${replaces ? "replacement" : "empty replacement list"})`, async () => {
    const f = make({ manual: true });
    const { orchestrator } = f.service.internals;
    const first = f.uploadJob([{ relPath: replaces ? "guide.md" : "other.md", data: 40 }]);
    f.service.startJob(f.accountId, first);
    await orchestrator.run(first, new AbortController().signal);
    const kbId = f.service.get(f.accountId, first).kbId as string;
    const second = f.uploadJob([{ relPath: "guide.md", data: 90 }], "kb", kbId);
    f.service.startJob(f.accountId, second);
    const abort = new AbortController();
    if (interruption === "build failure") f.fake.state.buildFails = true;
    else {
      CrashingClient.seen = 0;
      CrashingClient.crash = { when: "after", method: "POST", path: /\/import$/u, abort };
    }
    await orchestrator.run(second, abort.signal);
    if (interruption === "build failure") {
      expect(f.service.get(f.accountId, second).state).toBe("failed");
      f.fake.state.buildFails = false;
      f.service.retry(f.accountId, second);
    } else expect(CrashingClient.crash).toBeNull();
    await orchestrator.run(second, new AbortController().signal);
    expect(f.service.get(f.accountId, second).state).toBe("succeeded");
    const docs = [...f.fake.kbs.get(kbId)!.docs.values()];
    expect(docs.filter(doc => !doc.revoked)).toHaveLength(replaces ? 1 : 2);
    expect(docs.filter(doc => doc.revoked)).toHaveLength(replaces ? 1 : 0);
    expect(f.fake.calls.filter(call => call.path.endsWith("/revoke"))).toHaveLength(replaces ? 1 : 0);
  });
}

test("append a DingTalk source: identical content is skipped, changed content is revoked and re-imported", async () => {
  let sha = "a".repeat(64);
  const collector: DingTalkCollector = {
    async collect(_job, spoolDir, onProgress) {
      const paths = ["Docs/a.md", "Docs/b.md"];
      for (const rel of paths) { const path = join(spoolDir, "files", rel); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `# ${rel} ${sha.slice(0, 4)}`); }
      onProgress(2, 2);
      return {
        files: paths.map(relPath => ({ relPath, size: 5 + relPath.length })),
        skipped: [],
        sources: paths.map((relPath, index) => ({ nodeId: `n${index}`, url: `https://alidocs.dingtalk.com/i/nodes/n${index}`, rootNodeId: "root", relPath, title: relPath, nodeType: "doc",
          remoteModifiedAt: "2026-10-01T00:00:00Z", remoteVersion: null, contentSha256: sha, sizeBytes: 10, fetchedAt: 1, state: "active" as const, skipReason: null })),
      };
    },
    async preview() { return { roots: [], totals: { docs: 0, skipped: 0 } }; },
  };
  const f = make({ service: { collector } });
  const create = (target?: string) => f.service.create(f.accountId, { name: "钉钉库", targetKbId: target, source: { kind: "dingtalk", links: ["https://alidocs.dingtalk.com/i/nodes/root"] } });
  const view = create();
  const created = await f.waitFor(view.jobId);
  const kbId = created.kbId as string;
  expect([...f.fake.kbs.get(kbId)!.docs.values()]).toHaveLength(2);

  // same remote content, second run: nothing is uploaded, nothing is revoked, nothing is rebuilt, and the job still succeeds
  const again = create(kbId);
  const unchanged = await f.waitFor(again.jobId);
  expect(unchanged.state).toBe("succeeded");
  expect(unchanged.error).toBeNull();
  expect(unchanged.report.skipped).toEqual([{ path: "Docs/a.md", reason: "unchanged" }, { path: "Docs/b.md", reason: "unchanged" }]);
  expect(f.fake.calls.filter(call => call.path.endsWith("/revoke"))).toHaveLength(0);
  expect(f.fake.calls.filter(call => call.path.endsWith("/import"))).toHaveLength(1);
  expect([...f.fake.kbs.get(kbId)!.docs.values()]).toHaveLength(2);

  // A changed remote document is imported before the old version is revoked.
  sha = "b".repeat(64);
  const refresh = create(kbId);
  const updated = await f.waitFor(refresh.jobId);
  expect(updated.state).toBe("succeeded");
  const documents = [...f.fake.kbs.get(kbId)!.docs.values()];
  expect(documents.filter(doc => !doc.revoked)).toHaveLength(2);
  expect(documents.filter(doc => doc.revoked)).toHaveLength(2);
  expect(f.fake.calls.filter(call => call.path.endsWith("/revoke"))).toHaveLength(2);
  const rows = f.service.internals.store.sources(f.accountId, kbId);
  expect(rows.every(row => row.documentId !== null && !documents.find(doc => doc.document_id === row.documentId)!.revoked)).toBe(true);
});
