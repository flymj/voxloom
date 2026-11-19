import type { FeatureContext } from "../types.ts";
import { sessionsForAgentHash } from "../../core/routes.ts";
import { button, el, note } from "../../ui/dom.ts";
import { describeError } from "../../ui/index.ts";
import { commandId, parseAgents, type Agent } from "./model.ts";
import {
  bindingPending, displayPercent, errorStatusOf, errorText, formatBytes, formatCount, isTerminal, parseJob, phaseName, phaseOfError, reasonText, serverPath, unboundAgents,
  type JobView, type Phase,
} from "./create-model.ts";
import { JOBS, missingFiles, pickedKey, uploadJobFiles, type PickedFile } from "./create-upload.ts";
import { createKnowledgeOffersController } from "./offers.ts";

export interface ProgressDeps {
  ctx: FeatureContext;
  body: HTMLElement;
  footer: HTMLElement;
  /** The Console page that owns the view is still the live, visible one. */
  visible: () => boolean;
  pollMs: number;
  /** Files picked in this page session, by relPath+size; absent after a reload. */
  picked: Map<string, PickedFile>;
  /** Every fresh JobView, for the list rows. */
  onJob: (job: JobView) => void;
  close: () => void;
}
export interface ProgressHandle { isBusy(): boolean; dispose(): void; update(job: JobView): void }

const MARK: Record<Phase["state"], string> = { done: "✓", active: "●", pending: "○", failed: "✕", skipped: "–" };
const path = (job: JobView, tail = "") => JOBS + "/" + encodeURIComponent(job.jobId) + tail;

