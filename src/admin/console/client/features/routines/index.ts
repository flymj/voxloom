import { button, check, el, field, icon, input, note, select, status, tableScroll } from "../../ui/dom.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { announcementDetails, time } from "../announcements/view.ts";
import { safeDiagnostic } from "../../core/redact.ts";
import { announcementStatus, type Announcement } from "../announcements/model.ts";
import { draftOf, routinePayload, routineStatus, sameSchedule, type Draft, type JobSummary, type Preview, type Routine, type Schedule, type Target } from "./model.ts";

export function createRoutinesPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"); node.dataset.design = "v2";
  const header = el("header", "page-head"), message = status(), list = el("section", "panel"), listBar = el("div", "toolbar"), listBody = el("div"), editor = el("section", "panel"), history = el("section", "panel"), result = el("section", "panel"), delivery = el("section", "panel");
  editor.hidden = history.hidden = result.hidden = delivery.hidden = true;
  let disposed = false, epoch = 0, targetEpoch = 0, previewEpoch = 0, historyEpoch = 0, resultEpoch = 0, deliveryEpoch = 0;
  let busy = false, targetsLoading = false, targetsLoaded = false, previewLoading = false, conflict = false, requirePreview = false;
  let listLoaded = false;
  let showDeleted = false, filter = "", items: Routine[] = [], agents: Array<{ agentId: string; displayName: string; enabled: boolean; kind: string; capabilityPacks: string[] }> = [];
  let original: Routine | null = null, latest: Routine | null = null, draft: Draft | null = null, baseline = "", targets: Target[] = [], preview: Preview | null = null, previewFingerprint = "";
  let jobs: JobSummary[] = [], offset = 0, jobsLoading = false, jobsLoaded = false;
  let syncForm: () => void = () => {};
  let pendingDialog: HTMLDialogElement | null = null, expiredCreationPreview = false, creationReviewed = false;
  // Refreshing a list or reopening a form is not acceptance of this object's outcome.
  const pendingAcceptance = new Map<string, { previewExpired: boolean; uncertain: boolean }>();
  function holdConflict(id: string, error: unknown) {
    const failure = error as { status?: number; code?: string } | null;
    const pending = { previewExpired: failure?.code === "preview_expired", uncertain: failure?.status !== 409 };
    pendingAcceptance.set(id, pending); conflict = true; requirePreview = pending.previewExpired; preview = null; latest = null;
  }
  function ask<T extends string>(title: string, description: string, choices: ReadonlyArray<readonly [T, string]>, fallback: T): Promise<T> {
    guard(); const promise = ctx.dialogs.ask(title, description, choices, fallback);
    const owned = Array.from(document.querySelectorAll("dialog")).at(-1) ?? null; pendingDialog = owned;
    return promise.finally(() => { if (pendingDialog === owned) pendingDialog = null; });
  }
  function current() { try { ctx.guard(); return !disposed && ctx.isCurrent(); } catch { return false; } }
  function guard(e = epoch) { ctx.guard(); if (disposed || !ctx.isCurrent() || e !== epoch) throw new DOMException("Stale page", "AbortError"); }
  function dirty() { return draft !== null && JSON.stringify(draft) !== baseline; }
  function clearControls() { for (const item of editor.querySelectorAll("input,textarea")) { (item as HTMLInputElement).value = ""; (item as HTMLInputElement).checked = false; } }
  function reset() { clearControls(); original = latest = null; draft = null; baseline = ""; targets = []; targetsLoaded = targetsLoading = previewLoading = conflict = requirePreview = expiredCreationPreview = creationReviewed = false; preview = null; previewFingerprint = ""; ++targetEpoch; ++previewEpoch; ++historyEpoch; ++resultEpoch; ++deliveryEpoch; jobs = []; offset = 0; jobsLoading = jobsLoaded = false; history.replaceChildren(); result.replaceChildren(); delivery.replaceChildren(); editor.hidden = history.hidden = result.hidden = delivery.hidden = true; syncForm = () => {}; }
  function action(label: string, fn: () => void | Promise<unknown>, disabled = false, className = "button") { const control = button(label, () => { if (current() && !busy && control.isConnected && !control.disabled) void fn(); }, className); control.disabled = busy || disabled; return control; }
  function showError(error: unknown) { if (current()) message.textContent = error instanceof Error ? safeDiagnostic(error.message) : "读取或操作失败，请重新核对；不会自动重试。"; }
  const search = input("routine-filter", "", "search");
  search.setAttribute("aria-label", "筛选任务");
  search.addEventListener("input", () => { if (!current() || busy || !search.isConnected) return; filter = search.value; renderList(); });
  const searchLabel = el("label", "search"); searchLabel.setAttribute("for", "routine-filter"); searchLabel.append(icon("search"), search); listBar.append(searchLabel);
  list.append(listBar, listBody);
  function renderList() {
    if (search.value !== filter) search.value = filter;
    search.disabled = busy; listBody.replaceChildren();
    const visible = items.filter(item => (showDeleted || item.status !== "deleted") && (!filter || `${item.displayName} ${item.agentId} ${item.scheduleLabel}`.toLowerCase().includes(filter.toLowerCase())));
    if (listLoaded) {
      const summary = el("div", "summary-line");
      const tally = (label: string, count: number) => { const entry = el("span"); entry.append(el("strong", "", String(count)), label); return entry; };
      summary.append(tally("启用", items.filter(item => item.status === "active").length), tally("已暂停", items.filter(item => item.status === "paused").length), tally("已结束", items.filter(item => item.status === "finished").length));
      const removed = items.filter(item => item.status === "deleted").length; if (removed) summary.append(tally("已删除", removed));
      listBody.append(summary);
    }
    if (visible.length) {
      const table = el("table", "agents-table routine-table"), head = el("tr"), thead = el("thead"), tbody = el("tbody");
      for (const title of ["计划", "Agent", "状态", "时间计划", "下次执行", "结果目标"]) head.append(el("th", "", title)); thead.append(head); table.append(thead, tbody);
      for (const item of visible) {
        const row = el("tr"), name = el("td"); name.append(action(item.displayName, () => open(item.routineId), false, "name-button")); row.append(name);
        const destination = item.delivery.kind === "none" ? "不投递（旧任务）" : item.delivery.kind === "robot" ? "robot:" + item.delivery.robotId : "installation:" + item.delivery.installationId;
        for (const value of [agents.find(a => a.agentId === item.agentId)?.displayName || item.agentId, routineStatus(item.status), `${item.scheduleLabel} · ${item.schedule.timezone}`, time(item.nextRunAt), destination]) row.append(el("td", "", value)); tbody.append(row);
      }
      listBody.append(tableScroll(table));
    } else listBody.append(el("div", "empty", listLoaded ? "暂无符合条件的定时任务。" : "尚未读取定时任务，请点击刷新重试。"));
    const foot = el("div", "table-foot");
    foot.append(el("span", "", `${visible.length} 个计划`));
    const deletedLabel = el("label"), deletedBox = input("routine-deleted", "", "checkbox");
    deletedBox.checked = showDeleted; deletedBox.disabled = busy;
    deletedBox.addEventListener("change", () => { if (!current() || busy || !deletedBox.isConnected) return; showDeleted = deletedBox.checked; renderList(); });
    deletedLabel.append(deletedBox, "显示已删除 / 历史"); foot.append(deletedLabel); listBody.append(foot);
  }
  function previewValid() { return !!preview && Number.isSafeInteger(preview.nextRunAt) && preview.nextRunAt !== null && previewFingerprint === JSON.stringify(draft?.schedule); }
  function canSave() {
    if (!draft || busy || conflict || !targetsLoaded || targetsLoading || (original && !["active", "paused", "finished"].includes(original.status))) return false;
    if (!agents.some(a => a.agentId === draft!.agentId && a.enabled && a.kind === "local" && a.capabilityPacks.includes("assistant"))) return false;
    if ((!original || !sameSchedule(draft.schedule, original.schedule) || requirePreview) && !previewValid()) return false;
    try { routinePayload(draft, original, targets, previewValid() ? preview : null); return dirty() || requirePreview; } catch { return false; }
  }
  function renderEditor() {
    clearControls(); editor.replaceChildren(); syncForm = () => {};
    editor.hidden = !draft; if (!draft) return;
    const head = el("div", "edit-head");
    head.append(el("h2", "", original ? "编辑定时任务 · " + routineStatus(original.status) : "创建定时任务"));
    if (original) head.append(el("p", "", `修订 ${original.revision} · 创建者 ${original.owner?.senderDisplayName || original.owner?.senderId || "本租户控制台"} · ${original.owner?.installationId || ""}`));
    editor.append(head);
    if (original?.status === "deleted") { const body = el("div", "form-body"); body.append(note("计划已删除，不能编辑；历史保留。")); editor.append(body); return; }
    const form = el("div", "form-body"), schedule = draft.schedule;
    let updateActions = () => {};
    const wire = <T extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(control: T, update: () => void, scheduleChange = false, rerender = false): T => {
      control.disabled = busy;
      control.addEventListener(control.tagName === "SELECT" ? "change" : "input", () => {
        if (!current() || busy || !draft || !control.isConnected) return; update();
        if (scheduleChange) { preview = null; previewFingerprint = ""; ++previewEpoch; previewLoading = false; }
        if (rerender) renderEditor(); else syncForm();
      }); return control;
    };
    const name = wire(input("routine-name", draft.displayName), () => { draft!.displayName = name.value; }); name.maxLength = 120;
    const agent = select("routine-agent", [["", "请选择本地问答 Agent"], ...agents.filter(a => a.enabled && a.kind === "local" && a.capabilityPacks.includes("assistant")).map(a => [a.agentId, a.displayName] as const)], draft.agentId); agent.disabled = busy;
    agent.addEventListener("change", () => { if (!current() || busy || !draft || !agent.isConnected) return; draft.agentId = agent.value; draft.targetId = ""; targets = []; targetsLoaded = false; void loadTargets(false); });
    const prompt = el("textarea"); prompt.id = "routine-message"; prompt.value = draft.message; prompt.maxLength = 4000; wire(prompt, () => { draft!.message = prompt.value; });
    const kind = select("routine-kind", [["once", "仅一次"], ["interval", "固定间隔"], ["daily", "每天"], ["weekly", "每周"]], schedule.kind);
    wire(kind, () => { const timezone = draft!.schedule.timezone; draft!.schedule = kind.value === "once" ? { kind: "once", timezone, at: "" } : kind.value === "interval" ? { kind: "interval", timezone, everySeconds: 3600 } : kind.value === "weekly" ? { kind: "weekly", timezone, time: "09:30", daysOfWeek: [] } : { kind: "daily", timezone, time: "09:30" }; }, true, true);
    const timezone = wire(input("routine-timezone", schedule.timezone), () => { draft!.schedule.timezone = timezone.value; }, true);
    const headRow = el("div", "form-two"); headRow.append(field("任务名称", name), field("执行 Agent", agent));
    const kindRow = el("div", "form-two"); kindRow.append(field("计划类型", kind), field("IANA 时区", timezone, "例如 Asia/Shanghai。时间以服务端校验为准，修改后须重新预览。"));
    form.append(headRow, field("只读执行要求", prompt), kindRow);
    if (schedule.kind === "once") {
      const at = wire(input("routine-at", schedule.at), () => { if (draft!.schedule.kind === "once") draft!.schedule.at = at.value; }, true); form.append(field("执行日期和时间", at, "输入 ISO 时间或 YYYY-MM-DDTHH:mm:ss；保留秒和毫秒。"));
    } else if (schedule.kind === "interval") {
      const seconds = wire(input("routine-seconds", String(schedule.everySeconds), "number"), () => { if (draft!.schedule.kind === "interval") draft!.schedule.everySeconds = Number(seconds.value); }, true); seconds.min = String(Math.min(60, original?.schedule.kind === "interval" ? original.schedule.everySeconds : 60)); seconds.max = "31536000"; seconds.step = "1";
      const start = wire(input("routine-start", schedule.startAt || ""), () => { if (draft!.schedule.kind === "interval") { if (start.value) draft!.schedule.startAt = start.value; else delete draft!.schedule.startAt; } }, true);
      const intervalRow = el("div", "form-two"); intervalRow.append(field("固定间隔（秒）", seconds), field("首次执行时间（可选）", start, "ISO / 本地日期时间。留空使用服务端预览的起点；未修改时间时保存不重置 anchor。")); form.append(intervalRow);
    } else {
      const at = wire(input("routine-time", schedule.time, "time"), () => { if (draft!.schedule.kind === "daily" || draft!.schedule.kind === "weekly") draft!.schedule.time = at.value; }, true); form.append(field("执行时间", at));
      if (schedule.kind === "weekly") {
        const daysRow = el("div", "days");
        for (const [day, label] of ["周日", "周一", "周二", "周三", "周四", "周五", "周六"].entries()) {
          const choice = check("routine-day-" + day, label, schedule.daysOfWeek.includes(day), value => { if (!current() || busy || !choice.isConnected || draft?.schedule.kind !== "weekly") return; draft.schedule.daysOfWeek = value ? [...new Set([...draft.schedule.daysOfWeek, day])].sort() : draft.schedule.daysOfWeek.filter(d => d !== day); preview = null; ++previewEpoch; previewLoading = false; syncForm(); }); choice.querySelector("input")!.disabled = busy; daysRow.append(choice);
        }
        form.append(daysRow);
      }
    }
    const target = select("routine-target", [["", original?.delivery.kind === "none" && original.agentId === draft.agentId ? "保留旧任务不投递" : "请选择结果目标（不默认选择）"], ...targets.map(t => [t.targetId, `${t.kind === "robot" ? "群机器人" : "会话"} · ${t.displayName} · ${t.targetId}`] as const)], draft.targetId);
    wire(target, () => { draft!.targetId = target.value; }); target.disabled = busy || targetsLoading;
    form.append(field("结果投递目标", target, targetsLoading ? "正在读取目标…" : targetsLoaded ? "仅列出当前 Agent 可用的会话和机器人；切换 Agent 会清空选择。" : "请先选择 Agent 并读取目标。"));
    const writeRow = check("routine-workspace-write", "允许写入 Agent 工作目录", draft.workspaceWrite, value => {
      if (!current() || busy || !draft || !writeRow.isConnected) return;
      const box = writeRow.querySelector("input")!;
      if (!value) { draft.workspaceWrite = false; syncForm(); return; }
      box.checked = false;
      void ask("允许写入 Agent 工作目录", "定时任务将获得该 Agent 工作目录的写权限。确认？", [["no", "取消"], ["yes", "确认启用"]], "no").then(answer => {
        if (answer !== "yes" || !current() || busy || !draft || !box.isConnected) return;
        draft.workspaceWrite = true; box.checked = true; syncForm();
      }, () => {});
    });
    writeRow.querySelector("input")!.disabled = busy;
    form.append(writeRow, note("默认关闭：定时任务只读运行。开启后可修改该 Agent 的读写工作目录（沙箱未启用时还需在设置中确认无沙箱写入）。"));
    const previewText = status(); previewText.id = "routine-preview-result";
    const previewButton = action("预览下次执行", previewTime, previewLoading), save = action("保存计划", saveDraft), buttons = el("div", "buttons"); buttons.append(action("重新读取目标", () => loadTargets(true), targetsLoading), previewButton, save); form.append(buttons, previewText);
    syncForm = () => {
      save.disabled = !canSave(); previewButton.disabled = busy || previewLoading; updateActions();
      previewText.textContent = previewLoading ? "正在向服务端校验时间…" : previewValid() ? `${preview!.description} · 下次 ${time(preview!.nextRunAt)} · ${preview!.schedule.timezone}` : original && sameSchedule(draft!.schedule, original.schedule) && !requirePreview ? `时间未修改，保留原间隔、秒/毫秒和执行起点。下次：${time(original.nextRunAt)}` : "请先预览时间；只有服务端确认的下次执行时间可保存。";
    }; syncForm();
    editor.append(form, el("div", "form-foot", "只读运行真实 Agent 后投递结果。同一计划不重叠执行，错过的时段不集中补跑。保存即批准未来运行；预览不执行任务。"));
    const tail = el("div", "form-body"); let tailed = false;
    if (conflict) {
      tail.append(note("计划或执行状态已变化，草稿已保留。读取并明确接受最新修订后再操作；只有时间变更或预览过期才需重新预览。没有自动重试。", "message"));
      if (original && pendingAcceptance.get(original.routineId)?.uncertain) tail.append(note("上次操作结果未知，可能已经执行或投递；再次操作可能重复外发。请核对计划、执行历史和投递回执。", "message"));
      if (original) tail.append(action("读取最新修订", readLatest));
      else if (expiredCreationPreview) tail.append(note("预览已过期。请点击预览下次执行，再明确确认保存。"));
      else {
        tail.append(action("核对创建结果", reviewCreation));
        if (creationReviewed) tail.append(note("已重新读取上方计划列表，请核对是否已创建。"), action("仍要创建新计划", acceptCreation));
      }
      if (latest) {
        tail.append(el("h3", "", "最新计划（待接受）"), note(`${latest.displayName} · r${latest.revision} · ${routineStatus(latest.status)} · ${latest.scheduleLabel}`), el("pre", "mono", latest.message));
        tail.append(action("接受最新修订并保留草稿", acceptLatest));
      }
      tailed = true;
    }
    if (original) {
      const actions = el("div", "buttons");
      const toggle = action(original.enabled ? "暂停计划" : "恢复计划", () => mutate(original!.enabled ? "disable" : "enable")), run = action("立即执行", () => mutate("run-now")), remove = action("删除计划", () => mutate("remove"));
      updateActions = () => { const blocked = busy || dirty() || conflict || !original || !["active", "paused", "finished"].includes(original.status); toggle.disabled = blocked; run.disabled = blocked || !original?.enabled || !["active", "finished"].includes(original?.status || ""); remove.disabled = blocked; };
      updateActions(); actions.append(toggle, run, remove); tail.append(actions); tailed = true;
    }
    if (tailed) editor.append(tail);
  }
  function render() { if (!current()) return; newButton.disabled = refreshButton.disabled = busy; renderList(); renderEditor(); renderHistory(); }
  async function beforeLeave(): Promise<boolean> {
    if (!current()) return true; if (busy) return false; if (!dirty()) return true;
    const e = epoch; busy = true; render();
    try { guard(e); const decision = await ask("未保存的计划", "留在此页、放弃修改，或保存计划后离开。保存计划将批准未来执行和投递。", [["stay", "留在此页"], ["discard", "放弃修改"], ["save", "保存后离开"]], "stay"); guard(e); busy = false;
      if (decision === "discard") { reset(); render(); return true; } if (decision === "save") return await saveDraft(); return false;
    } catch { return false; } finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  async function startNew() { if (!await beforeLeave() || !current()) return; ++epoch; reset(); draft = draftOf(null); baseline = JSON.stringify(draft); render(); }
  async function open(id: string) {
    if (!current() || busy) return;
    if (original?.routineId === id && pendingAcceptance.has(id)) { await readLatest(); return; }
    if (!await beforeLeave() || !current()) return; const e = ++epoch; reset(); render(); message.textContent = "正在读取计划…";
    try { guard(e); const value = await ctx.request("/routines/" + encodeURIComponent(id)) as Routine; guard(e); if (value.routineId !== id) throw new Error("计划响应不匹配。"); original = value; draft = draftOf(value); baseline = JSON.stringify(draft); const pending = pendingAcceptance.get(id); conflict = Boolean(pending); requirePreview = pending?.previewExpired ?? false; message.textContent = ""; render(); await Promise.all([loadTargets(true), loadHistory(0)]); } catch (error) { if (e === epoch) showError(error); }
  }
  async function loadTargets(retain: boolean) {
    if (!current() || busy || !draft) return; const e = epoch, t = ++targetEpoch, agentId = draft.agentId, desired = retain ? draft.targetId : "";
    draft.targetId = desired; targets = []; targetsLoaded = false; targetsLoading = Boolean(agentId); renderEditor(); if (!agentId) return;
    try { guard(e); const value = await ctx.request("/routines/targets?agentId=" + encodeURIComponent(agentId)); guard(e); if (t !== targetEpoch || draft?.agentId !== agentId) return; targets = value as Target[]; targetsLoaded = true; if (desired && !targets.some(target => target.targetId === desired)) message.textContent = "原目标已不可用，请明确选择其他目标。"; } catch (error) { if (t === targetEpoch && e === epoch) showError(error); } finally { if (current() && t === targetEpoch && e === epoch) { targetsLoading = false; renderEditor(); } }
  }
  async function previewTime() {
    if (!draft || !current() || busy || previewLoading) return; const e = epoch, p = ++previewEpoch, fingerprint = JSON.stringify(draft.schedule), schedule = structuredClone(draft.schedule);
    preview = null; previewFingerprint = ""; previewLoading = true; syncForm();
    try { guard(e); const value = await ctx.request("/routines/preview", { method: "POST", body: { schedule } }) as Preview; guard(e); if (p !== previewEpoch || fingerprint !== JSON.stringify(draft?.schedule)) return; preview = value; previewFingerprint = fingerprint; if (!original && expiredCreationPreview && previewValid()) { conflict = false; expiredCreationPreview = false; renderEditor(); } } catch (error) { if (p === previewEpoch && e === epoch) showError(error); } finally { if (current() && p === previewEpoch && e === epoch) { previewLoading = false; syncForm(); } }
  }
  async function reviewCreation() {
    if (original || !conflict || busy || !current()) return; const e = epoch; busy = true; creationReviewed = false; render();
    try { guard(e); const records = await ctx.request("/routines"); guard(e); items = records as Routine[]; listLoaded = true; filter = ""; showDeleted = true; creationReviewed = true; }
    catch (error) { if (e === epoch) showError(error); }
    finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  async function acceptCreation() {
    if (original || !conflict || !creationReviewed || busy || !current()) return; const e = epoch; busy = true; render();
    try { guard(e); const decision = await ask("核对后重新创建", "上一次请求可能已经创建计划。重复创建会造成重复执行和外发。请核对列表，确认仍需新建另一份计划。", [["no", "返回核对"], ["yes", "已核对，允许重新创建"]], "no"); guard(e); if (decision === "yes") { conflict = false; creationReviewed = false; requirePreview = true; preview = null; } }
    catch { /* A stale account cannot authorize another creation. */ }
    finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  function acceptLatest() {
    if (!current() || busy || !original || !draft || !latest || latest.routineId !== original.routineId) return;
    const scheduleEdited = !sameSchedule(draft.schedule, original.schedule), retainDraft = dirty();
    const pending = pendingAcceptance.get(latest.routineId);
    original = latest; latest = null;
    if (!retainDraft) draft = draftOf(original);
    baseline = JSON.stringify(draftOf(original));
    requirePreview = Boolean(pending?.previewExpired) || scheduleEdited || !sameSchedule(draft.schedule, original.schedule);
    pendingAcceptance.delete(original.routineId); conflict = false; preview = null; previewFingerprint = ""; renderEditor();
  }
  async function readLatest() {
    if (!original || busy || !current()) return; const e = epoch, id = original.routineId; busy = true; latest = null; render();
    try { guard(e); const value = await ctx.request("/routines/" + encodeURIComponent(id)) as Routine; guard(e); if (value.routineId !== id) throw new Error("计划响应不匹配。"); latest = value; } catch (error) { if (e === epoch) showError(error); } finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  function adopt(value: Routine) { if (!value.routineId || !Number.isSafeInteger(value.revision)) throw new Error("保存响应不完整，请读取最新修订核对。"); original = value; draft = draftOf(value); baseline = JSON.stringify(draft); preview = null; requirePreview = conflict = false; latest = null; items = [value, ...items.filter(i => i.routineId !== value.routineId)]; }
  async function saveDraft(): Promise<boolean> {
    if (!canSave() || !draft || !current()) return false;
    const e = epoch, id = original?.routineId, payload = routinePayload(draft, original, targets, previewValid() ? preview : null);
    const description = `${draft.displayName}\n${draft.message}\n目标：${targets.find(t => t.targetId === draft!.targetId)?.displayName || "不投递（旧任务）"}\n${previewValid() ? preview!.description + " · " + time(preview!.nextRunAt) : "保持原执行时间"}\n保存将批准此计划运行并投递。`;
    busy = true; render();
    try { guard(e); const yes = await ask("确认保存计划", description, [["no", "返回核对"], ["yes", "确认保存"]], "no"); guard(e); if (yes !== "yes") return false;
      const value = await ctx.request("/routines" + (id ? "/" + encodeURIComponent(id) : ""), { method: id ? "PATCH" : "POST", body: payload }) as Routine; guard(e); adopt(value); ctx.notify("计划已保存，执行与投递请查看历史。"); return true;
    } catch (error) { if (current() && e === epoch) { if (id) holdConflict(id, error); else { conflict = true; requirePreview = true; preview = null; expiredCreationPreview = (error as { status?: number })?.status === 409; } showError(error); if (!id) message.textContent += " 创建结果未确认，请重新读取列表核对，再决定是否创建；不会自动重试。"; } return false; }
    finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  async function mutate(command: "enable" | "disable" | "remove" | "run-now") {
    if (!current() || busy || conflict || dirty() || !original || original.status === "deleted") return;
    if (command === "run-now" && (!original.enabled || !["active", "finished"].includes(original.status))) return;
    const e = epoch, id = original.routineId, revision = original.revision;
    busy = true; render();
    const label = command === "run-now" ? "确认执行" : command === "remove" ? "确认删除" : "确认更新状态";
    try { guard(e); const who = `${original.displayName}（${id}）`; const answer = await ask("确认计划操作", command === "run-now" ? `${who} 将请求立即执行，可能重新生成并投递结果，造成重复外发。已成功完成的一次性计划会返回已有记录，而非重跑。未知投递必须先核对历史，不能盲目重跑。同一计划不重叠执行。` : command === "remove" ? `删除 ${who} 将停止后续调度，历史保留。` : `仅改变 ${who} 的启用状态。`, [["no", "返回核对"], ["yes", label]], "no"); guard(e); if (answer !== "yes") return;
      const value = await ctx.request("/routines/" + encodeURIComponent(id) + "/" + command, { method: "POST", body: { expectedRevision: revision } }); guard(e);
      if (command === "run-now") {
        const status = (value as { status?: string } | null)?.status;
        if (status !== "completed" && status !== "queued" && status !== "running") holdConflict(id, new Error("Unknown execution outcome"));
        ctx.notify(status === "completed" ? "202 已提交执行请求；服务端返回已有已完成记录，未重新执行。该响应不证明投递成功，请核对历史和回执。" : status === "queued" || status === "running" ? `202 已提交执行请求；当前记录${status === "queued" ? "排队中" : "运行中"}，不代表完成或送达，请查看历史。` : "202 已提交执行请求；返回的执行状态未知，请核对历史，不会自动重试。");
        busy = false; await loadHistory(0);
      }
      else { adopt(value as Routine); ctx.notify(command === "remove" ? "计划已删除，历史保留。" : "计划状态已更新。"); }
    } catch (error) { if (current() && e === epoch) { holdConflict(id, error); showError(error); } }
    finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  function jobState(value: string) { return ({ queued: "排队中", running: "执行中", completed: "执行完成（不代表送达）", failed: "执行失败", cancelled: "已取消" } as Record<string, string>)[value] || "执行状态未知 · " + value; }
  function renderHistory() {
    history.replaceChildren(); history.hidden = !original; if (!original) return;
    const title = el("div", "panel-title"); title.append(el("h2", "", "执行历史 / 完整结果"), el("span", "", `第 ${Math.floor(offset / 25) + 1} 页 · 每页最多 25 条`)); history.append(title);
    if (jobsLoading) history.append(el("div", "subview-note", "正在读取历史…"));
    else if (!jobs.length) history.append(el("div", "empty", jobsLoaded ? "本页暂无执行记录。" : "历史未读取，请重新读取。"));
    if (jobs.length) {
      const rows = el("div", "form-body");
      for (const job of jobs) {
        const row = el("section", "skill-binding"); row.append(el("h3", "", time(job.scheduledFor)), note(jobState(job.status)), note(`开始 ${time(job.startedAt)} · 完成 ${time(job.completedAt)}`), note("投递：" + announcementStatus(job.deliveryStatus)), el("pre", "mono", safeDiagnostic(job.errorText) + (job.errorTextTruncated ? "（摘要已截断，查看完整结果）" : "")), action("完整结果 " + job.jobId, () => readResult(job.jobId)));
        if (job.deliveryAnnouncementId) row.append(action("查看投递 " + job.deliveryAnnouncementId, () => readDelivery(job.deliveryAnnouncementId))); rows.append(row);
      }
      history.append(rows);
    }
    const foot = el("div", "table-foot"), pager = el("div", "buttons");
    foot.append(el("span", "", jobs.length ? `${jobs.length} 条执行记录` : ""));
    pager.append(action("重新读取历史", () => loadHistory(offset), jobsLoading, "button small"), action("较新记录", () => loadHistory(offset - 25), jobsLoading || offset === 0, "button small"), action("较早记录", () => loadHistory(offset + 25), jobsLoading || !jobsLoaded || jobs.length !== 25 || offset >= 1000000, "button small"));
    foot.append(pager); history.append(foot);
  }
  async function loadHistory(next: number) {
    if (!current() || !original || next < 0 || next > 1000000) return; const e = epoch, h = ++historyEpoch, id = original.routineId;
    ++resultEpoch; ++deliveryEpoch; result.replaceChildren(); delivery.replaceChildren(); result.hidden = delivery.hidden = true;
    offset = next; jobs = []; jobsLoading = true; jobsLoaded = false; renderHistory();
    try { guard(e); const value = await ctx.request("/routines/" + encodeURIComponent(id) + "/jobs?limit=25&offset=" + next); guard(e); if (h !== historyEpoch) return; jobs = value as JobSummary[]; jobsLoaded = true; } catch (error) { if (h === historyEpoch && e === epoch) showError(error); } finally { if (current() && e === epoch && h === historyEpoch) { jobsLoading = false; renderHistory(); } }
  }
  async function readResult(id: string) {
    const e = epoch, r = ++resultEpoch; ++deliveryEpoch; delivery.replaceChildren(); delivery.hidden = true;
    result.hidden = false; result.replaceChildren(el("div", "empty", "正在读取完整结果…"));
    try { guard(e); const value = await ctx.request("/routine-jobs/" + encodeURIComponent(id)) as { job: JobSummary & { resultText: string; deliveryError?: string; message?: string; attemptCount?: number }; delivery: { status: string; announcementId: string; error: string } | null }; guard(e); if (r !== resultEpoch) return;
      const head = el("div", "edit-head"); head.append(el("h2", "", "完整执行结果 · " + id), el("p", "", jobState(value.job.status) + " · 投递：" + announcementStatus(value.delivery?.status || "unknown")));
      const body = el("div", "form-body");
      body.append(el("h3", "", "原始要求"), el("pre", "mono", value.job.message || ""), el("h3", "", "完整结果"), el("pre", "mono", value.job.resultText || "尚无结果"), el("h3", "", "完整错误"), el("pre", "mono", safeDiagnostic(value.job.errorText)), el("h3", "", "投递错误"), el("pre", "mono", safeDiagnostic(value.delivery?.error || value.job.deliveryError)));
      const announcementId = value.delivery?.announcementId || value.job.deliveryAnnouncementId;
      if (announcementId) { const actions = el("div", "buttons"); actions.append(action("查看投递 " + announcementId, () => readDelivery(announcementId))); body.append(actions); }
      result.replaceChildren(head, body);
    } catch (error) { if (r === resultEpoch && e === epoch) { showError(error); if (current()) { const body = el("div", "form-body"); body.append(note("读取失败。"), action("重新读取完整结果", () => readResult(id))); result.replaceChildren(body); } } }
  }
  async function readDelivery(id: string) {
    const e = epoch, d = ++deliveryEpoch; delivery.hidden = false; delivery.replaceChildren(el("div", "empty", "正在读取投递详情…"));
    try { guard(e); const value = await ctx.request("/announcements/" + encodeURIComponent(id)) as Announcement; guard(e); if (d !== deliveryEpoch) return;
      const body = el("div", "detail-body"); body.append(announcementDetails(value)); delivery.replaceChildren(body);
    } catch (error) { if (d === deliveryEpoch && e === epoch) { showError(error); if (current()) { const body = el("div", "form-body"); body.append(note("读取失败。"), action("重新读取投递", () => readDelivery(id))); delivery.replaceChildren(body); } } }
  }
  async function refresh() {
    if (!current() || busy || !await beforeLeave() || !current()) return; const e = ++epoch; reset(); render(); message.textContent = "正在读取定时任务…";
    try { guard(e); const [records, definitions] = await Promise.all([ctx.request("/routines"), ctx.request("/agents")]); guard(e); items = records as Routine[]; listLoaded = true; agents = definitions as typeof agents; message.textContent = ""; render(); } catch (error) { if (e === epoch) showError(error); }
  }
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "定时任务"), el("span", "tag scope", "定时运行 Agent"));
  titleWrap.append(titleLine, note("按计划只读执行 Agent，生成实际结果后投递。时间预览、执行结果和投递回执分别可核对。"));
  const newButton = action("创建定时任务", startNew, false, "button primary"), refreshButton = action("刷新定时任务", refresh);
  const headActions = el("div", "buttons"); headActions.append(newButton, refreshButton); header.append(titleWrap, headActions);
  node.append(header, message, list, editor, history, result, delivery); render();
  return { node, isDirty: dirty, isBusy: () => busy, beforeLeave, refresh, dispose() { disposed = true; ++epoch; if (pendingDialog?.isConnected) ctx.dialogs.reset(); pendingDialog = null; pendingAcceptance.clear(); reset(); busy = false; items = []; agents = []; listLoaded = false; node.replaceChildren(); } };
}
