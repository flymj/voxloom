import { button, check, el, field, note, select, status, tableScroll } from "../../ui/dom.ts";
import { newCommandId } from "../../core/command-id.ts";
import type { FeatureContext, FeaturePage } from "../types.ts";
import { announcementStatus, deliveryUnknown, destination, editable, safeDiagnostic, type Announcement, type AnnouncementCandidate } from "./model.ts";
import { announcementDetails, candidateLabel } from "./view.ts";

export function createAnnouncementsPage(ctx: FeatureContext): FeaturePage {
  const node = el("section", "page"), header = el("header", "page-head"), message = status(), toolbar = el("div", "table-toolbar"), list = el("div", "panel"), detailHost = el("div", "detail");
  node.dataset.design = "v2";
  let disposed = false, epoch = 0, busy = false, loading = false, conflict = false, uncertain = false, listLoaded = false, loadedAgent: string | null = null;
  let agentId = "", agents: Array<{ agentId: string; displayName: string; enabled: boolean; kind: string }> = [], items: Announcement[] = [], targets: AnnouncementCandidate[] = [];
  let selected: Announcement | null = null, latest: Announcement | null = null, creating = false, prompt = "", body = "", chosen = new Set<string>();
  let syncForm: () => void = () => {};
  let pendingDialog: HTMLDialogElement | null = null, generationReviewed = false;
  // Acceptance belongs to the object, not the currently mounted detail form.
  const pendingAcceptance = new Map<string, "conflict" | "uncertain">();
  function ask<T extends string>(title: string, description: string, choices: ReadonlyArray<readonly [T, string]>, fallback: T): Promise<T> {
    guard(); const promise = ctx.dialogs.ask(title, description, choices, fallback);
    const owned = Array.from(document.querySelectorAll("dialog")).at(-1) ?? null; pendingDialog = owned;
    return promise.finally(() => { if (pendingDialog === owned) pendingDialog = null; });
  }
  function current() { try { ctx.guard(); return !disposed && ctx.isCurrent(); } catch { return false; } }
  function guard(e = epoch) { ctx.guard(); if (disposed || !ctx.isCurrent() || e !== epoch) throw new DOMException("Stale page", "AbortError"); }
  function dirty() { return creating ? Boolean(prompt || chosen.size) : !!selected && body !== selected.body; }
  function clearControls() { for (const control of detailHost.querySelectorAll("input,textarea")) { (control as HTMLInputElement).value = ""; if (control instanceof Object && "checked" in control) (control as HTMLInputElement).checked = false; } }
  function resetDraft() { clearControls(); creating = false; selected = latest = null; prompt = body = ""; chosen.clear(); conflict = uncertain = generationReviewed = false; syncForm = () => {}; }
  function action(label: string, fn: () => void | Promise<unknown>, disabled = false) { const control = button(label, () => { if (current() && !busy && control.isConnected && !control.disabled) void fn(); }); control.disabled = disabled || busy; return control; }
  function showError(error: unknown) { if (current()) message.textContent = error instanceof Error ? safeDiagnostic(error.message) : "读取或操作失败，请重新核对；不会自动重试。"; }
  function renderToolbar() {
    toolbar.replaceChildren(); const agent = select("announcement-agent", [["", "全部 Agent / 请选择发布者"], ...agents.filter(a => a.enabled && a.kind === "local").map(a => [a.agentId, a.displayName] as const)], agentId); agent.disabled = busy;
    agent.addEventListener("change", () => { if (!current() || busy || !agent.isConnected) return; const next = agent.value; agent.value = agentId; void changeAgent(next); });
    toolbar.append(field("广播 Agent", agent), action("创建广播草稿", startDraft, !agentId || loading), action("刷新广播", refresh));
  }
  function renderList() {
    list.replaceChildren(); if (!items.length) { list.append(note(listLoaded ? "暂无广播记录。" : "尚未读取广播记录，请点击刷新重试。")); return; }
    const table = el("table", "agents-table fluid"), head = el("tr"), thead = el("thead"), tbody = el("tbody");
    for (const title of ["广播", "Agent", "投递状态", "已送达 / 目标", "正文摘要"]) head.append(el("th", "", title)); thead.append(head); table.append(thead, tbody);
    for (const item of items) { const row = el("tr"), name = el("td"); name.append(action("查看广播 " + item.announcementId, () => read(item.announcementId))); row.append(name, el("td", "", item.agentDisplayName), el("td", "", item.targets?.some(deliveryUnknown) ? "结果待核对，可能已送达" : announcementStatus(item.status)), el("td", "", `${item.deliveredCount}/${item.targetCount}`), el("td", "", item.body.slice(0, 180))); tbody.append(row); }
    list.append(tableScroll(table));
  }
  function renderDetail() {
    clearControls(); detailHost.replaceChildren(); syncForm = () => {};
    if (creating) {
      const form = el("div", "panel"), input = el("textarea"); input.id = "announcement-prompt"; input.value = prompt; input.maxLength = 64000; input.disabled = busy;
      input.addEventListener("input", () => { if (!current() || busy || !input.isConnected) return; prompt = input.value; syncForm(); });
      form.append(el("h2", "", "生成广播草稿"), note("将调用所选 Agent 生成正文，但不会发送。目标不默认勾选；生成后目标冻结，确认发送前请逐项核对。"), field("生成要求", input));
      for (const [i, target] of targets.entries()) {
        const key = destination(target); const choice = check("announcement-target-" + i, candidateLabel(target), chosen.has(key), value => { if (!current() || busy || !choice.isConnected) return; if (value) chosen.add(key); else chosen.delete(key); syncForm(); });
        const control = choice.querySelector("input")!; control.disabled = busy; form.append(choice);
      }
      if (!targets.length) form.append(note("暂无可用目标。请先配置该 Agent 的绑定会话或群机器人。"));
      const save = action("生成草稿（不发送）", saveDraft), buttons = el("div", "buttons"); buttons.append(action("重新读取目标", reloadTargets), save); form.append(buttons);
      if (uncertain || conflict) {
        form.append(note("生成结果未确认，原要求和选择已保留。请先核对上方广播列表，避免重复生成。", "message"), action("核对生成结果", reviewGeneration));
        if (generationReviewed) form.append(action("确认重新生成草稿", acceptGeneration));
      }
      syncForm = () => { save.disabled = busy || loading || conflict || uncertain || !prompt.trim() || prompt.length > 64000 || !chosen.size || chosen.size > 100; }; syncForm(); detailHost.append(form); return;
    }
    if (!selected) return;
    detailHost.append(announcementDetails(selected));
    if (conflict || uncertain) {
      detailHost.append(note("修订或操作结果待核对。草稿已保留；不会自动重试。读取最新修订并明确接受后，再次操作。", "message"), action("读取最新修订", readLatest));
      if (latest) {
        detailHost.append(el("h3", "", "最新服务端快照（待接受）"), announcementDetails(latest));
        detailHost.append(action("接受最新修订并保留草稿", () => { if (!latest) return; selected = latest; pendingAcceptance.delete(selected.announcementId); latest = null; conflict = uncertain = false; if (!editable(selected)) body = selected.body; render(); }));
      }
    }
    if (editable(selected)) {
      const input = el("textarea"); input.id = "announcement-body"; input.value = body; input.maxLength = 64000; input.disabled = busy;
      input.addEventListener("input", () => { if (!current() || busy || !input.isConnected) return; body = input.value; syncForm(); });
      const save = action("保存草稿", saveDraft), confirm = action("确认排队发送", confirmSend);
      detailHost.append(field("编辑广播正文", input, "保存仅更新草稿。只有明确确认排队发送才会投递。")); const buttons = el("div", "buttons"); buttons.append(save, confirm); detailHost.append(buttons);
      syncForm = () => { save.disabled = busy || conflict || uncertain || !body.trim() || body.length > 64000 || !dirty(); confirm.disabled = busy || conflict || uncertain || dirty(); }; syncForm();
    }
    for (const target of selected.targets || []) if (target.status === "dead_letter") detailHost.append(action((deliveryUnknown(target) ? "核对后重试 " : "重试失败目标 ") + target.displayName, () => retryTarget(target.targetId), conflict || uncertain || dirty()));
    detailHost.append(action("重新读取广播", () => read(selected!.announcementId)));
  }
  function render() { if (!current()) return; renderToolbar(); renderList(); renderDetail(); }
  async function beforeLeave(): Promise<boolean> {
    if (!current()) return true; if (busy) return false; if (!dirty()) return true;
    const e = epoch; busy = true; render();
    try {
      guard(e); const decision = await ask("未保存的广播草稿", "选择留在此页、放弃修改，或保存草稿后离开。生成草稿可能调用 Agent，但不发送。", [["stay", "留在此页"], ["discard", "放弃修改"], ["save", "保存后离开"]], "stay"); guard(e); busy = false;
      if (decision === "discard") { resetDraft(); render(); return true; }
      if (decision === "save") return await saveDraft(); return false;
    } catch { return false; } finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  async function changeAgent(next: string) { if (!await beforeLeave() || !current()) return; agentId = next; resetDraft(); targets = []; await load(); }
  async function reloadTargets() {
    if (!current() || busy || !agentId) return;
    const e = ++epoch; loading = true; chosen.clear(); targets = []; render();
    try { guard(e); const value = await ctx.request("/announcements/targets?agentId=" + encodeURIComponent(agentId)); guard(e); targets = value as AnnouncementCandidate[]; } catch (error) { if (e === epoch) showError(error); } finally { if (current() && e === epoch) { loading = false; render(); } }
  }
  async function startDraft() { if (!agentId || !await beforeLeave() || !current()) return; ++epoch; resetDraft(); creating = true; render(); if (!targets.length) await reloadTargets(); }
  async function read(id: string) {
    if (!current() || busy) return;
    // Same-object conflict reload is a review, never an implicit draft discard.
    if (selected?.announcementId === id && pendingAcceptance.has(id)) { await readLatest(); return; }
    if (!await beforeLeave() || !current()) return;
    const e = ++epoch; resetDraft(); render(); message.textContent = "正在读取广播…";
    try { guard(e); const value = await ctx.request("/announcements/" + encodeURIComponent(id)) as Announcement; guard(e); if (value.announcementId !== id) throw new Error("广播响应不匹配。"); selected = value; body = value.body; const pending = pendingAcceptance.get(id); conflict = pending === "conflict"; uncertain = pending === "uncertain"; latest = pending ? value : null; message.textContent = ""; render(); } catch (error) { if (e === epoch) showError(error); }
  }
  async function reviewGeneration() {
    if (!creating || busy || !current() || (!conflict && !uncertain)) return; const e = epoch; busy = true; generationReviewed = false; render();
    try { guard(e); const records = await ctx.request("/announcements?agentId=" + encodeURIComponent(agentId)); guard(e); items = records as Announcement[]; listLoaded = true; loadedAgent = agentId; generationReviewed = true; }
    catch (error) { if (e === epoch) showError(error); }
    finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  async function acceptGeneration() {
    if (!creating || !generationReviewed || busy || !current()) return; const e = epoch; busy = true; render();
    try { guard(e); const answer = await ask("核对后重新生成", "上一次请求可能已经生成草稿。确认已经核对广播列表，仍需要再次调用 Agent 生成另一份草稿？此操作不发送。", [["no", "返回核对"], ["yes", "已核对，允许重新生成"]], "no"); guard(e); if (answer === "yes") conflict = uncertain = generationReviewed = false; }
    catch { /* Stale confirmation cannot authorize generation. */ }
    finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  async function readLatest() {
    if (!selected || busy || !current()) return; const e = epoch, id = selected.announcementId; busy = true; render();
    try { guard(e); const value = await ctx.request("/announcements/" + encodeURIComponent(id)) as Announcement; guard(e); if (value.announcementId !== id) throw new Error("广播响应不匹配。"); latest = value; } catch (error) { if (e === epoch) showError(error); } finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  function adopt(value: Announcement) { if (!value.announcementId || !Number.isSafeInteger(value.revision)) throw new Error("响应缺少广播身份，请重新读取后核对。"); resetDraft(); selected = value; body = value.body; items = [value, ...items.filter(i => i.announcementId !== value.announcementId)]; }
  async function saveDraft(): Promise<boolean> {
    if (!current() || busy || conflict || uncertain) return false;
    if (creating ? !agentId || !chosen.size || !prompt.trim() || loading || prompt.length > 64000 : !selected || !editable(selected) || !body.trim() || body.length > 64000) return false;
    const e = epoch, isNew = creating, id = selected?.announcementId;
    const payload = isNew ? { commandId: newCommandId(), agentId, targets: [...chosen], prompt: prompt.trim() } : { commandId: newCommandId(), expectedRevision: selected!.revision, body: body.trim() };
    busy = true; render();
    try { guard(e); const value = await ctx.request(isNew ? "/announcements/drafts" : "/announcements/" + encodeURIComponent(id!), { method: isNew ? "POST" : "PATCH", body: payload }) as Announcement; guard(e); adopt(value); ctx.notify("草稿已保存，尚未发送。"); return true; }
    catch (error) { if (current() && e === epoch) { conflict = (error as { status?: number })?.status === 409; uncertain = !conflict; if (id) pendingAcceptance.set(id, conflict ? "conflict" : "uncertain"); latest = null; showError(error); if (isNew) message.textContent += " 生成结果未确认，请刷新广播列表核对，避免重复生成。"; } return false; }
    finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  async function confirmSend() {
    if (!selected || !editable(selected) || dirty() || conflict || uncertain || busy || !current()) return;
    await send("/announcements/" + encodeURIComponent(selected.announcementId) + "/confirm", { commandId: newCommandId(), expectedRevision: selected.revision }, "确认排队发送", "将向以下冻结目标发送当前正文：\n" + selected.targets.map(candidateLabel).join("\n") + "\n确认后仅表示进入后台队列，不代表已送达。", "确认发送");
  }
  async function retryTarget(targetId: string) {
    const target = selected?.targets.find(t => t.targetId === targetId); if (!selected || !target || target.status !== "dead_letter" || busy || dirty() || conflict || uncertain || !current()) return;
    await send("/announcements/" + encodeURIComponent(selected.announcementId) + "/targets/" + encodeURIComponent(target.targetId) + "/retry", { commandId: newCommandId() }, "确认重试目标", (deliveryUnknown(target) ? "消息可能已送达，请先核对群消息；重试可能重复发送。" : "将重新投递到该目标，可能重复发送，请核对回执。") + "\n" + candidateLabel(target), "确认重试发送");
  }
  async function send(path: string, payload: unknown, title: string, description: string, label: string) {
    const e = epoch, id = selected?.announcementId; busy = true; render();
    try { guard(e); const answer = await ask(title, description, [["no", "返回核对"], ["yes", label]], "no"); guard(e); if (answer !== "yes") return;
      const value = await ctx.request(path, { method: "POST", body: payload }) as Announcement; guard(e); adopt(value); ctx.notify("已确认排队发送，请查看逐目标回执；尚未确认送达。");
    } catch (error) { if (current() && e === epoch) { conflict = (error as { status?: number })?.status === 409; uncertain = !conflict; if (id) pendingAcceptance.set(id, conflict ? "conflict" : "uncertain"); latest = null; showError(error); } }
    finally { if (current() && e === epoch) { busy = false; render(); } }
  }
  async function load() {
    const e = ++epoch; loading = true;
    // Keep the previous rows while reloading: clearing up front would let a
    // failed read present itself as an empty inbox. Rows only belong to the
    // scope that loaded them, so a scope change starts from "not read yet".
    if (loadedAgent !== agentId) { items = []; listLoaded = false; }
    render();
    try { guard(e); const [a, records, candidates] = await Promise.all([ctx.request("/agents"), ctx.request("/announcements" + (agentId ? "?agentId=" + encodeURIComponent(agentId) : "")), agentId ? ctx.request("/announcements/targets?agentId=" + encodeURIComponent(agentId)) : Promise.resolve([])]); guard(e); agents = a as typeof agents; items = records as Announcement[]; targets = candidates as AnnouncementCandidate[]; listLoaded = true; loadedAgent = agentId; message.textContent = ""; } catch (error) { if (e === epoch) showError(error); } finally { if (current() && e === epoch) { loading = false; render(); } }
  }
  async function refresh() { if (!current() || busy || !await beforeLeave() || !current()) return; resetDraft(); await load(); }
  const titleWrap = el("div"), titleLine = el("div", "title-line");
  titleLine.append(el("h1", "", "主动广播"));
  titleWrap.append(titleLine, note("先生成和编辑草稿，再明确确认发送；逐目标核对投递结果。"));
  header.append(titleWrap); node.append(header, message, toolbar, list, detailHost); render();
  return { node, isDirty: dirty, isBusy: () => busy, beforeLeave, refresh, dispose() { disposed = true; epoch++; if (pendingDialog?.isConnected) ctx.dialogs.reset(); pendingDialog = null; pendingAcceptance.clear(); resetDraft(); busy = loading = false; agents = []; items = []; targets = []; agentId = ""; listLoaded = false; loadedAgent = null; node.replaceChildren(); } };
}
