import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readZipDirectory } from "../../src/knowledge/kb-create/zip-writer.ts";

// A small in-memory model of knowloom/server/managed_control.py + core/managed/builds.py: the same limits, command
// idempotency, offset rules, ZIP expansion accounting, omission digests and pin checks. Faults can be injected.
export const FAKE_TOKEN = "managed-private-" + "a".repeat(32);
export const FAKE_SUPERVISOR_TOKEN = "supervisor-private-" + "b".repeat(32);
const SUPPORTED = new Set([".pdf", ".md", ".doc", ".docx", ".xlsx", ".html", ".htm", ".py", ".ts", ".json"]);
const MiB = 1024 * 1024;

interface Upload { upload_id: string; command_id: string; filename: string; size_bytes: number; sha256: string; offset: number; data: Buffer }
interface Entry { entry_id: string; upload_id: string; archive_path: string | null; filename: string; outcome: string; reason: string | null; size_bytes: number; sha256: string | null }
interface Stage { stage_id: string; kb_id: string; state: string; uploads: Upload[]; entries: Entry[]; omissions_digest: string | null; import_receipt: any; import_command?: string; import_revision?: number }
interface Doc { document_id: string; version_id: string; archive_path: string | null; filename: string; source_id: string; revoked: boolean }
interface Kb { kb_id: string; name: string; revision: number; eligibility_generation: number; stages: string[]; docs: Map<string, Doc>; publication: { publication_revision: number; candidate_id: string | null }; candidates: any[] }
interface Build { job_id: string; kb_id: string; command_id: string; input_revision: number; generation: number; ticks: number; state: string; cancelled: boolean; events: number }

export type Fault = { match: RegExp; method?: string; status?: number; /** apply the effect, then fail the response */ after?: boolean; times?: number; drop?: boolean };