/** The single progress view of one creation job: bar, phase list, upload resume, cancel / retry and Agent association. */
export function mountProgress(deps: ProgressDeps, initial: JobView): ProgressHandle {
  const { ctx } = deps;
  let job = initial, disposed = false, epoch = 0, timer: ReturnType<typeof setTimeout> | null = null;
  let uploading = false, uploaded = 0, uploadTotal = 0, uploadError = "", working = false, binding = false, bindError = "", shown = 0, startedFor = "";
  const names = new Map<string, string>();
  const live = () => !disposed && ctx.isCurrent() && deps.visible();
  const offers = createKnowledgeOffersController(ctx, live, () => render());
  let offerScope = "";
  function loadSharing() {
    const scope = job.kbId === null ? "" : job.kbId + ":" + String(isTerminal(job));
    if (!scope || scope === offerScope) return;
    offerScope = scope;
    void offers.load();
  }
  const guarded = () => { const scope = epoch; return () => { ctx.guard(); if (!live() || scope !== epoch) throw new DOMException("Stale progress scope", "AbortError"); }; };
  const stop = () => { if (timer !== null) clearTimeout(timer); timer = null; };

  function adopt(next: JobView) {
    if (next.jobId !== job.jobId) return;
    job = next; deps.onJob(next); render(); loadSharing(); drive();
  }
  /** What should happen next for the job as it is now. */
  function drive() {
    stop();
    if (!live()) return;
    if (job.state === "awaiting_upload") {
      if (!uploading && !uploadError && startedFor !== job.jobId && missingFiles(job, deps.picked).length === 0) void upload();
      return;
    }
    if (bindingPending(job)) { if (!binding && !bindError) void bindAgents(); return; }
    if (!isTerminal(job)) {
      const check = guarded();
      timer = setTimeout(() => { void poll(check); }, deps.pollMs);
    }
  }
  async function poll(check: () => void) {
    try {
      const raw = await ctx.request(path(job)); check();
      const next = parseJob(raw);
      if (next) adopt(next); else drive();
    } catch { try { check(); } catch { return; } drive(); }
  }

  async function upload() {
    if (uploading || !live()) return;
    uploading = true; uploadError = ""; startedFor = job.jobId; render();
    const check = guarded();
    try {
      await uploadJobFiles({ request: (p, o) => ctx.request(p, o), check, job, picked: deps.picked, onProgress: (done, total) => { uploaded = done; uploadTotal = total; render(); } });
      const next = parseJob(await ctx.request(path(job, "/start"), { method: "POST" })); check();
      uploading = false;
      if (next) adopt(next); else render();
    } catch (error) {
      try { check(); } catch { uploading = false; return; }
      uploading = false;
      uploadError = describeError(error).message;
      // Re-read so "continue" resumes from what the server actually has.
      try { const fresh = parseJob(await ctx.request(path(job))); check(); if (fresh) { job = fresh; deps.onJob(fresh); } } catch { /* keep the last view */ }
      render();
    }
  }

  async function agentNames(): Promise<void> {
    if (names.size > 0) return;
    try { for (const a of parseAgents(await ctx.request("/agents"))) names.set(a.agentId, a.displayName); } catch { /* ids are shown instead */ }
  }
  const nameOf = (id: string) => names.get(id) ?? id;

  /** Same rules as the expert flow's bindAgent: fresh read, keep existing refs, 16 cap, revision conflict re-read. */
  async function bindOne(agentId: string, kbRef: string, check: () => void): Promise<string | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let fresh: Agent | undefined;
      try { fresh = parseAgents(await ctx.request("/agents")).find(a => a.agentId === agentId); } catch (error) { check(); return describeError(error).message; }
      check();
      if (!fresh || fresh.kind !== "local") return "Agent 已不存在或不是本地 Agent";
      names.set(agentId, fresh.displayName);
      if (!fresh.knowloomKbs.includes(kbRef)) {
        if (fresh.knowloomKbs.length >= 16) return "已达到 16 个知识库上限";
        try { await ctx.request("/agents/" + encodeURIComponent(agentId), { method: "PATCH", body: { expectedRevision: fresh.revision, knowloomKbs: [...fresh.knowloomKbs, kbRef] } }); check(); }
        catch (error) {
          check();
          if (errorStatusOf(error) === 409 && attempt < 2) continue;
          return describeError(error).message;
        }
      }
      return null;
    }
    return "Agent 刚被修改，请稍后重试";
  }
  async function bindAgents() {
    if (binding || !live() || job.kbRef === null) return;
    binding = true; bindError = ""; render();
    const check = guarded(), kbRef = job.kbRef, failures: string[] = [];
    try {
      for (const agentId of unboundAgents(job)) {
        const problem = await bindOne(agentId, kbRef, check);
        if (problem !== null) { failures.push(nameOf(agentId) + "：" + problem); continue; }
        const next = parseJob(await ctx.request(path(job, "/bindings"), { method: "POST", body: { agentId } })); check();
        if (next) { job = next; deps.onJob(next); render(); }
      }
    } catch { try { check(); } catch { binding = false; return; } failures.push("关联未确认，请重试"); }
    binding = false; bindError = failures.join("；"); render();
    if (!bindError) drive();
  }

  async function cancel() {
    if (working || !live()) return;
    let yes = "keep";
    try { yes = await ctx.dialogs.ask("取消创建", "确定取消「" + job.name + "」？已上传的内容会被丢弃。", [["keep", "继续创建"], ["cancel", "取消创建"]] as const, "keep"); } catch { /* treated as keep */ }
    if (yes !== "cancel" || !live()) return;
    await act("/cancel");
  }
  async function deleteFailedKb() {
    if (working || !live() || job.kbId === null || !job.createdKb) return;
    const kbId = job.kbId;
    let yes = "cancel";
    try { yes = await ctx.dialogs.ask("删除失败的知识库", "确定删除「" + job.name + "」？这会清理已创建的知识库和暂存文件。", [["cancel", "取消"], ["yes", "确认删除"]] as const, "cancel"); } catch { /* cancel */ }
    if (yes !== "yes" || !live() || working) return;
    job = { ...job, discardRequested: true };
    working = true; uploadError = ""; stop(); render();
    const check = guarded();
    try {
      const discarded = parseJob(await ctx.request(JOBS + "/" + encodeURIComponent(job.jobId) + "/discard", { method: "POST", body: {} })); check();
      if (discarded) job = discarded;
      const impact = (await ctx.request("/knowledge/manage/kbs/" + encodeURIComponent(kbId) + "/deletion-impact")) as { token?: unknown } | null; check();
      if (typeof impact?.token !== "string" || !impact.token) throw new Error("deletion_impact_invalid");
      await ctx.request("/knowledge/manage/kbs/" + encodeURIComponent(kbId) + "?impact=" + encodeURIComponent(impact.token), { method: "DELETE", body: { command_id: commandId() } }); check();
      working = false;
      deps.close();
    } catch (error) {
      try { check(); } catch { working = false; return; }
      working = false; uploadError = "删除失败：" + describeError(error).message; render();
    }
  }
  async function retryUploadFile(relPath: string) {
    if (working || !live() || job.kbId === null) return;
    const pick = [...deps.picked.values()].find(p => p.relPath === relPath);
    if (!pick) { uploadError = "浏览器内存中已找不到「" + relPath + "」，请通过「追加文档」重新选择该文件上传。"; render(); return; }
    working = true; uploadError = ""; stop(); render();
    const check = guarded();
    try {
      const next = parseJob(await ctx.request(JOBS, {
        method: "POST",
        body: { name: job.name, targetKbId: job.kbId, source: { kind: "upload", files: [{ relPath: pick.relPath, size: pick.size }] } },
      })); check();
      working = false;
      if (next) { shown = 0; adopt(next); } else render();
    } catch (error) {
      try { check(); } catch { working = false; return; }
      working = false; uploadError = "重试失败：" + describeError(error).message; render();
    }
  }
  async function act(tail: "/cancel" | "/retry") {
    working = true; uploadError = ""; bindError = ""; stop(); render();
    const check = guarded();
    try { const next = parseJob(await ctx.request(path(job, tail), { method: "POST" })); check(); working = false; if (next) { if (tail === "/retry") shown = Math.min(shown, next.percent); adopt(next); } else render(); }
    catch (error) {
      try { check(); } catch { working = false; return; }
      working = false; uploadError = describeError(error).message; render(); drive();
    }
  }

  // --- rendering -------------------------------------------------------------------------------------------------
  function percentNow(): number {
    let value = job.state === "awaiting_upload" ? (uploadTotal > 0 ? Math.floor(30 * uploaded / uploadTotal) : 0) : displayPercent(job);
    if (job.state === "succeeded" || job.state === "failed" || job.state === "cancelled") shown = value; // terminal views are exact
    else { value = Math.max(shown, value); shown = value; }
    return value;
  }
  function phaseRows(): HTMLElement[] {
    const rows: HTMLElement[] = [];
    const add = (state: Phase["state"], label: string, count: string) => {
      const row = el("li", "vk-phase"); row.dataset.state = state;
      row.append(el("span", "vk-phase-mark", MARK[state]), el("span", "vk-phase-label", label), el("span", "vk-phase-count muted", count)); rows.push(row);
    };
    if (job.state === "awaiting_upload") {
      const total = uploadTotal || (job.files ?? []).reduce((s, f) => s + f.size, 0), done = uploading || uploaded ? uploaded : (job.files ?? []).reduce((s, f) => s + f.received, 0);
      add(uploading ? "active" : "pending", "上传文件", formatBytes(done) + " / " + formatBytes(total));
    }
    for (const phase of job.phases) {
      if (phase.state === "skipped") continue;
      if (job.state === "awaiting_upload" && phase.key === "upload") continue;
      const extra = phase.skipped ? "跳过 " + phase.skipped + " 项" : "";
      add(phase.state, phaseName(phase.key, phase.label), [formatCount(phase), extra].filter(Boolean).join(" · "));
    }
    if (job.agentIds.length > 0) {
      const done = job.boundAgentIds.length, all = unboundAgents(job).length === 0;
      add(all && job.state === "succeeded" ? "done" : binding || bindingPending(job) ? "active" : "pending", "关联 Agent", done + "/" + job.agentIds.length + " 个");
    }
    return rows;
  }
  /** Succeeded and failed both report what did not land: a failed job without its skip list hides its own cause. */
  function report(): HTMLElement | null {
    const rep = job.report, failed = job.state === "failed";
    if (rep === null || (!failed && job.state !== "succeeded")) return null;
    const skipped = [...rep.omitted, ...rep.skipped];
    const succeeded = rep.includedFiles ?? [];
    const box = el("section", failed ? "vk-report vk-report-failed" : "vk-report");
    box.append(el("p", "vk-report-line", failed ? "未收录 " + skipped.length + " 项" : "已收录 " + rep.included + " 篇，未收录 " + skipped.length + " 项"));
    const denied = skipped.filter(row => row.reason === "no_permission").length;
    if (denied > 0) box.append(note(denied + " 项因无权限被跳过：请在钉钉里把文档（或所在空间）授权给当前登录账号后重试。"));
    if (skipped.length > 0 || succeeded.length > 0) {
      const details = el("details", "vk-report-list");
      if (failed || skipped.length > 0) details.setAttribute("open", ""); // show per-file outcomes without a second click
      details.append(el("summary", "", failed ? "查看逐文件结果与原因" : "查看逐文件结果（成功 " + rep.included + " / 未收录 " + skipped.length + "）"));
      const list = el("ul");
      for (const row of skipped) {
        const li = el("li", "");
        li.append(el("span", "", "失败 · " + row.path + (row.reason ? " · " + reasonText(row.reason) : "")));
        if (job.state === "succeeded" && job.kbId !== null && job.sourceKind === "upload" && [...deps.picked.values()].some(p => p.relPath === row.path)) {
          li.append(" ", button("单独重试", () => { void retryUploadFile(row.path); }, "button small"));
        }
        list.append(li);
      }
      for (const path of succeeded) list.append(el("li", "muted", "成功 · " + path));
      details.append(list); box.append(details);
    }
    return box;
  }
  function render() {
    if (disposed) return;
    const { body, footer } = deps;
    body.replaceChildren(); footer.replaceChildren();
    const percent = percentNow(), failed = job.state === "failed";
    const head = el("div", "vk-progress-head"); head.append(el("strong", "", job.name), el("span", "vk-progress-pct", percent + "%"));
    const bar = el("div", "vk-bar" + (failed ? " vk-bar-failed" : "")); bar.setAttribute("role", "progressbar"); bar.setAttribute("aria-label", "创建进度");
    bar.setAttribute("aria-valuemin", "0"); bar.setAttribute("aria-valuemax", "100"); bar.setAttribute("aria-valuenow", String(percent));
    const fill = el("div", "vk-bar-fill"); fill.style.width = percent + "%"; bar.append(fill);
    const list = el("ol", "vk-phases"); list.append(...phaseRows());
    body.append(head, bar, list);
    if (job.kbId !== null) {
      const sharing = el("section", "vk-progress-sharing");
      sharing.append(offers.render(job.kbId));
      body.append(sharing);
    }
    if (failed && job.error) {
      const line = el("p", "vk-fail", "创建失败：" + (phaseOfError(job.error.phase) ? phaseOfError(job.error.phase) + "阶段，" : "") + errorText(job.error.code)); line.setAttribute("role", "alert"); body.append(line);
    }
    if (job.stalled && !isTerminal(job)) body.append(note("KnowLoom 暂无响应，仍在等待。"));
    if (job.state === "cancelled") body.append(note("任务已取消。"));
    if (job.state === "awaiting_upload") renderUploadState(body);
    const summary = report(); if (summary) body.append(summary);
    if (bindError) { const line = el("p", "vk-fail", "关联 Agent 未完成：" + bindError); line.setAttribute("role", "alert"); body.append(line); }
    if (job.state === "succeeded" && job.agentIds.length > 0 && unboundAgents(job).length === 0) {
      void agentNames().then(() => { if (!disposed && job.state === "succeeded") paintBound(); });
      const done = el("p", "vk-bound", "已关联到 " + job.boundAgentIds.map(nameOf).join("、")); done.dataset.part = "bound"; body.append(done);
    }
    if (uploadError && job.state !== "awaiting_upload") body.append(el("p", "vk-fail", uploadError));
    if (!isTerminal(job) && job.state !== "awaiting_upload") body.append(note("可以关闭此窗口，任务在后台继续。"));
    if (bindingPending(job)) body.append(note("正在把知识库关联到所选 Agent；请先不要关闭页面。"));
    // footer
    if (failed || job.state === "cancelled") {
      footer.append(button("关闭", deps.close));
      if (job.kbId !== null && job.createdKb) {
        const delBtn = button("删除失败的知识库", () => { void deleteFailedKb(); }, "button danger");
        delBtn.disabled = working;
        footer.append(delBtn);
      }
      if (failed && !job.discardRequested) footer.append(button("重试", () => { void act("/retry"); }, "button primary"));
    }
    else if (job.state === "succeeded") {
      if (bindError) footer.append(button("重试关联", () => { bindError = ""; void bindAgents(); }));
      const first = job.boundAgentIds[0];
      if (first && unboundAgents(job).length === 0) footer.append(button("去对话试问", () => { deps.close(); ctx.navigate(sessionsForAgentHash(first)); }));
      footer.append(button("完成", deps.close, "button primary"));
    } else {
      const resuming = job.state === "awaiting_upload" && !uploading && missingFiles(job, deps.picked).length > 0; // renderUploadState owns those buttons
      if (!resuming) { const stopBtn = button("取消", () => { void cancel(); }, "button danger"); stopBtn.disabled = working || binding; footer.append(stopBtn); }
      if (!uploading && !working) footer.append(button("关闭", deps.close, resuming ? "button" : "button primary"));
    }
    if (uploadError && job.state === "awaiting_upload" && missingFiles(job, deps.picked).length === 0) footer.append(button("继续上传", () => { uploadError = ""; startedFor = ""; void upload(); }, "button primary"));
  }
  function paintBound() {
    const node = deps.body.querySelector("[data-part=bound]"); if (node) node.textContent = "已关联到 " + job.boundAgentIds.map(nameOf).join("、");
  }
  /** awaiting_upload without (all) File objects: the page was reloaded, so ask for the same files again. */
  function renderUploadState(body: HTMLElement) {
    const missing = missingFiles(job, deps.picked);
    if (uploading) { body.append(note("正在上传，请保持此页面打开。")); return; }
    if (uploadError) { const line = el("p", "vk-fail", "上传中断：" + uploadError); line.setAttribute("role", "alert"); body.append(line); }
    if (missing.length === 0) return;
    const box = el("section", "vk-resume");
    box.append(el("p", "vk-fail", "上传未完成"), note("文件只保存在浏览器内存里。请重新选择同样的文件（按路径和大小匹配），将从已上传的位置继续。"));
    const pickFiles = el("input"); pickFiles.type = "file"; pickFiles.id = "kb-resume-files"; pickFiles.multiple = true; pickFiles.hidden = true;
    const pickFolder = el("input"); pickFolder.type = "file"; pickFolder.id = "kb-resume-folder"; pickFolder.hidden = true; pickFolder.setAttribute("webkitdirectory", "");
    const onPick = (control: HTMLInputElement) => () => {
      const list = (control as unknown as { files?: ArrayLike<File & { webkitRelativePath?: string }> }).files;
      for (let i = 0; i < (list?.length ?? 0); i++) {
        const file = list![i]!, rel = serverPath(file.webkitRelativePath || file.name);
        deps.picked.set(pickedKey(rel, file.size), { relPath: rel, size: file.size, file });
      }
      const still = missingFiles(job, deps.picked);
      if (still.length === 0) { uploadError = ""; render(); drive(); }
      else { uploadError = "还缺少 " + still.length + " 个文件：" + still.slice(0, 3).join("、") + (still.length > 3 ? " 等" : ""); render(); }
    };
    pickFiles.addEventListener("change", onPick(pickFiles)); pickFolder.addEventListener("change", onPick(pickFolder));
    box.append(pickFiles, pickFolder, el("p", "muted", "还需要 " + missing.length + " 个文件"));
    deps.footer.append(button("重新选择文件继续", () => pickFiles.click(), "button primary"), button("选择文件夹", () => pickFolder.click()), button("取消", () => { void cancel(); }, "button danger"));
    body.append(box);
  }

  render(); loadSharing(); drive();
  return {
    isBusy: () => uploading || binding || working || offers.isBusy(),
    update: adopt,
    dispose() { disposed = true; epoch++; stop(); offers.dispose(); },
  };
}
