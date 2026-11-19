import { readCatalog } from "./catalog-read.ts";
import { createKnowledgeOffersController } from "./offers.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { ApiError } from "../../core/errors.ts";
import type { ApiOptions, ConsoleBinaryResponse } from "../../core/api.ts";
import { sha256Bytes } from "../../core/sha256.ts";
import { button, check, el, field, input, note, select, status, tableScroll } from "../../ui/dom.ts";
import { createSourcesController, hostOf } from "./sources.ts";
import { STEPS, STATUS, parseAgentRefs, subtitle, timeOf, usedBy, type AgentRef, type LibraryRow, type LibraryStatus } from "./library.ts";
import { dataTable, describeError, drawer, emptyState, errorBar, masterDetail, pageShell, relativeTime, statusBadge, stepper, type Drawer } from "../../ui/index.ts";
import type { VisibleKb } from "../../ui/kb-picker.ts";
import { createFeatureForm } from "../../ui/feature-form.ts";
import { bindingPending, displayPercent, isTerminal, parseJobs as parseCreateJobs, STATE_TEXT, type JobView } from "./create-model.ts";
import { openCreateWizard, openJobDrawer, type Wizard } from "./create-wizard.ts";
import type { PickedFile } from "./create-upload.ts";
import { inspectManagedUpload, uploadManagedFile, MAX_UPLOAD_BYTES, type UploadFile, type VerifiedUploadView } from "./upload.ts";
import { PREFIX as P, UUID, activeJob, canActivate, commandId, errorStatus, invalid, knownRejection, parseAgent, parseAgents, parseCapabilities, parseCandidates, parseDocument, parseDocuments, parseEvents, parseHistory, parseImport, parseJobResult, parseJobs, parseKB, parseKBs, parseMutation, parsePublication, parseReview, parseStage, parseStages, queryable, safeOriginalURL, validName, validateStageReceipt, type Agent, type Candidate, type DocumentView, type ImportReceipt, type Job, type JobEvent, type KBView, type Publication, type Review, type Stage, type StageSummary, type Version } from "./model.ts";

/** Uses the shell's account-scoped JSON/bytes request port; never direct fetch. */
export type ManagedKnowledgeContext = FeatureContext;
type QueueItem = { command: string; name: string; size: number; file?: UploadFile; offset: number; state: "selected" | "uploading" | "paused" | "inspected" | "done"; resume?: VerifiedUploadView | null };
type Pin = { revision: number; command: string; stale: boolean; submitted: boolean };
type Pending = { label: string; path: string; method: "POST" | "PATCH" | "DELETE"; body: Readonly<Record<string, unknown>>; guard: () => void; accept: (raw: unknown) => void; after?: (() => Promise<void> | void) | undefined; conflict?: (() => void) | undefined };