export function startFakeKnowLoom(accountIds: string[]) {
  const kbs = new Map<string, Kb>();
  const stages = new Map<string, Stage>();
  const kbCommands = new Map<string, string>();
  const stageCommands = new Map<string, string>();
  const builds = new Map<string, Build>();
  /** command id per revoked document, so a resent revoke is a replay instead of a second revision bump. */
  const revokeCommands = new Map<string, true>();
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const faults: Fault[] = [];
  const state = { buildTicks: 4, buildFails: false, descriptorCalls: 0, rejectTokenOnce: false, freezeBuild: false, supervisorDown: false, maxStageUploadBytes: 0, invalidReceiptPath: "", missingReceiptPath: "", acceptMarkdown: false, candidateOmissions: null as null | ((docs: Doc[]) => any[]) };
  const cleanup = mkdtempSync(join(tmpdir(), "fake-knowloom-"));

  const json = (status: number, body: unknown) => Response.json(body, { status });
  const err = (status: number) => json(status, { code: "x" });

  function stageView(stage: Stage) {
    return { stage_id: stage.stage_id, kb_id: stage.kb_id, state: stage.state, uploads: stage.uploads.map(({ data: _data, ...rest }) => rest), entries: stage.entries,
      omissions_digest: stage.omissions_digest, import_receipt: stage.import_receipt };
  }
  const stageBytes = (stage: Stage) => stage.uploads.reduce((sum, upload) => sum + upload.size_bytes, 0);

  function seal(stage: Stage) {
    const entries: Entry[] = [];
    let count = 0;
    for (const upload of stage.uploads) {
      if (upload.filename.toLowerCase().endsWith(".zip")) {
        const path = join(cleanup, `${upload.upload_id}.zip`);
        writeFileSync(path, upload.data);
        const infos = readZipDirectory(path);
        if (infos.length > 256) throw new Error("too_large");
        let expanded = 0;
        for (const info of infos) {
          if (info.directory) { entries.push({ entry_id: randomUUID(), upload_id: upload.upload_id, archive_path: info.name.replace(/\/$/u, ""), filename: info.name, outcome: "directory", reason: null, size_bytes: 0, sha256: null }); continue; }
          if (info.name.includes(":") || info.name.startsWith("/") || info.name.split("/").some(part => part === "" || part === "." || part === "..")) {
            entries.push({ entry_id: randomUUID(), upload_id: upload.upload_id, archive_path: null, filename: info.name, outcome: "unsupported", reason: "unsafe archive path", size_bytes: 0, sha256: null });
            continue;
          }
          expanded += info.size;
          if (expanded > 64 * MiB) throw new Error("too_large");
          const filename = info.name.split("/").pop()!;
          const ext = filename.includes(".") ? filename.slice(filename.lastIndexOf(".")).toLowerCase() : "";
          const ok = (SUPPORTED.has(ext) || (state.acceptMarkdown && ext === ".markdown")) && !info.name.split("/").some(part => part.startsWith("."));
          entries.push({ entry_id: randomUUID(), upload_id: upload.upload_id, archive_path: info.name, filename, outcome: ok ? "accepted" : "unsupported", reason: ok ? null : `unsupported format: ${ext.slice(1)}`, size_bytes: info.size, sha256: ok ? "0".repeat(64) : null });
        }
      } else {
        const ext = upload.filename.includes(".") ? upload.filename.slice(upload.filename.lastIndexOf(".")).toLowerCase() : "";
        const ok = SUPPORTED.has(ext);
        entries.push({ entry_id: randomUUID(), upload_id: upload.upload_id, archive_path: null, filename: upload.filename, outcome: ok ? "accepted" : "unsupported", reason: ok ? null : `unsupported format: ${ext.slice(1)}`, size_bytes: upload.size_bytes, sha256: "0".repeat(64) });
      }
      count = entries.length;
      if (count > 256) throw new Error("too_large");
    }
    stage.entries = entries;
    const omitted = entries.filter(entry => entry.outcome !== "accepted" && entry.outcome !== "directory");
    stage.omissions_digest = omitted.length === 0 ? null : createHash("sha256").update(JSON.stringify(omitted.map(entry => [entry.entry_id, entry.reason]).sort())).digest("hex");
    stage.state = "sealed";
  }

  let currentSearch = "";
  async function route(method: string, path: string, body: any): Promise<Response> {
    let m: RegExpExecArray | null;
    if (method === "POST" && path === "/kbs") {
      const known = kbCommands.get(body.command_id);
      if (known !== undefined) return json(200, kbView(kbs.get(known)!));
      const kb: Kb = { kb_id: "kb_" + randomUUID().replace(/-/gu, ""), name: body.name, revision: 0, eligibility_generation: 0, stages: [], docs: new Map(), publication: { publication_revision: 0, candidate_id: null }, candidates: [] };
      kbs.set(kb.kb_id, kb); kbCommands.set(body.command_id, kb.kb_id);
      return json(200, kbView(kb));
    }
    if ((m = /^\/kbs\/(kb_[0-9a-f]{32})$/u.exec(path)) && method === "GET") { const kb = kbs.get(m[1]!); return kb ? json(200, kbView(kb)) : err(404); }
    if (method === "POST" && path === "/uploads") {
      const known = stageCommands.get(body.command_id);
      if (known !== undefined) return json(200, stageView(stages.get(known)!));
      if (!kbs.has(body.kb_id)) return err(404);
      const stage: Stage = { stage_id: randomUUID(), kb_id: body.kb_id, state: "open", uploads: [], entries: [], omissions_digest: null, import_receipt: null };
      stages.set(stage.stage_id, stage); stageCommands.set(body.command_id, stage.stage_id);
      return json(200, stageView(stage));
    }
    if ((m = /^\/uploads\/([0-9a-f-]{36})$/u.exec(path)) && method === "GET") { const stage = stages.get(m[1]!); return stage ? json(200, stageView(stage)) : err(404); }
    if ((m = /^\/uploads\/([0-9a-f-]{36})\/abort$/u.exec(path)) && method === "POST") {
      const stage = stages.get(m[1]!); if (!stage) return err(404);
      if (!["aborted", "open", "sealed", "importing"].includes(stage.state)) return err(409);
      stage.state = "aborted";
      return json(200, stageView(stage));
    }
    if ((m = /^\/uploads\/([0-9a-f-]{36})\/begin$/u.exec(path))) {
      const stage = stages.get(m[1]!); if (!stage) return err(404);
      const known = stage.uploads.find(upload => upload.command_id === body.command_id);
      if (known) return known.filename === body.filename && known.size_bytes === body.size_bytes && known.sha256 === body.sha256 ? json(200, uploadView(known)) : err(409);
      if (stage.state !== "open") return err(409);
      if (body.size_bytes > 16 * MiB || body.filename.includes("/") || Buffer.byteLength(body.filename) > 255) return err(400);
      if (stage.uploads.length >= 256 || stageBytes(stage) + body.size_bytes > 64 * MiB) return err(413);
      state.maxStageUploadBytes = Math.max(state.maxStageUploadBytes, stageBytes(stage) + body.size_bytes);
      const upload: Upload = { upload_id: randomUUID(), command_id: body.command_id, filename: body.filename, size_bytes: body.size_bytes, sha256: body.sha256, offset: 0, data: Buffer.alloc(body.size_bytes) };
      stage.uploads.push(upload);
      return json(200, uploadView(upload));
    }
    if ((m = /^\/uploads\/([0-9a-f-]{36})\/chunks\/([0-9a-f-]{36})$/u.exec(path)) && method === "PUT") {
      const stage = stages.get(m[1]!); const upload = stage?.uploads.find(item => item.upload_id === m![2]);
      if (!stage || !upload) return err(404);
      if (stage.state !== "open") return err(409);
      const chunk = Buffer.from(body.content_base64, "base64");
      if (chunk.length > 64 * 1024) return err(413);
      if (createHash("sha256").update(chunk).digest("hex") !== body.sha256) return err(400);
      if (body.offset !== upload.offset) return err(409);
      if (body.offset + chunk.length > upload.size_bytes) return err(400);
      chunk.copy(upload.data, body.offset);
      upload.offset += chunk.length;
      if (upload.offset === upload.size_bytes && createHash("sha256").update(upload.data).digest("hex") !== upload.sha256) { upload.offset = 0; return err(400); }
      return json(200, uploadView(upload));
    }
    if ((m = /^\/uploads\/([0-9a-f-]{36})\/seal$/u.exec(path))) {
      const stage = stages.get(m[1]!); if (!stage) return err(404);
      if (stage.state === "sealed") return json(200, stageView(stage));
      if (stage.state !== "open" || stage.uploads.some(upload => upload.offset !== upload.size_bytes)) return err(409);
      try { seal(stage); } catch { return err(413); }
      return json(200, stageView(stage));
    }
    if ((m = /^\/uploads\/([0-9a-f-]{36})\/import$/u.exec(path))) {
      const stage = stages.get(m[1]!); if (!stage) return err(404);
      const kb = kbs.get(stage.kb_id)!;
      if (stage.import_command !== undefined) {
        if (stage.import_command !== body.command_id) return err(409);
        if (stage.import_receipt) return json(200, stage.import_receipt);
      } else {
        if (stage.state !== "sealed") return err(409);
        if (kb.revision !== body.expected_revision) return err(409);
        if (stage.omissions_digest !== null && body.acknowledged_omissions_digest !== stage.omissions_digest) return err(409);
        if (!stage.entries.some(entry => entry.outcome === "accepted")) return err(400);
        stage.import_command = body.command_id;
      }
      const documents = stage.entries.filter(entry => entry.outcome === "accepted").map(entry => {
        const document: Doc = { entry_id: entry.entry_id, upload_id: entry.upload_id, archive_path: entry.archive_path, filename: entry.filename, document_id: randomUUID(), version_id: randomUUID(), source_id: randomUUID(), revoked: false } as Doc;
        kb.docs.set(document.document_id, document);
        return document;
      });
      kb.revision += 1;
      stage.state = "imported";
      stage.import_receipt = { stage_id: stage.stage_id, kb_id: kb.kb_id, command_id: body.command_id, revision: kb.revision, eligibility_generation: kb.eligibility_generation, documents: documents.filter(doc => doc.archive_path !== state.missingReceiptPath).map(doc => doc.archive_path === state.invalidReceiptPath ? { ...doc, version_id: null } : doc), omissions_digest: stage.omissions_digest };
      return json(200, stage.import_receipt);
    }
    if ((m = /^\/kbs\/(kb_[0-9a-f]{32})\/builds$/u.exec(path))) {
      const kb = kbs.get(m[1]!); if (!kb) return err(404);
      const job_id = `job_${body.command_id.replace(/-/gu, "")}`;
      const known = builds.get(job_id);
      if (known) return json(202, { job: jobView(known) });
      if (kb.revision !== body.input_revision || kb.eligibility_generation !== body.eligibility_generation) return err(409);
      const build: Build = { job_id, kb_id: kb.kb_id, command_id: body.command_id, input_revision: body.input_revision, generation: body.eligibility_generation, ticks: 0, state: "queued", cancelled: false, events: 0 };
      builds.set(job_id, build);
      return json(202, { job: jobView(build) });
    }
    if ((m = /^\/jobs\/(job_[0-9a-f]{32})$/u.exec(path)) && method === "GET") {
      const build = builds.get(m[1]!); if (!build) return err(404);
      advance(build);
      return json(200, { job: jobView(build) });
    }
    if ((m = /^\/jobs\/(job_[0-9a-f]{32})\/events$/u.exec(path))) {
      const build = builds.get(m[1]!); if (!build) return err(404);
      const after = Number(new URLSearchParams(currentSearch).get("after") ?? 0);
      const events = Array.from({ length: build.events }, (_, index) => ({ event_id: index + 1, job_id: build.job_id, kind: "progress", stage: "x", message: "", progress_current: 0, progress_total: 0 })).filter(event => event.event_id > after);
      return json(200, { events, next_cursor: events.length ? events[events.length - 1]!.event_id : after, has_more: false });
    }
    if ((m = /^\/jobs\/(job_[0-9a-f]{32})\/cancel$/u.exec(path))) {
      const build = builds.get(m[1]!); if (!build) return err(404);
      build.cancelled = true; build.state = "cancelled";
      return json(200, { job: jobView(build) });
    }
    if ((m = /^\/kbs\/(kb_[0-9a-f]{32})\/documents$/u.exec(path)) && method === "GET") {
      const kb = kbs.get(m[1]!); if (!kb) return err(404);
      return json(200, { documents: [...kb.docs.values()].filter(doc => !doc.revoked).map(docView) });
    }
    if ((m = /^\/kbs\/(kb_[0-9a-f]{32})\/documents\/([0-9a-f-]{36})$/u.exec(path)) && method === "GET") {
      const kb = kbs.get(m[1]!); const doc = kb?.docs.get(m[2]!);
      return kb !== undefined && doc !== undefined ? json(200, docView(doc)) : err(404);
    }
    if ((m = /^\/kbs\/(kb_[0-9a-f]{32})\/documents\/([0-9a-f-]{36})\/revoke$/u.exec(path)) && method === "POST") {
      const kb = kbs.get(m[1]!); if (!kb) return err(404);
      const doc = kb.docs.get(m[2]!); if (!doc) return err(404);
      const key = `${m[2]}:${String(body.command_id)}`;
      if (revokeCommands.get(key) === true) return json(200, docView(doc));
      if (doc.revoked || kb.revision !== body.expected_revision) return err(409);
      doc.revoked = true;
      kb.revision += 1;
      revokeCommands.set(key, true);
      return json(200, docView(doc));
    }
    if ((m = /^\/kbs\/(kb_[0-9a-f]{32})\/candidates$/u.exec(path))) { const kb = kbs.get(m[1]!); return kb ? json(200, { candidates: [...kb.candidates].reverse() }) : err(404); }
    if ((m = /^\/kbs\/(kb_[0-9a-f]{32})\/publication$/u.exec(path))) { const kb = kbs.get(m[1]!); return kb ? json(200, { kb_id: kb.kb_id, ...kb.publication }) : err(404); }
    if ((m = /^\/kbs\/(kb_[0-9a-f]{32})\/activate$/u.exec(path))) {
      const kb = kbs.get(m[1]!); if (!kb) return err(404);
      const candidate = kb.candidates.find(item => item.candidate_id === body.candidate_id);
      if (!candidate) return err(404);
      if (kb.publication.publication_revision !== body.expected_publication_revision || candidate.status !== "ready") return err(409);
      if (candidate.input_revision !== body.expected_input_revision || candidate.eligibility_generation !== body.expected_eligibility_generation || candidate.input_revision !== kb.revision) return err(409);
      if (candidate.omissions_digest !== null && body.acknowledged_omissions_digest !== candidate.omissions_digest) return err(409);
      kb.publication = { publication_revision: kb.publication.publication_revision + 1, candidate_id: candidate.candidate_id };
      return json(200, { kb_id: kb.kb_id, ...kb.publication });
    }
    return err(404);
  }

  const kbView = (kb: Kb) => ({ kb_id: kb.kb_id, name: kb.name, recipe: "minimal_fts", created_at: "t", revision: kb.revision, eligibility_generation: kb.eligibility_generation });
  const docView = (doc: Doc) => ({ document_id: doc.document_id, version: { version_id: doc.version_id, filename: doc.filename, size_bytes: 1, sha256: "0".repeat(64) }, source_ids: [doc.source_id], eligible: true, revoked: doc.revoked });
  const uploadView = ({ data: _data, ...rest }: Upload) => rest;
  function jobView(build: Build) {
    const total = state.buildTicks;
    const stage = build.state === "succeeded" ? "completed" : build.state === "failed" ? "failed" : build.state === "cancelled" ? "cancelled" : build.ticks === 0 ? "queued" : build.ticks <= total / 2 ? "managed.normalize" : "managed.build";
    const half = total / 2;
    return { job_id: build.job_id, kb_id: build.kb_id, state: build.state === "queued" && build.ticks > 0 ? "running" : build.state, stage, progress_current: build.ticks <= half ? build.ticks : build.ticks - half, progress_total: half, request: { managed_build: { command_id: build.command_id } }, error_code: build.state === "failed" ? "managed_build_failed" : null };
  }
  function advance(build: Build) {
    if (build.state === "succeeded" || build.state === "failed" || build.state === "cancelled") return;
    if (state.freezeBuild && build.ticks >= 2) return;
    build.ticks += 1; build.events += 1; build.state = "running";
    if (build.ticks > state.buildTicks) {
      const kb = kbs.get(build.kb_id)!;
      if (state.buildFails) { build.state = "failed"; return; }
      build.state = "succeeded";
      const omissions = state.candidateOmissions?.([...kb.docs.values()]) ?? [];
      kb.candidates.push({ candidate_id: randomUUID(), command_id: build.command_id, kb_id: kb.kb_id, input_revision: build.input_revision, eligibility_generation: build.generation, status: "ready", document_ids: [...kb.docs.keys()], omissions, omissions_digest: null });
    }
  }

  const managed = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/managed\/v1/u, "") + url.search;
    const text = await request.text();
    const body = text === "" ? undefined : JSON.parse(text);
    calls.push({ method: request.method, path, body });
    currentSearch = url.search;
    if (request.headers.get("x-knowloom-managed-token") !== FAKE_TOKEN || state.rejectTokenOnce) {
      if (state.rejectTokenOnce) { state.rejectTokenOnce = false; return json(401, {}); }
      return json(401, {});
    }
    const fault = faults.find(item => item.match.test(path) && (item.method === undefined || item.method === request.method) && (item.times ?? 1) > 0);
    if (fault !== undefined) {
      fault.times = (fault.times ?? 1) - 1;
      if (!fault.after) return json(fault.status ?? 503, {});
      await route(request.method, path.split("?")[0]!, body);
      return json(fault.status ?? 503, {});
    }
    return route(request.method, path.split("?")[0]!, body);
  } });
  const supervisor = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    state.descriptorCalls++;
    if (state.supervisorDown) return json(503, {});
    const account = new URL(request.url).pathname.split("/")[3]!;
    if (!accountIds.includes(account)) return json(404, {});
    return json(200, { schema_version: "knowloom.managed-connection.v1", account_id: account, generation: "01234567-89ab-4def-8123-456789abcdef", management_url: `http://127.0.0.1:${managed.port}/api/managed/v1`, token: FAKE_TOKEN });
  } });

  return {
    kbs, stages, builds, calls, faults, state,
    supervisorOptions: () => ({ origin: `http://127.0.0.1:${supervisor.port}`, token: FAKE_SUPERVISOR_TOKEN }),
    env: { VOXLOOM_KNOWLOOM_SUPERVISE_URL: `http://127.0.0.1:${supervisor.port}`, VOXLOOM_KNOWLOOM_SUPERVISE_TOKEN: FAKE_SUPERVISOR_TOKEN },
    count: (method: string, re: RegExp) => calls.filter(call => call.method === method && re.test(call.path)).length,
    async stop() { await managed.stop(true); await supervisor.stop(true); rmSync(cleanup, { recursive: true, force: true }); },
  };
}