export interface ManagedKnowledgeOptions { /** Job poll interval of the create wizard's progress view (default 1000 ms); tests shorten it. */ pollMs?: number }
export function createManagedKnowledgePage(ctx: ManagedKnowledgeContext, options: ManagedKnowledgeOptions = {}): FeaturePage {
  const pollMs = options.pollMs ?? 1000;
  const node = el("section", "page feature-page vl-page vk-page"), message = status(), pendingHost = el("div"), createHost = el("div"), errorHost = el("div", "vk-errors"), detail = el("div", "vk-detail");
  node.dataset.feature = "managed-knowledge"; node.dataset.design = "v2";
  const kbHost = el("section", "panel config-section"), uploadHost = el("section", "panel config-section"), stageListHost = el("div"), stageHost = el("div"), docsHost = el("section", "panel config-section"), historyHost = el("div"), jobsHost = el("section", "panel config-section"), jobHost = el("div"), reviewHost = el("section", "panel config-section"), bindHost = el("section", "panel config-section");
  // --- 知识库 page (spec §6.9): pageShell + list/detail; the managed build flow is a stepper inside the detail pane. ---
  const emptyBox = el("div"), placeholder = el("div", "vk-placeholder"), managedPane = el("div", "vk-pane"), otherPane = el("div", "vk-pane"), headHost = el("div"), stepsBody = el("div", "vk-steps-body");
  const manualCreate = button("新建空知识库", () => { void openCreate(); }, "button small");
  const advancedBar = el("div", "vk-advanced-bar"), advancedToggle = button("高级选项", () => { advanced = !advanced; paintAdvanced(); }, "button small");
  advancedToggle.setAttribute("aria-expanded", "false");
  advancedBar.append(advancedToggle, manualCreate);
  let advanced = false;
  function paintAdvanced() { managedPane.className = "vk-pane" + (advanced ? "" : " vk-simple"); advancedToggle.setAttribute("aria-expanded", String(advanced)); }
  placeholder.append(note("选择左侧的知识库查看详情。"), note("可以先建空知识库再导入整个文件夹，或直接从钉钉文档 / 本地文件夹新建知识库。"), button("新建知识库", () => { void openWizard(); }, "button primary"), button("新建空知识库", () => { void openCreate(); }, "button"));
  const steps = stepper([...STEPS]);
  steps.el.className += " vk-stepper"; steps.el.setAttribute("aria-label", "构建流程");
  Array.from(steps.el.children).forEach((item, index) => { (item as HTMLElement).addEventListener("click", () => { if (current()) { viewStep = index; syncSteps(); } }); });
  managedPane.append(headHost, advancedBar, steps.el, stepsBody); managedPane.hidden = true; otherPane.hidden = true; paintAdvanced();
  detail.append(placeholder, managedPane, otherPane);
  let rowList: LibraryRow[] = [], rowId: string | null = null, search = "", viewStep: number | null = null, lastAuto = -1, paintedStatus = "";
  let updatedAt: number | null = null, managedDown = false, managedCode: string | null = null, agentRefs: AgentRef[] | null = null, agentsEpoch = 0, createPanel: Drawer | null = null;
  const sources = createSourcesController(ctx, { visible: () => personal(), changed: () => { paintError(); paintRows(); paintPane(); }, saved: id => { selectRow("source:" + id); } });
  const shell = pageShell({
    title: "知识库", subtitle: "",
    primary: { label: "新建知识库", onClick: () => { openWizard(); } },
    secondary: { label: "接入 KnowLoom 来源", onClick: () => { void sources.openAdd(); } },
    refresh: { onClick: () => { void refresh(); }, updatedAt: () => updatedAt },
  });
  const table = dataTable<LibraryRow>({
    columns: [
      { key: "name", label: "名称", render: row => { const cell = el("strong", "", row.name); cell.title = row.name; return cell; } },
      { key: "origin", label: "来源", render: row => row.origin },
      { key: "status", label: "状态", render: row => {
        const badge = statusBadge(row.status.kind, row.status.text);
        if (row.progress === undefined) return badge;
        const cell = el("span", "vk-status-cell"), bar = el("span", "vk-mini-bar"), fill = el("span", "vk-mini-fill"); fill.style.width = row.progress + "%"; bar.append(fill); cell.append(badge, bar); return cell;
      } },
      { key: "used", label: "用于", render: row => { if (row.kind === "job") return "—"; const list = usedBy(agentRefs, row.refs); return list === null ? "—" : "用于 " + list.length + " 个 Agent"; } },
      { key: "updated", label: "更新时间", render: row => row.updatedAt === null ? "—" : relativeTime(row.updatedAt) },
    ],
    rows: [], rowId: row => row.id, empty: emptyBox,
    onSelect: id => md.select(id),
    rowMenu: row => row.kind === "job" ? [{ label: "查看进度", onClick: () => { openJob(row.jobId!); } }] : row.kind === "source"
      ? [{ label: "编辑", onClick: () => { const s = sourceOf(row); if (s) void sources.openEdit(s); } }, { label: "测试连接", onClick: () => { const s = sourceOf(row); if (s) void sources.test(s); } }, { label: "删除", danger: true, onClick: () => { const s = sourceOf(row); if (s) void sources.remove(s); } }]
      : [{ label: "查看", onClick: () => { selectRow(row.id); } }],
    filterBar: { search: { placeholder: "搜索名称", onChange: value => { search = value.trim().toLowerCase(); paintRows(); } }, counts: "" },
  });
  const md = masterDetail({ list: table.el, detail, minListWidth: 460, drawerTitle: "知识库详情" });
  md.onSelect(id => { void chooseRow(id); });
  node.append(shell.el, errorHost, message, pendingHost, md.el);
  let disposed = false, epoch = 0, catalogEpoch = 0, stageEpoch = 0, inspectEpoch = 0, fileEpoch = 0, jobEpoch = 0, reviewEpoch = 0, docEpoch = 0, bindEpoch = 0, listEpoch = 0;
  let busy = false, uploading = false, available = false, readEpoch = 0, kbReadEpoch = 0, jobsReadEpoch = 0, candidatesReadEpoch = 0, publicationReadEpoch = 0, jobReadEpoch = 0;
  let pending: Pending | null = null, features = new Set<string>(), kbs: KBView[] | null = null, selected = "", kb: KBView | null = null;
  let stage: Stage | null = null, queue: QueueItem[] = [], importAck = false, receipt: ImportReceipt | null = null;
  const pins = new Map<string, Pin>(), historyIds = new Set<string>(), recoveryDraft = new Map<string, string>();
  const downloadHost = el("div"); let objectURL: string | null = null, downloadEpoch = 0;
  let docs: DocumentView[] | null = null, jobs: Job[] | null = null, jobsMore = false, selectedJob: Job | null = null, events: JobEvent[] = [], eventCursor = 0, eventsMore = false;
  let candidates: Candidate[] | null = null, selectedCandidate = "", review: Review | null = null, publication: Publication | null = null, activationAck = false, reviewConflict = false, inputConflict = false;
  let agents: Agent[] | null = null, selectedAgent = "", bindingReady = false, bindingMessage = "", stageNext: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null, uploadAbort: AbortController | null = null, downloadAbort: AbortController | null = null;
  let form: ReturnType<typeof createFeatureForm> | null = null;
  const personal = () => ctx.session.status === "ready" && !ctx.session.operator && !!ctx.session.user;
  const current = () => !disposed && ctx.isCurrent() && personal() && node.isConnected;
  const offers = createKnowledgeOffersController(ctx, current, () => paintPane());
  const has = (feature: string) => features.has(feature);
  function clear(host: HTMLElement) { for (const n of Array.from(host.querySelectorAll("*")).reverse()) { if ("value" in n) (n as HTMLInputElement).value = ""; n.textContent = ""; } host.replaceChildren(); }
  function guard(test: () => boolean = () => true): () => void { const scope = epoch; return () => { ctx.guard(); if (!current() || epoch !== scope || !test()) throw new DOMException("Stale managed knowledge scope", "AbortError"); }; }
  function readGuard(test: () => boolean = () => true): () => void { const token = readEpoch; return guard(() => token === readEpoch && test()); }
  async function request(path: string, check: () => void, options?: ApiOptions): Promise<unknown> { check(); const raw = await ctx.request(path, options); check(); return raw; }
  const kbPath = (id = selected) => P + "/kbs/" + encodeURIComponent(id);
  const stagePath = (id = stage?.stage_id) => P + "/uploads/" + encodeURIComponent(id ?? "");
  function action(label: string, run: () => void, disabled = false, feature?: string) { const b = button(label, () => { if (current() && b.isConnected && !b.disabled) run(); }); b.disabled = disabled || (!!feature && !has(feature)); return b; }
  const locked = () => !available || busy || uploading || pending !== null;
  function draftInput(id: string, type = "text") {
    const control = input(id, recoveryDraft.get(id) ?? "", type);
    control.addEventListener("input", () => { if (current() && control.isConnected) { if (control.value) recoveryDraft.set(id, control.value); else recoveryDraft.delete(id); } });
    return control;
  }
  function resetRecoveryDraft() { for (const id of recoveryDraft.keys()) { const control = node.querySelector<HTMLInputElement>("#" + id); if (control) control.value = ""; } recoveryDraft.clear(); }
  function stopPoll() { if (timer !== null) clearTimeout(timer); timer = null; }
  function eraseFiles() { uploadAbort?.abort(); uploadAbort = null; uploading = false; fileEpoch++; queue.forEach(q => { delete q.file; delete q.resume; }); queue = []; }
  function closeDownload() { downloadEpoch++; downloadAbort?.abort(); downloadAbort = null; if (objectURL) URL.revokeObjectURL(objectURL); objectURL = null; clear(downloadHost); }
  function resetScope() {
    epoch++; stageEpoch++; inspectEpoch++; jobEpoch++; reviewEpoch++; docEpoch++; bindEpoch++; listEpoch++; stopPoll(); eraseFiles(); closeDownload(); historyIds.clear(); resetRecoveryDraft();
    stage = null; receipt = null; docs = null; jobs = null; selectedJob = null; events = []; eventCursor = 0; candidates = null; selectedCandidate = ""; review = null; publication = null; agents = null; selectedAgent = ""; bindingReady = false; bindingMessage = ""; importAck = false; activationAck = false; reviewConflict = false; inputConflict = false;
    for (const host of [kbHost, stageHost, stageListHost, docsHost, historyHost, jobsHost, jobHost, reviewHost, bindHost]) clear(host);
  }
  const pendingImport = (s = stage) => s && pending?.path === stagePath(s.stage_id) + "/import" ? pending : null;
  function renderPending() {
    clear(pendingHost); if (!pending) return;
    const owner = pending;
    pendingHost.append(note("结果未知：" + owner.label + "。可能已在服务端完成；保留原始命令与不可变载荷，不会自动重试。"), note("命令 / 目标：" + String(owner.body.command_id ?? owner.body.candidate_id ?? "CAS") + " · " + owner.path), action(pendingImport() ? "继续导入" : "重试原操作", () => { if (pending === owner && !busy && !uploading) void execute(owner); }, busy || uploading));
  }
  async function execute(owner: Pending): Promise<boolean> {
    if (!current() || busy || uploading || (pending && pending !== owner)) return false;
    busy = true; readEpoch++; pending = owner; renderPending();
    let success = false;
    try {
      owner.guard(); const raw = await request(owner.path, owner.guard, { method: owner.method, body: owner.body }); owner.accept(raw); pending = null; success = true; message.textContent = owner.label + "已完成。";
    } catch (error) {
      try { owner.guard(); } catch { return false; }
      if (knownRejection(error)) { pending = null; if (errorStatus(error) === 409) { owner.conflict?.(); message.textContent = "版本或活动任务冲突；选择已保留，请读取最新状态并明确重新审阅。"; } else message.textContent = "操作被拒绝；请检查授权、输入和服务能力。"; }
      else message.textContent = "操作结果未知；保留原命令，请检查服务状态或显式重试原操作。";
    } finally { busy = false; if (current()) { renderPending(); renderStage(); renderReview(); renderJob(); renderBinding(); if (selectedJob && activeJob(selectedJob)) scheduleJob(selectedJob.job_id, jobEpoch); } }
    if (success && current()) { try { await owner.after?.(); } catch { if (current()) message.textContent = "操作已完成，但重新读取失败；当前视图可能过期。"; } }
    return success;
  }
  async function mutate(label: string, path: string, body: Record<string, unknown>, accept: Pending["accept"], options: { confirm?: boolean; description?: string; method?: "POST" | "PATCH" | "DELETE"; after?: Pending["after"]; conflict?: Pending["conflict"]; test?: () => boolean } = {}): Promise<boolean> {
    if (!current() || locked()) return false;
    const check = guard(options.test), frozen = Object.freeze(structuredClone(body));
    if (options.confirm !== false) {
      busy = true;
      try {
        const yes = await ctx.dialogs.ask(label, (kb?.name ?? "个人知识库") + " · " + (options.description ?? label) + "。仅执行此步。", [["cancel", "取消"], ["yes", "确认操作"]] as const, "cancel");
        check(); if (yes !== "yes") return false;
      } catch { return false; } finally { busy = false; }
    }
    return execute({ label, path, body: frozen, method: options.method ?? "POST", guard: check, accept, after: options.after, conflict: options.conflict });
  }
  function buildCreate() {
    form?.dispose(); clear(createHost);
    form = createFeatureForm({ ...ctx, isCurrent: current, guard() { ctx.guard(); if (!current()) throw invalid(); } },  { id: "managed-create", title: "新建个人知识库", saveLabel: "创建知识库", leaveBehavior: "discard_only", fields: [{ key: "name", label: "名称", required: true }], validate(values) { return locked() ? "请先处理进行中或结果未知的操作。" : !has("kb.create") ? "服务未提供创建能力。" : validName(String(values.name).trim()) ? null : "名称不能为空、包含路径或超过 255 字节。"; },
      async submit(values) {
        let created: KBView | null = null;
        const ok = await mutate("创建知识库", P + "/kbs", { command_id: commandId(), name: String(values.name).trim() }, raw => { created = parseKB(raw); }, { confirm: false, after: async () => {
          if (!created) return; const value: KBView = created; kbs = [...(kbs ?? []).filter(k => k.kb_id !== value.kb_id), value]; closeCreate(); await selectKB(value.kb_id, true);
        } });
        if (!ok) throw new ApiError(0, "managed_pending", "创建未确认完成；请查看操作状态，勿更换命令重复创建。");
      },
    }); createHost.append(form.node);
  }
  function renderCatalog() { paintRows(); }
  async function discardDraft(): Promise<boolean> {
    // In-flight work must finish or be abandoned by an explicit choice. A scope
    // that can never own personal knowledge (platform operator, signed-out,
    // stale generation) holds no draft to protect: refusing to leave there
    // would strand the whole console on this page, so it always allows leaving.
    if (!current()) return true;
    if (busy || uploading || form?.isBusy()) return false;
    if (!pending && !form?.isDirty() && !queue.some(q => q.file) && !selectedAgent && !recoveryDraft.size) return true;
    const check = guard(), owner = pending, signature = JSON.stringify([form?.node.querySelector("input")?.value, queue.map(q => [q.command, q.state]), selectedAgent, [...recoveryDraft]]);
    const decision = await ctx.dialogs.ask("离开个人知识库", pending ? "操作可能已在服务端完成。离开会清除本页待确认载荷；导入请从服务端暂存重新检查原命令与回执，其他操作先核对目标状态，切勿重复创建。" : "本地输入和文件引用不会保存。服务端暂存与构建任务仍保留；离开不会自动导入、构建或激活。",  [["stay", "继续编辑"], ["discard", "放弃并离开"]] as const, "stay");
    try { check(); } catch { return false; }
    if (busy || uploading || pending !== owner || decision !== "discard" || signature !== JSON.stringify([form?.node.querySelector("input")?.value, queue.map(q => [q.command, q.state]), selectedAgent, [...recoveryDraft]])) return false;
    pending = null; eraseFiles(); selectedAgent = ""; resetRecoveryDraft(); closeCreate(); renderPending(); return true;
  }
  async function selectKB(id: string, created = false): Promise<boolean> {
    if (!current() || (!created && (locked() || form?.isBusy()))) return false;
    if (!created && (form?.isDirty() || queue.some(q => q.file) || selectedAgent || recoveryDraft.size) && !await discardDraft()) return false;
    if (!current() || !kbs?.some(k => k.kb_id === id)) return false;
    resetScope(); selected = id; kb = null; viewStep = null; lastAuto = -1; clear(stepsBody);
    stepsBody.append(kbHost, uploadHost, docsHost, jobsHost, reviewHost, bindHost); renderUploadShell(); renderBinding();
    rowId = "kb:" + id; paintRows(); paintPane(); syncSteps(); table.select(rowId); md.select(rowId);
    await loadKB(); return true;
  }
  async function loadKB() {
    if (!current() || !selected) return;
    if (!has("kb.get")) { clear(kbHost); kbHost.append(note("服务未提供知识库详情能力，不能准备变更。")); return; }
    const token = ++kbReadEpoch, check = readGuard(() => token === kbReadEpoch);
    try { kb = parseKB(await request(kbPath(), check), selected); check(); renderKB(); }
    catch { try { check(); kb = null; clear(kbHost); kbHost.append(note("知识库读取失败，状态未知；禁止写入。")); } catch {} return; }
    await Promise.all([loadDocuments(), loadJobs(), loadCandidates(), loadPublication(), loadStages()]);
    if (current() && selected) paintPane();
  }
  function renderKB() { syncSteps();
    clear(kbHost); if (!kb) return;
    kbHost.append(el("h3", "", "输入版本"), note(kb.kb_id), note("minimal_fts · 输入修订 " + kb.revision + " · 可用性代次 " + kb.eligibility_generation + " · " + kb.created_at), action("重新读取输入版本", () => { if (!locked()) void reviewInputs(); }, locked()));
    if (inputConflict) kbHost.append(note("输入版本冲突；重新读取后再次显式确认。"));
    renderStage();
  }
  async function reviewInputs() { const token = ++kbReadEpoch, check = readGuard(() => token === kbReadEpoch); try { const next = parseKB(await request(kbPath(), check), selected); kb = next; inputConflict = false; renderKB(); await loadDocuments(); } catch { try { check(); message.textContent = "最新输入版本读取失败。"; } catch {} } }
  function renderUploadShell() {
    clear(uploadHost); uploadHost.append(el("h2", "", "文档与 ZIP 暂存"), note("16 MiB / 文件 · 64 KiB / 分块 · 64 MiB / 暂存（上传与展开合计）· 256 条目。顺序上传；进度仅计服务端确认字节。"));
    const recover = draftInput("managed-recover-stage");
    uploadHost.append(action("创建上传暂存", () => { if (!kb || locked()) return; const target = selected, revision = kb.revision; void mutate("创建上传暂存", P + "/uploads", { kb_id: target, command_id: commandId() }, raw => {
      const next = parseStage(raw, target); eraseFiles(); stageEpoch++; adoptStage(next); if (!pins.has(next.stage_id) && next.import_recovery === null) pins.set(next.stage_id, { revision, command: commandId(), stale: false, submitted: false });
    }, { description: queue.some(q => q.state === "paused") ? "上传结果尚未确认。创建新暂存将放弃本地文件引用，但旧暂存与进度保留；请记录旧暂存 ID 并先检查，勿重复导入" : "创建独立暂存；旧暂存仍保留，当前本地文件引用会清除", after: () => { renderStage(); }, test: () => selected === target }); }, false, "uploads.create"), field("恢复已有暂存 ID", recover, "中断后可从服务端检查。文件引用仅存内存；重载后重新选择同一文件并校验 SHA-256。"), action("恢复暂存", () => { if (!locked() && UUID.test(recover.value)) void recoverStage(recover.value); }, false, "uploads.inspect"), stageListHost, stageHost);
  }
  async function loadStages(after?: string) {
    if (!has("uploads.list")) { clear(stageListHost); stageListHost.append(note("服务未提供暂存列表；请使用明确的暂存 ID 恢复，不会显示推测记录。")); return; }
    const token = ++listEpoch, check = readGuard(() => token === listEpoch);
    try {
      const page = parseStages(await request(kbPath() + "/uploads?limit=25&state=active" + (after ? "&after=" + encodeURIComponent(after) : ""), check), selected); check();
      if (!after) clear(stageListHost); stageNext = page.next_cursor;
      if (!page.stages.length && !after) stageListHost.append(note("没有活动暂存。"));
      for (const s of page.stages) renderStageSummary(s);
      if (stageNext) { const cursor = stageNext; const more = action("更多暂存", () => { more.disabled = true; void loadStages(cursor); }); stageListHost.append(more); }
    } catch { try { check(); if (!after) clear(stageListHost); stageListHost.append(note("暂存列表读取失败，状态未知；仍可按 ID 恢复。")); } catch {} }
  }
  function renderStageSummary(s: StageSummary) { stageListHost.append(action(s.stage_id + " · " + s.state + " · " + s.upload_count + " 文件", () => { if (!locked()) void recoverStage(s.stage_id); })); }
  async function recoverStage(id: string) {
    if (locked() || !current()) return;
    if (queue.some(q => q.file) && !await discardDraft()) return;
    eraseFiles(); stageEpoch++; inspectEpoch++; const token = stageEpoch, check = guard(() => token === stageEpoch); stage = null; receipt = null; importAck = false; clear(stageHost);
    try { const s = parseStage(await request(stagePath(id), check), selected, id); adoptStage(s); recoveryDraft.delete("managed-recover-stage"); const control = node.querySelector<HTMLInputElement>("#managed-recover-stage"); if (control) control.value = ""; renderStage(); if (receipt) await loadKB(); }
    catch { try { check(); stageHost.append(note("暂存读取失败，状态未知或不属于当前知识库。")); } catch {} }
  }
  function adoptStage(next: Stage) {
    const recovery = next.import_recovery, previous = pins.get(next.stage_id), owner = pendingImport(next);
    if (recovery) {
      if (previous?.submitted && (previous.command !== recovery.command_id || previous.revision !== recovery.expected_revision)) throw invalid();
      if (owner && (owner.body.command_id !== recovery.command_id || owner.body.expected_revision !== recovery.expected_revision || (owner.body.acknowledged_omissions_digest ?? null) !== next.omissions_digest)) throw invalid();
      // An unknown request's conflict callback still owns this pin. Preserve its
      // identity when inspection confirms the same immutable ledger reservation.
      const pin = previous?.command === recovery.command_id && previous.revision === recovery.expected_revision ? previous : { command: recovery.command_id, revision: recovery.expected_revision, stale: previous?.stale ?? false, submitted: true };
      pin.submitted = true; pins.set(next.stage_id, pin);
    }
    // parseStage validated receipt ownership, original command and per-entry
    // outcomes. A GET may confirm completion, but must never replay the POST.
    stage = next; receipt = next.import_receipt ?? null; importAck = false;
    if (receipt) {
      eraseFiles();
      if (owner) { pending = null; renderPending(); }
      message.textContent = "服务端导入回执已确认；不会重复提交导入。";
    } else mergeUploads();
  }
  function mergeUploads() {
    if (!stage) return;
    for (const u of stage.uploads) {
      let q = queue.find(q => q.command === u.command_id);
      if (!q) { q = { command: u.command_id, name: u.filename, size: u.size_bytes, offset: u.offset, state: u.offset === u.size_bytes ? "done" : "paused" }; queue.push(q); }
      else q.offset = u.offset;
    }
  }
  function renderStage() { syncSteps();
    clear(stageHost); if (!stage) return;
    const s = stage, pin = pins.get(s.stage_id), supported = s.import_recovery !== undefined && s.import_receipt !== undefined;
    stageHost.append(el("h3", "", "暂存 " + s.stage_id), note("状态 " + s.state), action("检查暂存", () => { if (!busy && !uploading) void inspectStage(); }, busy || uploading, "uploads.inspect"));
    if (!supported) stageHost.append(note("服务恢复能力不足：未返回导入恢复参数与回执字段。不能判定是否已提交，禁止猜测命令或修订；请升级服务后重新检查。"));
    else if (s.import_recovery) stageHost.append(note("已读取服务端原导入命令 · 固定输入修订 " + s.import_recovery.expected_revision + "。继续导入仅重试原始载荷，不改变修订或遗漏摘要。"));
    else stageHost.append(note("服务端尚未预留导入命令；首次导入仍需显式确认。"));
    if (pin && !s.import_recovery) stageHost.append(note("本次固定输入修订 " + pin.revision));
    if (s.state === "open") {
      const picker = input("managed-files", "", "file"); picker.multiple = true; picker.disabled = locked(); picker.accept = ".md,.txt,.pdf,.docx,.xlsx,.zip";
      picker.addEventListener("change", () => { if (!current() || !picker.isConnected || locked() || stage !== s) return; addFiles(Array.from(picker.files ?? [])); picker.value = ""; });
      stageHost.append(field("选择文档或 ZIP", picker, "重选续传文件必须与服务端 SHA-256 一致；不同内容不会覆盖已有上传。"));
      for (const q of queue) stageHost.append(note(q.name + " · " + q.offset + " / " + q.size + " bytes · " + q.state + " · 命令 " + q.command + (!q.file && q.state !== "done" ? " · 请重新选择文件" : "")));
      stageHost.append(action("上传所选文件", () => { void uploadQueue(false); }, locked() || !queue.some(q => q.file && q.state === "selected"), "uploads.begin"), action("暂停上传", pauseUpload, !uploading), action("检查上传进度", () => { void inspectQueue(); }, busy || uploading || !queue.length, "uploads.inspect"), action("继续上传", () => { void uploadQueue(true); }, locked() || !queue.some(q => q.file && q.state === "inspected"), "uploads.chunk"), action("封存并检查", () => { if (locked()) return; void mutate("封存并检查", stagePath(s.stage_id) + "/seal", {}, raw => { adoptStage(parseStage(raw, selected, s.stage_id)); }, { test: () => stage?.stage_id === s.stage_id, after: () => { renderStage(); } }); }, locked() || queue.some(q => q.state !== "done"), "uploads.seal"));
    }
    if (s.entries.length) {
      const table = el("table", "agents-table fluid"), head = el("tr"); for (const title of ["文件 / ZIP 路径", "结果", "原因", "字节"]) head.append(el("th", "", title)); table.append(head);
      for (const e of s.entries) { const row = el("tr"); for (const value of [e.filename + (e.archive_path ? " · " + e.archive_path : ""), e.outcome, e.reason ?? "—", String(e.size_bytes)]) row.append(el("td", "", value)); table.append(row); } stageHost.append(tableScroll(table));
    }
    if (!receipt && ["sealed", "importing"].includes(s.state)) {
      if (s.omissions_digest) {
        stageHost.append(note("部分条目将被省略 · digest " + s.omissions_digest));
        if (s.import_recovery) stageHost.append(note("此遗漏摘要已由原导入命令固定；继续操作仍使用同一摘要。"));
        else stageHost.append(check("managed-import-ack", "我已逐文件检查并确认此遗漏摘要", importAck, value => { if (!locked() && stage === s) { importAck = value; renderStage(); } }));
      }
      if (pin?.stale) stageHost.append(note("固定输入已冲突。禁止换修订重试；请中止并重新暂存。"));
      if (!pendingImport(s)) stageHost.append(action(s.import_recovery ? "继续导入" : "确认导入文档", () => { void importStage(); }, locked() || !supported || (!pin && !kb) || !!pin?.stale || !s.entries.some(e => e.outcome === "accepted") || (!s.import_recovery && !!s.omissions_digest && !importAck), "uploads.import"));
    }
    if (s.state === "imported") stageHost.append(note("已导入；尚不代表构建、激活或 Agent 可用。"));
    if (receipt) {
      stageHost.append(note("导入回执 · 修订 " + receipt.revision + " · 可用性代次 " + receipt.eligibility_generation + "；已提交，不再 POST。"));
      for (const d of receipt.documents) stageHost.append(note("已导入 " + (d.archive_path ?? d.filename) + " · 文档 " + d.document_id + " · 版本 " + d.version_id + " · 来源 " + d.source_id));
    }
    if (!receipt && s.state !== "aborted" && s.state !== "imported") stageHost.append(action("中止服务端暂存", () => { if (locked()) return; void mutate("中止服务端暂存", stagePath(s.stage_id) + "/abort", {}, raw => { adoptStage(parseStage(raw, selected, s.stage_id)); eraseFiles(); }, { description: "中止服务端暂存并清理暂存内容，不是暂停客户端；不会撤销已完成的导入", test: () => stage?.stage_id === s.stage_id }); }, locked(), "uploads.abort"));
  }
  function addFiles(files: UploadFile[]) {
    if (!stage || locked()) return;
    const added = files.filter(f => !queue.some(q => q.name === f.name && q.size === f.size));
    if (files.some(f => !validName(f.name) || f.size > MAX_UPLOAD_BYTES || f.size < 0) || queue.length + added.length > 256 || [...queue.map(q => q.size), ...added.map(f => f.size)].reduce((a, b) => a + b, 0) > 64 * 1024 * 1024) { message.textContent = "文件名或上传限额不符合要求；未加入文件。ZIP 展开限制还需服务端封存检查。"; return; }
    fileEpoch++;
    for (const q of queue) { delete q.resume; if (q.state === "inspected") q.state = "paused"; }
    for (const f of files) {
      const old = queue.find(q => q.name === f.name && q.size === f.size);
      if (old) { old.file = f; old.state = "paused"; delete old.resume; }
      else queue.push({ command: commandId(), name: f.name, size: f.size, file: f, offset: 0, state: "selected" });
    }
    renderStage();
  }
  function pauseUpload() { if (!uploading) return; uploadAbort?.abort(); uploadAbort = null; fileEpoch++; uploading = false; for (const q of queue) { if (q.state === "uploading") q.state = "paused"; delete q.resume; } message.textContent = "已暂停客户端；服务端暂存与已确认进度保留。先检查，再显式继续。"; renderStage(); }
  async function inspectStage() {
    if (!stage || busy || uploading) return;
    const id = stage.stage_id, token = ++inspectEpoch, scope = stageEpoch, check = readGuard(() => scope === stageEpoch && token === inspectEpoch && stage?.stage_id === id);
    try { const next = parseStage(await request(stagePath(id), check), selected, id); adoptStage(next); renderStage(); if (receipt) await loadKB(); } catch { try { check(); message.textContent = "暂存检查失败，状态未知；未执行任何写入。"; } catch {} }
  }
  async function inspectQueue() {
    if (!stage || busy || uploading) return;
    const id = stage.stage_id, scope = stageEpoch, token = ++fileEpoch, check = guard(() => token === fileEpoch && scope === stageEpoch && stage?.stage_id === id);
    for (const q of queue) { delete q.resume; if (q.state !== "done") q.state = "paused"; }
    try {
      for (const q of queue.filter(q => q.file && q.state !== "done")) { const resume = await inspectManagedUpload({ request: ctx.request, guard: check, stageId: id, commandId: q.command }); check(); q.resume = resume; q.offset = resume?.offset ?? 0; q.state = "inspected"; }
      check(); message.textContent = "检查完成；继续上传将先校验所选文件的 SHA-256。"; renderStage();
    } catch { try { check(); message.textContent = "上传检查失败，请重新检查；没有续传写入。"; renderStage(); } catch {} }
  }
  async function uploadQueue(resuming: boolean) {
    if (!stage || stage.state !== "open" || locked()) return;
    const id = stage.stage_id, scope = stageEpoch, token = fileEpoch, check = guard(() => token === fileEpoch && scope === stageEpoch && stage?.stage_id === id), abort = new AbortController();
    const work = queue.filter(q => q.file && q.state === (resuming ? "inspected" : "selected")); if (!work.length) return;
    uploading = true; uploadAbort = abort; renderStage();
    try {
      for (const q of work) {
        check(); q.state = "uploading";
        const resume = q.resume; delete q.resume;
        await uploadManagedFile({ request: ctx.request, guard: check, signal: abort.signal, stageId: id, commandId: q.command, file: q.file!, ...(resume ? { resume } : {}), onProgress(progress) { check(); q.offset = progress.offset; renderStage(); } });
        check(); q.state = "done";
      }
      message.textContent = "文件上传完成；请显式封存检查，然后导入。";
    } catch { try { check(); for (const q of work) if (q.state === "uploading") q.state = "paused"; message.textContent = "上传未确认完成。先检查服务端进度，再显式继续；不会自动重试。"; } catch {} }
    finally { if (token === fileEpoch && scope === stageEpoch && current()) { uploading = false; uploadAbort = null; renderStage(); } }
  }
  async function importStage() {
    const s = stage;
    if (!s || locked() || receipt || s.import_receipt || s.import_recovery === undefined || s.import_receipt === undefined || !["sealed", "importing"].includes(s.state) || (!s.import_recovery && !!s.omissions_digest && !importAck)) return;
    let pin = pins.get(s.stage_id);
    if (!pin) {
      // Only an explicit first-import action can allocate a new command, after
      // the server has confirmed there is no reservation. GET never does this.
      if (s.import_recovery !== null || !kb) return;
      pin = { command: commandId(), revision: kb.revision, stale: false, submitted: false }; pins.set(s.stage_id, pin);
    }
    if (pin.stale) return;
    pin.submitted = true;
    const target = selected, captured = pin, recovery = { command_id: pin.command, expected_revision: pin.revision };
    await mutate(s.import_recovery ? "继续导入" : "导入文档", stagePath(s.stage_id) + "/import", { ...recovery, ...(s.omissions_digest ? { acknowledged_omissions_digest: s.omissions_digest } : {}) }, raw => {
      const next = validateStageReceipt(parseImport(raw, target, s.stage_id, recovery.command_id), s, recovery);
      receipt = next; stage = { ...s, state: "imported", import_recovery: recovery, import_receipt: next }; eraseFiles();
    }, { description: "按固定输入修订 " + pin.revision + " 导入；遗漏摘要 " + (s.omissions_digest ?? "无") + "；不会替换原命令", test: () => stage?.stage_id === s.stage_id, conflict: () => { captured.stale = true; }, after: loadKB });
  }
  async function loadDocuments() {
    if (!has("documents.list")) return;
    const token = ++docEpoch, check = readGuard(() => token === docEpoch); docs = null; closeDownload(); clear(docsHost); clear(historyHost); docsHost.append(el("h2", "", "文档与来源"), note("正在读取文档…"));
    try {
      const rows = parseDocuments(await request(kbPath() + "/documents", check));
      // K's list returns eligible documents only. Re-read explicitly inspected or
      // revoked IDs, never invent a revoked record from a mutation acknowledgement.
      for (const id of historyIds) if (!rows.some(d => d.document_id === id) && has("documents.get")) rows.push(parseDocument(await request(kbPath() + "/documents/" + id, check), id));
      check(); docs = rows; renderDocuments();
    } catch { try { check(); docs = null; clear(docsHost); docsHost.append(note("文档读取失败，数量与状态未知。")); } catch {} }
  }
  function renderDocuments() {
    clear(docsHost); docsHost.append(el("h2", "", "文档与索引状态")); if (!docs) return;
    const pubCandId = publication?.candidate_id ?? null;
    const activeCand = pubCandId ? candidates?.find(c => c.candidate_id === pubCandId) ?? null : null;
    const latestCand = candidates?.[0] ?? null;
    const hasRunningBuild = jobs?.some(activeJob) ?? false;
    const latestJobFailed = !hasRunningBuild && jobs?.[0]?.state === "failed";
    const jobSkipped = createJobs.filter(j => j.kbId === selected && j.report).flatMap(j => [...(j.report?.omitted ?? []), ...(j.report?.skipped ?? [])]);
    const statusOf = (d: NonNullable<typeof docs>[number]) => {
      if (d.revoked || !d.eligible) return statusBadge("neutral", d.revoked ? "已撤销" : "不可用");
      if (activeCand?.document_ids.includes(d.document_id)) return statusBadge("ok", "索引成功");
      const omission = latestCand?.omissions.find(o => o.document_id === d.document_id);
      if (omission) return statusBadge("error", "索引失败：" + omission.reason);
      if (latestCand?.status === "ready" && latestCand.document_ids.includes(d.document_id)) return statusBadge("warn", "已建索引（待激活）");
      if (latestJobFailed) return statusBadge("error", "索引失败");
      return statusBadge("neutral", hasRunningBuild ? "索引中（待处理）" : "待处理");
    };
    const counts = { ok: 0, pending: 0, fail: 0, unavailable: 0 };
    for (const d of docs) {
      if (d.revoked || !d.eligible) counts.unavailable++;
      else if (activeCand?.document_ids.includes(d.document_id) || (latestCand?.status === "ready" && latestCand.document_ids.includes(d.document_id))) counts.ok++;
      else if (latestCand?.omissions.some(o => o.document_id === d.document_id) || latestJobFailed) counts.fail++;
      else counts.pending++;
    }
    counts.fail += jobSkipped.length;
    if (docs.length || jobSkipped.length) {
      docsHost.append(note("共 " + (docs.length + jobSkipped.length) + " 项 · 成功 " + counts.ok + " · 待处理 " + counts.pending + " · 失败 " + counts.fail + (counts.unavailable ? " · 不可用 " + counts.unavailable : "")));
    } else {
      docsHost.append(note("当前列表没有文档。可以先点击上方「导入文件夹 / 钉钉文档」，或按 ID 检查历史撤销文档。"));
    }
    const recover = draftInput("managed-document-id"); docsHost.append(field("检查历史文档 ID", recover), action("读取历史文档", () => { if (UUID.test(recover.value) && !busy) void history(recover.value); }));
    for (const d of docs) {
      const card = el("article", "panel detail-body");
      card.append(el("h3", "", d.version.filename), statusOf(d), note(d.document_id + " · " + (d.revoked ? "已撤销" : d.eligible ? "有效" : "不可用") + " · 版本 " + d.version.version_id + " · " + d.version.size_bytes + " bytes"), action("历史 " + d.version.filename, () => { if (!busy) void history(d.document_id); }, false, "documents.history"));
      if (!d.revoked) card.append(action("撤销文档 " + d.version.filename, () => { void revoke(d.document_id, false, d.version.filename); }, locked() || inputConflict, "documents.revoke"));
      if (d.eligible) for (const source of d.source_ids) card.append(action("停用来源 " + source, () => { void revoke(source, true, d.version.filename); }, locked() || inputConflict, "sources.disable"));
      docsHost.append(card);
    }
    for (const item of jobSkipped) {
      const card = el("article", "panel detail-body");
      card.append(el("h3", "", item.path), statusBadge("error", "导入失败"), note(item.reason || "未收录"));
      docsHost.append(card);
    }
    docsHost.append(historyHost);
  }
  async function history(id: string) {
    if (!has("documents.get") || !has("documents.history")) return;
    const token = ++docEpoch, check = readGuard(() => token === docEpoch); closeDownload(); clear(historyHost); historyHost.append(note("正在读取版本历史…"));
    try {
      const [raw, versions] = await Promise.all([request(kbPath() + "/documents/" + id, check), request(kbPath() + "/documents/" + id + "/history", check)]);
      const d = parseDocument(raw, id), rows = parseHistory(versions, id); check(); historyIds.add(id); clear(historyHost); historyHost.append(el("h3", "", d.version.filename + " · 版本历史"));
      if (d.revoked || !d.eligible) historyHost.append(note("已撤销或来源已停用：历史元数据保留，禁止读取正文。"));
      for (const v of rows) {
        const card = el("article", "panel detail-body"); card.append(note(v.version_id + " · 修订 " + v.revision + " · " + v.created_at), note(v.filename + " · " + v.size_bytes + " bytes · SHA-256 " + v.sha256));
        const url = safeOriginalURL(v.original_url); if (url) { const link = el("a", "", "原始来源链接"); link.href = url; link.target = "_blank"; link.rel = "noopener noreferrer"; card.append(link); }
        card.append(action("下载原件 " + v.filename, () => { void download(v, check); }, d.revoked || !d.eligible, "originals.download")); historyHost.append(card);
      }
      historyHost.append(downloadHost);
    } catch { try { check(); clear(historyHost); historyHost.append(note("历史读取失败或正文访问被拒绝；未产生下载。")); } catch {} }
  }
  async function download(version: Version, documentGuard: () => void) {
    if (!has("originals.download")) return;
    closeDownload(); const token = downloadEpoch, abort = new AbortController(); downloadAbort = abort;
    const check = () => { documentGuard(); if (token !== downloadEpoch || abort.signal.aborted) throw new DOMException("Stale original", "AbortError"); };
    try {
      check(); const d = parseDocument(await request(kbPath() + "/documents/" + version.document_id, check), version.document_id); if (d.revoked || !d.eligible || !validName(version.filename)) throw invalid();
      const raw = await request(kbPath() + "/documents/" + version.document_id + "/originals/" + version.version_id, check, { responseType: "bytes", signal: abort.signal });
      const binary = raw as ConsoleBinaryResponse;
      if (!binary || !(binary.bytes instanceof Uint8Array) || binary.bytes.byteLength !== version.size_bytes || binary.bytes.byteLength > MAX_UPLOAD_BYTES || sha256Bytes(binary.bytes) !== version.sha256) throw invalid();
      check(); objectURL = URL.createObjectURL(new Blob([binary.bytes.slice()], { type: "application/octet-stream" }));
      const link = el("a", "button", "保存原件 " + version.filename); link.href = objectURL; link.download = version.filename;
      link.addEventListener("click", event => { try { check(); } catch { event.preventDefault(); } });
      downloadHost.append(note("原件字节与 SHA-256 已核对。关闭或切换范围会释放下载链接。"), link, action("关闭原件下载", closeDownload));
    } catch { try { check(); closeDownload(); message.textContent = "原件下载失败或访问被拒绝；未生成替代文件。"; } catch {} }
  }
  async function revoke(id: string, source: boolean, name: string) {
    if (!kb || locked() || inputConflict) return; const command = commandId(), target = selected;
    await mutate(source ? "停用来源" : "撤销文档", kbPath() + (source ? "/sources/" : "/documents/") + id + (source ? "/disable" : "/revoke"), { command_id: command, expected_revision: kb.revision }, raw => { parseMutation(raw, target, command); for (const d of docs ?? []) if (source ? d.source_ids.includes(id) : d.document_id === id) historyIds.add(d.document_id); review = null; activationAck = false; bindingReady = false; closeDownload(); clear(historyHost); }, { description: name + " · 保留历史元数据；后续正文读取受当前资格限制，需要重新构建并审阅", conflict: () => { inputConflict = true; }, after: loadKB });
  }
  async function loadJobs() {
    if (!has("jobs.list")) { clear(jobsHost); jobsHost.append(note("服务尚未提供持久构建任务能力。")); return; }
    const token = ++jobsReadEpoch, check = readGuard(() => token === jobsReadEpoch); try { const result = parseJobs(await request(kbPath() + "/jobs", check), selected); jobs = result.jobs; jobsMore = result.has_more; renderJobs(); } catch { try { check(); jobs = null; clear(jobsHost); jobsHost.append(note("构建任务读取失败，状态未知。")); } catch {} }
  }
  function renderJobs() { syncSteps();
    clear(jobsHost); jobsHost.append(el("h2", "", "持久构建任务"), note("minimal_fts，无模型调用。离开页面不会取消任务；仅所选活动任务每秒只读检查一次。"), action("提交构建任务", () => { void submitBuild(); }, locked() || !kb || inputConflict, "builds.submit"));
    if (jobs) { if (!jobs.length) jobsHost.append(note("暂无构建任务。")); for (const j of jobs) jobsHost.append(action("查看任务 " + j.job_id, () => { if (!locked()) void selectJob(j); }), note(j.state + " · 输入修订 " + j.request.managedBuild.input_revision)); }
    if (jobsMore) jobsHost.append(note("仅显示最近 100 个任务；更多历史可用任务 ID 恢复。"));
    const recover = draftInput("managed-job-id"); jobsHost.append(field("恢复任务 ID", recover), action("恢复构建任务", () => { if (!locked() && /^job_[0-9a-f]{32}$/u.test(recover.value)) void selectJobId(recover.value); }, false, "jobs.get"), action("刷新任务与候选", () => { if (!busy) void Promise.all([loadJobs(), loadCandidates()]); }), jobHost); renderJob();
  }
  async function submitBuild() {
    if (!kb || locked() || inputConflict) return; const target = selected, body = { command_id: commandId(), input_revision: kb.revision, eligibility_generation: kb.eligibility_generation }; let accepted: Job | null = null;
    await mutate("提交构建任务", kbPath() + "/builds", body, raw => { accepted = parseJobResult(raw, target); if (accepted.request.managedBuild.command_id !== body.command_id || accepted.request.managedBuild.input_revision !== body.input_revision || accepted.request.managedBuild.eligibility_generation !== body.eligibility_generation) throw invalid(); }, { after: async () => { await loadJobs(); if (accepted) await selectJob(accepted); }, conflict: () => { inputConflict = true; } });
  }
  async function selectJob(j: Job) { selectedJob = j; await selectJobId(j.job_id, j); }
  async function selectJobId(id: string, initial: Job | null = null) { if (!current() || busy || uploading || pending) return; stopPoll(); jobEpoch++; selectedJob = initial; eventCursor = 0; events = []; eventsMore = false; clear(jobHost); await readJob(id, jobEpoch); }
  async function readJob(id: string, token = jobEpoch) {
    if (!has("jobs.get")) return;
    const read = ++jobReadEpoch, check = readGuard(() => token === jobEpoch && read === jobReadEpoch); stopPoll();
    try {
      const j = parseJobResult(await request(P + "/jobs/" + id, check), selected, id); check(); selectedJob = j;
      if (has("jobs.events")) {
        try { const page = parseEvents(await request(P + "/jobs/" + id + "/events?after=" + eventCursor + "&limit=100", check), id, eventCursor); events = [...events, ...page.events].slice(-300); eventCursor = page.next_cursor; eventsMore = page.has_more; } catch { check(); message.textContent = "任务事件读取失败；任务本身仍可检查。"; }
      }
      check(); renderJob(); if (activeJob(j)) scheduleJob(id, token); else await loadCandidates();
    } catch { try { check(); jobHost.append(note("任务读取失败，状态未知；不会自动重试写入。")); } catch {} }
  }
  function scheduleJob(id: string, token: number) { stopPoll(); timer = setTimeout(() => { timer = null; if (!current() || token !== jobEpoch || selectedJob?.job_id !== id) return; if (busy || uploading) scheduleJob(id, token); else void readJob(id, token); }, 1000); }
  function renderJob() { syncSteps();
    clear(jobHost); const j = selectedJob; if (!j) return;
    jobHost.append(el("h3", "", j.job_id), note(j.state + " · " + j.stage + " · " + j.progress_current + " / " + j.progress_total), note("命令 " + j.request.managedBuild.command_id + " · 输入修订 " + j.request.managedBuild.input_revision + " · 代次 " + j.request.managedBuild.eligibility_generation), note("创建 " + j.created_at + " · 更新 " + j.updated_at));
    if (j.retry_of) jobHost.append(note("重试来源 " + j.retry_of)); if (j.error_code) jobHost.append(note("任务未成功 · " + j.error_code)); if (j.result_build_id) jobHost.append(note("构建 " + j.result_build_id + "，仍需审阅候选并明确激活。"));
    for (const e of events) jobHost.append(note("#" + e.event_id + " · " + e.kind + " · " + e.stage + " · " + e.progress_current + " / " + e.progress_total));
    if (eventsMore) jobHost.append(action("更多任务事件", () => { if (!busy) void readJob(j.job_id); }));
    jobHost.append(action("检查所选任务", () => { if (!busy) void readJob(j.job_id); }, busy, "jobs.get"));
    if (["queued", "running", "cancelling"].includes(j.state)) jobHost.append(action("取消构建任务", () => { void jobCommand(j, false); }, locked() || j.cancel_requested, "jobs.cancel"));
    if (["failed", "cancelled", "interrupted"].includes(j.state)) jobHost.append(action("重试构建任务", () => { void jobCommand(j, true); }, locked(), "jobs.retry"));
  }
  async function jobCommand(j: Job, retry: boolean) {
    if (locked() || selectedJob?.job_id !== j.job_id) return; const target = selected, body = retry ? { command_id: commandId() } : {}; let accepted: Job | null = null;
    await mutate(retry ? "重试构建任务" : "取消构建任务", P + "/jobs/" + j.job_id + (retry ? "/retry" : "/cancel"), body, raw => { accepted = parseJobResult(raw, target, retry ? undefined : j.job_id); if (retry && accepted.request.managedBuild.command_id !== body.command_id) throw invalid(); selectedJob = accepted; }, { description: retry ? "创建持久重试，沿用原任务固定输入；不会改变为当前输入" : "请求取消服务端构建；保留任务历史", test: () => selectedJob?.job_id === j.job_id, after: async () => { await loadJobs(); if (accepted) await selectJob(accepted); } });
  }
  async function loadCandidates() {
    if (!has("candidates.list")) return; const token = ++candidatesReadEpoch, check = readGuard(() => token === candidatesReadEpoch); try { candidates = parseCandidates(await request(kbPath() + "/candidates", check), selected); renderReview(); } catch { try { check(); candidates = null; renderReview(); } catch {} }
  }
  async function loadPublication() {
    if (!has("publication.get")) return; const token = ++publicationReadEpoch, check = readGuard(() => token === publicationReadEpoch); try { publication = parsePublication(await request(kbPath() + "/publication", check), selected); renderReview(); renderBinding(); } catch { try { check(); publication = null; renderReview(); renderBinding(); } catch {} }
  }
  function renderReview() { syncSteps();
    clear(reviewHost); reviewHost.append(el("h2", "", "候选审阅与发布"));
    if (!publication) reviewHost.append(note("发布状态未知。")); else reviewHost.append(note("发布修订 " + publication.publication_revision + " · 当前候选 " + (publication.candidate_id ?? "未激活")), note("激活历史：" + (publication.activated_candidate_ids.join(" · ") || "无")));
    if (candidates === null) reviewHost.append(note("候选目录状态未知。")); else { if (!candidates.length) reviewHost.append(note("暂无候选。")); for (const c of candidates) reviewHost.append(action("审阅候选 " + c.candidate_id, () => { if (!locked()) void reviewCandidate(c.candidate_id); }), note(c.status + " · " + (c.build_id ?? "无可用构建"))); }
    if (!selectedCandidate) return;
    reviewHost.append(note("所选候选 " + selectedCandidate), action("重新审阅候选", () => { if (!locked()) void reviewCandidate(selectedCandidate); }, locked(), "candidates.get"));
    if (reviewConflict) reviewHost.append(note("版本冲突：所选候选保留，必须重新审阅；刷新不代表接受新版本。"));
    if (review) {
      reviewHost.append(note(review.candidate.status + " · 固定修订 " + review.candidate.input_revision + " · 代次 " + review.candidate.eligibility_generation + (review.stale ? " · stale" : "")), note("可用文档 " + review.candidate.document_ids.length + " · 构建 " + (review.candidate.build_id ?? "无")));
      for (const omission of review.omissions) reviewHost.append(note(omission.filename + " · " + omission.reason + " · " + omission.version_id));
      if (review.omissions_digest) reviewHost.append(note("遗漏摘要 " + review.omissions_digest), check("managed-activation-ack", "我已检查并接受此候选的全部遗漏", activationAck, value => { if (!locked()) { activationAck = value; renderReview(); } }));
    }
    reviewHost.append(action("激活此候选", () => { void activate(); }, locked() || reviewConflict || !review || !publication || !kb || !canActivate(review, publication, kb) || (!!review.omissions_digest && !activationAck), "publication.activate"));
  }
  async function reviewCandidate(id: string) {
    if (locked() || !has("candidates.get") || !has("publication.get") || !has("kb.get")) return; selectedCandidate = id; review = null; activationAck = false; bindingReady = false; publicationReadEpoch++; kbReadEpoch++; const token = ++reviewEpoch, check = readGuard(() => token === reviewEpoch && selectedCandidate === id); renderReview();
    try { const [r, p, k] = await Promise.all([request(kbPath() + "/candidates/" + id, check), request(kbPath() + "/publication", check), request(kbPath(), check)]); const next = parseReview(r, selected, id), pub = parsePublication(p, selected), input = parseKB(k, selected); check(); review = next; publication = pub; kb = input; reviewConflict = false; renderReview(); renderKB(); }
    catch { try { check(); review = null; renderReview(); message.textContent = "候选审阅失败，不能激活。"; } catch {} }
  }
  async function activate() {
    const r = review, pub = publication, k = kb; if (locked() || !r || !pub || !k || reviewConflict || !canActivate(r, pub, k) || (!!r.omissions_digest && !activationAck)) return;
    const target = selected;
    await mutate("激活候选", kbPath() + "/activate", { candidate_id: r.candidate.candidate_id, expected_publication_revision: pub.publication_revision, expected_input_revision: r.candidate.input_revision, expected_eligibility_generation: r.candidate.eligibility_generation, ...(r.omissions_digest ? { acknowledged_omissions_digest: r.omissions_digest } : {}) }, raw => { const next = parsePublication(raw, target); if (next.candidate_id !== r.candidate.candidate_id || next.build_id !== r.candidate.build_id) throw invalid(); publication = next; activationAck = false; bindingReady = false; }, { description: "候选 " + r.candidate.candidate_id + " · 发布修订 " + pub.publication_revision + " · 遗漏摘要 " + (r.omissions_digest ?? "无") + "；不会关联 Agent", conflict: () => { reviewConflict = true; activationAck = false; }, test: () => selectedCandidate === r.candidate.candidate_id });
  }
  function renderBinding() { syncSteps();
    clear(bindHost); bindHost.append(el("h2", "", "显式关联 Agent"), note("先验证活动发布与可查询目录，再选择本地 Agent。保留该 Agent 的所有已有知识库标识。"), action("读取可关联 Agent", () => { if (!locked()) void loadBinding(); }, locked(), "publication.get"));
    if (bindingMessage) bindHost.append(note(bindingMessage));
    if (!agents) return;
    const control = select("managed-agent", [["", "请选择本地 Agent"], ...agents.filter(a => a.kind === "local").map(a => [a.agentId, a.displayName] as const)], selectedAgent); control.disabled = locked(); control.addEventListener("change", () => { if (current() && control.isConnected && !locked()) { selectedAgent = control.value; renderBinding(); } });
    bindHost.append(field("目标 Agent", control), action("关联所选 Agent", () => { void bindAgent(); }, locked() || !bindingReady || !selectedAgent));
  }
  async function loadBinding() {
    const token = ++bindEpoch, check = readGuard(() => token === bindEpoch); bindingReady = false; bindingMessage = "正在核对活动发布与可查询目录…"; renderBinding();
    try { const [a, p, c] = await Promise.all([request("/agents", check), request(kbPath() + "/publication", check), request("/knowloom/kbs", check)]); const next = parseAgents(a), pub = parsePublication(p, selected); check(); agents = next; publication = pub; bindingReady = !!pub.candidate_id && !!pub.build_id && queryable(c, selected); bindingMessage = bindingReady ? "活动发布与目录已核对；尚未关联。" : "尚未同时满足活动发布与可查询目录；不可声明 Agent 可用。"; renderBinding(); }
    catch { try { check(); agents = null; bindingMessage = "Agent 或发布 / 目录读取失败，可用性未知。"; renderBinding(); } catch {} }
  }
  async function bindAgent() {
    const original = agents?.find(a => a.agentId === selectedAgent && a.kind === "local"); if (!original || locked() || !bindingReady) return;
    const id = original.agentId, target = selected, token = bindEpoch, check = guard(() => token === bindEpoch && selectedAgent === id);
    // Read-only preflight never implies mutation consent. Confirmation follows these reads.
    bindingReady = false; renderBinding();
    try {
      const [a, p, c] = await Promise.all([request("/agents", check), request(kbPath() + "/publication", check), request("/knowloom/kbs", check)]); const fresh = parseAgents(a).find(a => a.agentId === id && a.kind === "local"), pub = parsePublication(p, target); check();
      if (!fresh || !pub.candidate_id || !pub.build_id || !queryable(c, target)) throw invalid();
      if (fresh.revision !== original.revision || JSON.stringify(fresh.knowloomKbs) !== JSON.stringify(original.knowloomKbs)) { agents = parseAgents(a); bindingMessage = "Agent 版本冲突；请重新读取并选择确认，未写入。"; renderBinding(); return; }
      const kbs = fresh.knowloomKbs.includes(target) ? [...fresh.knowloomKbs] : [...fresh.knowloomKbs, target]; if (kbs.length > 16) { bindingMessage = "Agent 已达到 16 个知识库上限；不会移除已有标识。"; renderBinding(); return; }
      let saved: Agent | null = null;
      await mutate("关联 Agent", "/agents/" + encodeURIComponent(id), { expectedRevision: fresh.revision, knowloomKbs: kbs }, raw => { saved = parseAgent(raw); if (saved.agentId !== id || saved.revision <= fresh.revision || JSON.stringify(saved.knowloomKbs) !== JSON.stringify(kbs)) throw invalid(); }, { method: "PATCH", description: fresh.displayName + " ← " + (kb?.name ?? target) + "；保留 " + fresh.knowloomKbs.length + " 个已有标识", test: () => selectedAgent === id && bindEpoch === token, conflict: () => { bindingReady = false; bindingMessage = "Agent 版本冲突；保留选择，重新读取后确认。"; }, after: async () => {
        const [p, c] = await Promise.all([request(kbPath() + "/publication", check), request("/knowloom/kbs", check)]); const pub = parsePublication(p, target); check(); bindingMessage = pub.candidate_id && pub.build_id && queryable(c, target) ? "已关联 " + original.displayName + "；活动发布与可查询目录已再次核对。" : "关联已保存，但当前可查询性未确认。"; if (saved && agents) agents = agents.map(a => a.agentId === id ? saved! : a); selectedAgent = ""; renderBinding();
      } });
    } catch { try { check(); bindingMessage = "关联前核对失败，未声明 Agent 可用；请重新读取。"; renderBinding(); } catch {} }
  }
  // --- rows, detail pane and the build stepper ---------------------------------------------------------------------
  const sourceOf = (row: LibraryRow) => sources.items()?.find(item => item.sourceId === row.sourceId) ?? null;
  const historicalStatus: LibraryStatus = { kind: "warn", text: "历史快照" };
  function kbStatus(k: KBView, match: VisibleKb | undefined): LibraryStatus {
    if (managedDown) return historicalStatus;
    // Visibility/authorization snapshots outrank workflow progress in row and detail headers.
    if (match?.stale || sources.sourceStale("self")) return historicalStatus;
    if (k.kb_id === selected && kb && jobs?.some(activeJob)) return STATUS.building;
    if (k.kb_id === selected && kb) {
      if (publication?.candidate_id) return STATUS.ready;
      if (candidates?.some(c => c.status === "ready")) return STATUS.review;
      return STATUS.inactive;
    }
    return match?.queryable ? STATUS.ready : STATUS.inactive;
  }
  function buildRows(): LibraryRow[] {
    const out: LibraryRow[] = [], visible = sources.visibleKbs();
    for (const job of createJobs) {
      if (job.state === "cancelled" || (job.state === "succeeded" && !bindingPending(job))) continue;
      const status: LibraryStatus = job.state === "awaiting_upload" ? { kind: "warn", text: STATE_TEXT.awaiting_upload } : job.state === "failed" ? { kind: "error", text: STATE_TEXT.failed }
        : job.state === "succeeded" ? { kind: "warn", text: "待关联 Agent" } : { kind: "neutral", text: "创建中 " + displayPercent(job) + "%" };
      out.push({ id: "job:" + job.jobId, kind: "job", name: job.name, origin: "本人", status, refs: [], updatedAt: job.updatedAt || null, jobId: job.jobId,
        ...(status.text.startsWith("创建中") ? { progress: displayPercent(job) } : {}) });
    }
    for (const k of kbs ?? []) {
      const match = visible?.find(v => v.source === "self" && v.kbId === k.kb_id);
      out.push({ id: "kb:" + k.kb_id, kind: "kb", name: k.name, origin: "本人", status: kbStatus(k, match), refs: [k.kb_id, ...(match ? [match.ref] : [])], updatedAt: timeOf(k.created_at), kbId: k.kb_id });
    }
    for (const s of sources.items() ?? []) {
      const mine = (visible ?? []).filter(v => v.source === "user" && v.sourceId === "u:" + s.sourceId), tested = sources.tested(s.sourceId), reachable = sources.availability()?.get("u:" + s.sourceId);
      const stale = sources.sourceStale("u:" + s.sourceId);
      const status = stale ? historicalStatus : tested && !tested.ok ? STATUS.down : reachable === false ? STATUS.down : !s.tokenConfigured ? STATUS.inactive : reachable === true || tested?.ok || mine.some(v => v.queryable) ? STATUS.ready : STATUS.inactive;
      out.push({ id: "source:" + s.sourceId, kind: "source", name: s.label, origin: "本人", status, refs: mine.map(v => v.ref), updatedAt: null, sourceId: s.sourceId });
    }
    for (const v of visible ?? []) if (v.source === "provisioned") out.push({ id: "shared:" + v.ref, kind: "shared", name: v.name, origin: "平台共享", status: v.stale ? historicalStatus : v.queryable ? STATUS.ready : STATUS.down, refs: [v.ref], updatedAt: null, kbId: v.kbId, label: v.label, docs: v.docs });
    return out;
  }
  function paintEmpty() {
    emptyBox.replaceChildren();
    const loaded = kbs !== null || sources.loaded() || managedDown;
    if (managedDown || sources.failed() || sources.partial()) emptyBox.append(emptyState({ message: "未能完整读取知识库，请先按上方提示重试；失败或部分失败不等于空目录。" }));
    else if (!loaded) emptyBox.append(emptyState({ message: "正在读取知识库…" }));
    else emptyBox.append(emptyState({ message: "还没有知识库。可以先建空库，或直接从钉钉文档 / 本地文件夹创建。", action: { label: "新建知识库", onClick: () => { void openWizard(); } } }), button("新建空知识库", () => { void openCreate(); }, "button"));
  }
  function paintError() {
    errorHost.replaceChildren();
    if (!personal() || !(managedDown || sources.failed() || sources.partial())) return;
    const scope = managedDown ? "本人知识库目录未能读取；" : sources.metadataFailed() ? "来源配置未能读取；" : "可见知识库目录未能完整读取；";
    const text = sources.stale() ? "知识库服务暂不可用，已保留最近成功读取的目录（stale）；历史快照的当前可用性与授权未确认，请稍后重试。"
      : sources.partial() ? "知识库服务暂不可用，部分来源未能读取；失败来源保留历史快照，当前可用性与授权未确认，不把部分失败当作空目录或撤销。"
      : "知识库服务暂不可用，部分内容未能读取；请稍后重试。";
    errorHost.append(errorBar({ code: managedCode, message: scope + text, retry: () => { void refresh(); } }));
  }
  function paintRows() {
    if (disposed) return;
    rowList = buildRows(); paintedStatus = JSON.stringify(rowList.map(r => [r.id, r.status.text]));
    const shown = search ? rowList.filter(row => row.name.toLowerCase().includes(search)) : rowList;
    paintEmpty(); table.setRows(shown); table.select(rowId);
    const own = rowList.filter(r => r.origin === "本人").length, shared = rowList.length - own;
    if (kbs !== null || sources.loaded()) shell.setSubtitle(subtitle(own, shared));
    table.setCounts(shown.length + " 个");
    if (rowId !== null && !rowList.some(r => r.id === rowId)) md.select(null);
  }
  function selectRow(id: string) { if (current() && rowList.some(r => r.id === id)) { table.select(id); md.select(id); } }
  async function chooseRow(id: string | null) {
    if (id === rowId || !current()) return;
    const prev = rowId, row = id === null ? null : rowList.find(r => r.id === id) ?? null;
    if (id !== null && !row) return;
    const revert = () => { if (current() && rowId === prev) { table.select(prev); md.select(prev); } };
    if (row?.kind === "job") { openJob(row.jobId!); revert(); return; }
    if (row?.kind === "kb") { if (!await selectKB(row.kbId!)) revert(); return; }
    if (selected) {
      if (busy || uploading || form?.isBusy()) { revert(); return; }
      if ((pending || form?.isDirty() || queue.some(q => q.file) || selectedAgent || recoveryDraft.size) && !await discardDraft()) { revert(); return; }
      if (!current() || rowId !== prev) return;
      resetScope(); selected = ""; kb = null; clear(stepsBody);
    }
    rowId = id; paintPane();
  }
  function usedSection(row: LibraryRow): HTMLElement {
    const list = usedBy(agentRefs, row.refs), box = el("section", "vk-used");
    box.append(el("h3", "", list === null ? "用于 Agent" : "用于 " + list.length + " 个 Agent"));
    if (list === null) box.append(note("Agent 列表读取失败，用量未知。"));
    else if (!list.length) box.append(note(row.kind === "kb" ? "还没有 Agent 使用它；激活后可在「关联 Agent」一步关联。" : "还没有 Agent 使用它；可在 Agent 的「知识与技能」中绑定。"));
    for (const agent of list ?? []) {
      const line = el("div", "vk-used-row"); line.dataset.agentId = agent.agentId;
      line.append(el("span", "", agent.displayName), button("去管理", () => { if (current()) ctx.navigate("#agents/" + encodeURIComponent(agent.agentId)); }, "button small"));
      box.append(line);
    }
    return box;
  }
  function head(row: LibraryRow): HTMLElement {
    const box = el("div", "vk-head"), meta = el("div", "vk-meta");
    meta.append(el("span", "muted", "来源：" + row.origin + (row.kind === "shared" && row.label ? "（" + row.label + "）" : "")), statusBadge(row.status.kind, row.status.text));
    if (row.status.text === "历史快照") meta.append(el("span", "muted", "当前可用性与授权未确认"));
    box.append(el("h2", "", row.name), meta);
    return box;
  }
  function dingtalkEntry(row: LibraryRow): HTMLElement {
    const box = el("section", "vk-entry"), kbId = row.kbId;
    if (kbId === undefined) return box;
    box.append(el("h3", "", "导入文件夹 / 钉钉文档"), note("粘贴钉钉文档、文件夹或知识库链接（可一次填多行），或直接上传本地文件夹。同名文档会先撤销旧版本再导入新内容；内容没有变化的文档自动跳过。"), button("导入文件夹 / 钉钉文档", () => { if (current() && !locked()) openWizard({ kbId, name: row.name }); }, "button primary"));
    return box;
  }
  function isEmptyKb(): boolean {
    return !!kb && kb.revision === 0 && docs?.length === 0 && jobs?.length === 0 && candidates?.length === 0 && publication?.candidate_id === null && !stage;
  }
  function canDelete(): boolean {
    return !!kb && has("kb.delete");
  }
  function deleteSection(row: LibraryRow): HTMLElement {
    const box = el("section", "vk-danger"), ready = canDelete();
    box.append(el("h3", "", "删除知识库"), note(isEmptyKb() ? "知识库为空；删除后无法恢复。" : "该知识库已有文档、版本或构建记录；删除会一并清理这些内容且无法恢复。"));
    if (!has("kb.delete")) box.append(note("当前服务端版本尚未提供删除能力，请先升级服务。"));
    box.append(action("删除知识库", () => { void removeKb(row); }, locked() || !ready, "kb.delete"));
    return box;
  }
  async function removeKb(row: LibraryRow): Promise<void> {
    const id = row.kbId;
    if (!id || id !== selected || !kb || locked() || !has("kb.delete")) return;
    const name = row.name, empty = isEmptyKb(), check = guard(() => selected === id);
    let impact: { agents: { displayName: string }[]; shareCount: number; groupCount: number; discoverable: boolean; token: string };
    busy = true;
    try {
      const raw = await request(kbPath(id) + "/deletion-impact", check);
      const value = raw as typeof impact;
      if (!value || !Array.isArray(value.agents) || value.agents.some(a => !a || typeof a.displayName !== "string") ||
          !Number.isSafeInteger(value.shareCount) || value.shareCount < 0 || !Number.isSafeInteger(value.groupCount) || value.groupCount < 0 ||
          typeof value.discoverable !== "boolean" || typeof value.token !== "string" || !/^[a-f0-9]{64}$/u.test(value.token)) throw invalid();
      impact = value;
    } catch { if (current()) message.textContent = "无法读取删除影响范围，请稍后重试；未删除。"; return; }
    finally { busy = false; }
    const scope = "；自动解绑 " + impact.agents.length + " 个 Agent" + (impact.agents.length ? "（" + impact.agents.map(a => a.displayName).join("、") + "）" : "") +
      "；从 " + impact.shareCount + " 项共享授权、" + impact.groupCount + " 个群中移除此知识库，保留其他知识库授权" + (impact.discoverable ? "；同时取消平台可发现" : "");
    await mutate("删除知识库", P + "/kbs/" + encodeURIComponent(id) + "?impact=" + impact.token, { command_id: commandId() }, raw => {
      const r = raw as { kb_id?: unknown } | null;
      if (!r || r.kb_id !== id) throw invalid();
    }, {
      method: "DELETE",
      description: empty
        ? "空知识库「" + name + "」将被永久删除，无法恢复；引用它的 Agent 会失去该知识库" + scope
        : "知识库「" + name + "」及其全部文档、版本与构建产物将被永久删除，无法恢复；引用它的 Agent 会失去该知识库" + scope,
      after: async () => {
        kbs = (kbs ?? []).filter(item => item.kb_id !== id);
        rowId = null; selected = ""; kb = null; resetScope(); clear(stepsBody);
        paintRows(); paintPane();
        await refresh();
        if (current()) message.textContent = "已删除知识库「" + name + "」。";
      },
    });
  }
  function renderOther(row: LibraryRow) {
    otherPane.replaceChildren(head(row));
    if (row.kind === "shared") {
      const stale = row.status.text === "历史快照";
      otherPane.append(note((stale ? "历史快照中的平台共享知识库 · 当前可用性与平台授权未确认" : "平台共享给你的知识库") + " · " + (row.docs ?? 0) + " 篇" + (stale || row.status.text === "可用" ? "" : " · 当前不可检索")), note("只读：平台共享的知识库不能在这里修改或删除。"), usedSection(row));
      return;
    }
    const source = sourceOf(row);
    if (!source) { otherPane.append(note("这个来源已不存在，请刷新。")); return; }
    const stale = sources.sourceStale("u:" + source.sourceId);
    if (stale) otherPane.append(note("历史快照：该来源目录与配置的当前可用性与授权未确认；刷新成功前不代表当前已授权。"));
    const connection = el("section", "vk-connection");
    const address = el("div", "vk-line"); address.append(el("span", "", "地址：" + hostOf(source.url)));
    const tokenLine = el("div", "vk-line"); tokenLine.dataset.part = "token"; tokenLine.append(el("span", "", (stale ? "令牌（历史快照）：" : "令牌：") + (source.tokenConfigured ? "已配置" : "未配置")), button(source.tokenConfigured ? "轮换" : "配置令牌", () => { void sources.openRotate(source); }, "button small"));
    const probe = button("测试连接", () => { void sources.test(source); }, "button small"); probe.disabled = sources.testing(source.sourceId);
    const outcome = el("p", "vk-result", sources.testing(source.sourceId) ? "正在测试…" : sources.tested(source.sourceId)?.text ?? ""); outcome.setAttribute("role", "status");
    connection.append(el("h3", "", "连接"), address, tokenLine, probe, outcome);
    const kbList = el("section", "vk-kbs"); kbList.append(el("h3", "", stale ? "可见知识库（历史快照）" : "可见知识库"));
    const mine = (sources.visibleKbs() ?? []).filter(v => v.source === "user" && v.sourceId === "u:" + source.sourceId);
    if (!mine.length) kbList.append(note(stale ? "当前目录读取未确认；没有可确认的新知识库，不把失败当作撤销。" : "暂时没有可见的知识库；点「测试连接」确认来源是否可达。"));
    for (const v of mine) kbList.append(el("p", "vk-kb-row", v.name + " · " + v.docs + " 篇" + (v.stale ? " · 历史快照，当前可用性与授权未确认" : v.queryable ? "" : " · 不可检索")));
    otherPane.append(connection, kbList, usedSection(row));
  }
  function paintPane() {
    if (disposed) return;
    const row = rowList.find(r => r.id === rowId) ?? null;
    placeholder.hidden = row !== null; managedPane.hidden = row?.kind !== "kb"; otherPane.hidden = row === null || row.kind === "kb";
    if (!row) return;
    if (row.kind === "kb") headHost.replaceChildren(head(row), offers.render(row.kbId!), dingtalkEntry(row), usedSection(row), deleteSection(row)); else renderOther(row);
  }
  /** The step the data says we are at; clicking a step only changes what is shown, never the progress. */
  function autoStep(): number {
    if (!kb) return 1;
    if (publication?.candidate_id && publication.build_id) return 6;
    if (review) return 5;
    if (candidates?.length && !jobs?.some(activeJob)) return 4;
    if (jobs?.length || kb.revision > 0) return 3;
    if (stage && (stage.entries.length || receipt)) return 2;
    return 1;
  }
  function syncSteps() {
    if (disposed) return;
    const auto = autoStep(); if (auto !== lastAuto) { viewStep = null; lastAuto = auto; }
    const view = viewStep ?? auto, groups: HTMLElement[][] = [[kbHost], [kbHost, uploadHost], [kbHost, uploadHost, docsHost], [kbHost, jobsHost], [kbHost, reviewHost], [kbHost, reviewHost], [kbHost, bindHost]];
    steps.set(auto);
    Array.from(steps.el.children).forEach((item, index) => { (item as HTMLElement).dataset.view = index === view ? "1" : "0"; });
    for (const host of [kbHost, uploadHost, docsHost, jobsHost, reviewHost, bindHost]) host.hidden = !groups[view]!.includes(host);
    if (rowId?.startsWith("kb:") && JSON.stringify(buildRows().map(r => [r.id, r.status.text])) !== paintedStatus) { paintRows(); paintPane(); }
  }
  async function loadAgents() {
    const token = ++agentsEpoch;
    try { const raw = await ctx.request("/agents"); if (!current() || token !== agentsEpoch) return; agentRefs = parseAgentRefs(raw); }
    catch { if (!current() || token !== agentsEpoch) return; agentRefs = null; }
    paintRows(); paintPane();
  }
  // --- one-click creation: wizard drawer, progress drawer and the in-flight job rows ----------------------------------
  let createJobs: JobView[] = [], wizard: Wizard | null = null, jobPanel: { drawer: { close(): void }; isBusy(): boolean; dispose(): void } | null = null, jobsTimer: ReturnType<typeof setTimeout> | null = null, createJobsEpoch = 0;
  const picked = new Map<string, PickedFile>();
  const wizardDeps = () => ({ ctx, visible: () => current(), pollMs, picked, onJob: noteJob, onClosed: () => { wizard = null; jobPanel = null; void loadCreateJobs(); void loadKBsQuietly(); void offers.load(); } });
  function noteJob(job: JobView) {
    if (!current()) return;
    createJobs = [job, ...createJobs.filter(j => j.jobId !== job.jobId)];
    paintRows(); if (job.state === "succeeded") void loadKBsQuietly();
  }
  async function loadKBsQuietly() { if (!current() || busy || uploading) return; try { const rows = parseKBs(await ctx.request(P + "/kbs")); if (current()) { kbs = rows; paintRows(); paintPane(); } } catch { /* the next refresh reports it */ } }
  function openWizard(target?: { kbId: string; name: string }) {
    if (!current() || wizard || jobPanel) return;
    wizard = openCreateWizard({ ...wizardDeps(), ...(target === undefined ? {} : { target }) });
  }
  function openJob(jobId: string) {
    const job = createJobs.find(j => j.jobId === jobId);
    if (!current() || !job || wizard || jobPanel) return;
    jobPanel = openJobDrawer(wizardDeps(), job);
  }
  async function loadCreateJobs() {
    if (!current()) return;
    const token = ++createJobsEpoch;
    if (jobsTimer !== null) clearTimeout(jobsTimer);
    jobsTimer = null;
    try {
      const list = parseCreateJobs(await ctx.request("/knowledge/create-jobs"));
      if (!current() || token !== createJobsEpoch) return;
      if (list) {
        // Rows follow the server; a job the open panel just reported stays until the next list read confirms it.
        createJobs = list; paintRows();
        if (list.some(j => !isTerminal(j) && j.state !== "awaiting_upload") && !wizard && !jobPanel) jobsTimer = setTimeout(() => { void loadCreateJobs(); }, pollMs * 3);
      }
    } catch { /* the create-job list is optional chrome; the KB list reports its own failures */ }
  }
  function closeCreate() { const panel = createPanel; createPanel = null; form?.dispose(); form = null; clear(createHost); panel?.close(); }
  async function openCreate() {
    if (!current() || createPanel || locked() || !available) { if (current() && !available) message.textContent = "个人知识服务暂不可用，暂时不能新建知识库。"; return; }
    buildCreate();
    const panel: Drawer = drawer({ title: "新建知识库", width: 480, confirmClose: async () => !form || await form.beforeLeave(), onClose: () => { if (createPanel === panel) { createPanel = null; form?.dispose(); form = null; clear(createHost); } } });
    createPanel = panel; panel.body.append(createHost);
  }
  async function refresh() {
    if (disposed || !ctx.isCurrent() || !node.isConnected) return;
    if (!personal()) {
      // No personal gateway for this session: show only the way out.
      md.el.hidden = true; shell.el.querySelectorAll(".vl-page-actions").forEach(actions => { (actions as HTMLElement).hidden = true; }); errorHost.replaceChildren();
      message.textContent = "个人知识库需要个人账号登录。平台操作者不能访问个人管理网关；请退出操作者会话，在登录页选择「帐号登录」以个人帐号进入本控制台后再管理。"; return;
    }
    md.el.hidden = false; shell.el.querySelectorAll(".vl-page-actions").forEach(actions => { (actions as HTMLElement).hidden = false; });
    void offers.load(); void sources.load(); void loadAgents(); void loadCreateJobs();
    if (busy || uploading || form?.isBusy()) return;
    if (pending || form?.isDirty()) { message.textContent = "已保留草稿或结果未知的原操作；请先处理，不会重建载荷。"; return; }
    const token = ++catalogEpoch, check = guard(() => token === catalogEpoch);
    message.textContent = "";
    try {
      const caps = parseCapabilities(await readCatalog(ctx, P + "/capabilities", check)); if (!caps.has("kb.list")) throw invalid();
      const rows = parseKBs(await readCatalog(ctx, P + "/kbs", check)); check();
      available = true; managedDown = false; managedCode = null; features = caps; kbs = rows; updatedAt = Date.now(); shell.tick();
      paintError(); paintRows(); paintPane(); if (selected) await loadKB();
    } catch (error) {
      try { check(); available = false; managedDown = true; managedCode = describeError(error).code; shell.tick(); paintError(); paintRows(); paintPane(); renderStage(); renderReview(); renderBinding(); } catch {}
    }
  }
  return { node, refresh, isBusy: () => busy || offers.isBusy() || uploading || !!form?.isBusy() || sources.isBusy() || !!wizard?.isBusy() || !!jobPanel?.isBusy(), isDirty: () => sources.isDirty() || !!wizard?.isDirty() || !!pending || !!form?.isDirty() || queue.some(q => !!q.file) || !!selectedAgent || recoveryDraft.size > 0,
    beforeLeave: async () => {
      if (offers.isBusy()) return false;
      if (wizard?.isBusy() || jobPanel?.isBusy()) {
        let leave = "stay";
        try { leave = await ctx.dialogs.ask("离开知识库页", "正在上传或关联，离开会中断。上传可稍后在列表里「重新选择文件继续」。", [["stay", "留在此页"], ["leave", "离开"]] as const, "stay"); } catch { /* stay */ }
        if (leave !== "leave") return false;
      }
      return (await discardDraft()) && (await sources.beforeLeave());
    },
    dispose() { offers.dispose(); disposed = true; if (jobsTimer !== null) clearTimeout(jobsTimer); createJobsEpoch++; wizard?.dispose(); jobPanel?.dispose(); wizard = null; jobPanel = null; picked.clear(); sources.dispose(); md.dispose(); shell.dispose(); createPanel?.close(); createPanel = null; resetScope(); catalogEpoch++; pending = null; pins.clear(); form?.dispose(); form = null; kbs = null; features.clear(); selected = ""; kb = null; clear(node); },
  };
}
