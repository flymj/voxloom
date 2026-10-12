import { button, el, note } from "../../ui/dom.ts";
import { integer, oneOf, record, uuid } from "../personal-account/metadata.ts";
import { dateText } from "../personal-account/metadata.ts";

/** Agent-to-agent collaboration of one task (协作 tab): call tree, message timeline, readable artifacts and report evidence. Read only. */
export const callStates = ["submitted", "running", "input_required", "auth_required", "completed", "failed", "cancelled", "unknown"] as const;
export type CallState = typeof callStates[number];
const stateLabels: Record<CallState, [string, "" | "wait" | "good"]> = {
  submitted: ["已提交", ""], running: ["执行中", ""], input_required: ["等待补充信息", "wait"], auth_required: ["等待授权", "wait"],
  completed: ["已完成", "good"], failed: ["失败", ""], cancelled: ["已取消", ""], unknown: ["状态未确认", "wait"],
};
const purposeLabels = { request: "请求", question: "提问", reply: "回复", result: "结果", rework: "返工", cancel: "取消" } as const;
const kindLabels = { text: "文本", json: "JSON", file: "文件" } as const;
const originLabels = { self: "自己", child: "子任务", parent: "交接", external: "外部" } as const;

export type MessagePart =
  | { kind: "text"; text: string } | { kind: "data"; data: unknown }
  | { kind: "artifact_ref"; revisionId: string; name: string | null; artifactKind: keyof typeof kindLabels | null; external: boolean };
export interface CollabCall {
  callId: string; direction: "child" | "parent"; counterpartRequestId: string | null; agent: string; ownerAccountId: string; childKind: "personal" | "a2a";
  state: CallState; depth: number; deadlineAt: number | null; reason: string | null; remoteTaskId: string | null; externalRefs: number;
}
export interface CollabMessage { messageId: string; callId: string; direction: "to_child" | "from_child"; purpose: keyof typeof purposeLabels; parts: MessagePart[]; seq: number; createdAt: number }
export interface CollabArtifact {
  artifactId: string; revisionId: string; kind: keyof typeof kindLabels; name: string; mediaType: string; sizeBytes: number; origin: keyof typeof originLabels;
  state: "available" | "expired"; supersedes: string | null; derivedFrom: string | null;
}
export interface CollabEvidence { revisionId: string; available: boolean; name: string | null }
export interface CollabDetail { calls: CollabCall[]; messages: CollabMessage[]; artifacts: CollabArtifact[]; evidence: CollabEvidence[] }

/** Display strings come from other Agents: well-formed, control characters dropped, bounded. Never HTML. */
function shown(value: unknown, maximum: number): string {
  if (typeof value !== "string" || !value.isWellFormed()) throw new Error("Invalid collaboration");
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "").slice(0, maximum);
}
function items(value: unknown, maximum: number): unknown[] { if (!Array.isArray(value) || value.length > maximum) throw new Error("Invalid collaboration"); return value; }
const nullableId = (value: unknown): string | null => value === null || value === undefined ? null : uuid(value);

/** Strict read of GET /personal-tasks/:id/collaboration. A malformed answer is an error, never a guess. */
export function collaborationDetail(value: unknown): CollabDetail {
  const dto = record(value);
  const calls = items(dto.calls, 65).map((item): CollabCall => {
    const row = record(item);
    return { callId: uuid(row.callId), direction: oneOf(row.direction, ["child", "parent"] as const), counterpartRequestId: nullableId(row.counterpartRequestId),
      agent: shown(row.targetAgentId, 200), ownerAccountId: shown(row.targetOwnerAccountId, 64), childKind: oneOf(row.childKind, ["personal", "a2a"] as const),
      state: oneOf(row.state, callStates), depth: integer(row.depth), deadlineAt: row.deadlineAt === null ? null : integer(row.deadlineAt), reason: row.reason === null || row.reason === undefined ? null : shown(row.reason, 400),
      remoteTaskId: row.remoteTaskId === undefined ? null : shown(row.remoteTaskId, 400), externalRefs: items(row.externalRefs, 64).length };
  });
  const messages = items(dto.messages, 6500).map((item): CollabMessage => {
    const row = record(item);
    const parts = items(row.parts, 64).map((raw): MessagePart => {
      const part = record(raw), kind = oneOf(part.kind, ["text", "data", "artifact_ref"] as const);
      if (kind === "text") return { kind, text: shown(part.text, 200_000) };
      if (kind === "data") return { kind, data: part.data };
      return { kind, revisionId: shown(part.revision_id, 128), name: part.name === undefined ? null : shown(part.name, 400),
        artifactKind: part.artifact_kind === undefined ? null : oneOf(part.artifact_kind, ["text", "json", "file"] as const), external: part.external_reference === true };
    });
    return { messageId: uuid(row.messageId), callId: uuid(row.callId), direction: oneOf(row.direction, ["to_child", "from_child"] as const),
      purpose: oneOf(row.purpose, Object.keys(purposeLabels) as Array<keyof typeof purposeLabels>), parts, seq: integer(row.seq, 1), createdAt: integer(row.createdAt) };
  });
  const artifacts = items(dto.artifacts, 200).map((item): CollabArtifact => {
    const row = record(item);
    return { artifactId: uuid(row.artifactId), revisionId: uuid(row.revisionId), kind: oneOf(row.kind, ["text", "json", "file"] as const), name: shown(row.name, 200), mediaType: shown(row.mediaType, 120),
      sizeBytes: integer(row.sizeBytes), origin: oneOf(row.origin, ["self", "child", "parent", "external"] as const), state: oneOf(row.state, ["available", "expired"] as const),
      supersedes: nullableId(row.supersedesRevisionId), derivedFrom: nullableId(row.derivedFromRevisionId) };
  });
  const evidence = items(dto.evidence, 64).map((item): CollabEvidence => {
    const row = record(item);
    if (typeof row.available !== "boolean") throw new Error("Invalid collaboration");
    return { revisionId: uuid(row.revisionId), available: row.available, name: row.name === undefined ? null : shown(row.name, 200) };
  });
  return { calls, messages, artifacts, evidence };
}

export const REVISION_TOKEN = /revision_id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
/** Result text with each `revision_id=<uuid>` as a link; everything else stays plain text (never HTML). */
export function linkedText(textValue: string, open: (revisionId: string) => void): Array<string | HTMLElement> {
  const out: Array<string | HTMLElement> = [];
  let last = 0;
  for (const match of textValue.matchAll(REVISION_TOKEN)) {
    const index = match.index ?? 0;
    if (index > last) out.push(textValue.slice(last, index));
    const link = el("a", "rev-link", match[0]) as HTMLAnchorElement;
    link.setAttribute("href", "#"); link.title = "在「协作」中查看这个产物版本";
    link.addEventListener("click", (event: Event) => { event.preventDefault(); open(match[1]!.toLowerCase()); });
    out.push(link);
    last = index + match[0].length;
  }
  if (last < textValue.length) out.push(textValue.slice(last));
  return out;
}

const size = (bytes: number): string => bytes < 1024 ? bytes + " B" : bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + " KB" : (bytes / 1024 / 1024).toFixed(1) + " MB";
const short = (id: string): string => id.slice(0, 8);
const JSON_VIEW_MAX = 4000;
function prettyJson(value: unknown): string {
  const json = JSON.stringify(value, null, 2) ?? "null";
  return json.length > JSON_VIEW_MAX ? json.slice(0, JSON_VIEW_MAX) + "\n…（已截断）" : json;
}

/** What the owner may still do on a child task, read from GET /personal-tasks/<child> (lenient: only the fields actions need). */
export interface ChildPending {
  revision: number; status: string; question: string | null;
  approvals: Array<{ approvalId: string; revision: number; summary: string }>;
}
export function childPending(value: unknown): ChildPending {
  const dto = record(value), request = record(dto.request);
  const decided = (rows: unknown, summary: (row: Record<string, unknown>) => string) => (Array.isArray(rows) ? rows : []).flatMap(item => {
    const row = record(item);
    return row.state === "pending" ? [{ approvalId: uuid(row.approvalId), revision: integer(row.revision, 1), summary: summary(row) }] : [];
  });
  const plain = decided(dto.approvals, row => shown(row.effectSummary ?? row.targetSummary ?? "", 300) || "待确认的操作");
  const own = decided(dto.selfApprovals, row => "修改自己的配置或技能（" + (Array.isArray(row.items) ? row.items.length : 0) + " 项）");
  return { revision: integer(request.revision), status: shown(dto.status, 64),
    question: typeof dto.question === "string" ? shown(dto.question, 6000) : null, approvals: [...plain, ...own] };
}

export interface CollaborationOptions {
  /** Request against one child task of this task (path suffix after `/personal-tasks/<child>`); owner-scoped by the server. */
  childRequest?(childId: string, suffix: string, init?: { method: "POST"; body: unknown }): Promise<unknown>;
  /** Asks before an irreversible child action; absent means proceed. */
  confirm?(title: string, text: string): Promise<boolean>;
  /** Called after a child action succeeded so the page can re-read the task; absent: the panel reloads itself. */
  onChanged?(): void;
  /** Set on a root task whose attention comes from an unfinished descendant. */
  attentionSource?: { taskId: string; agentName: string } | null;
  /** True while the task may still change: the panel then follows the server (the page rebuilds the panel once the task ends). */
  live: boolean; alive(): boolean; followMs?: number;
  /** Another task's collaboration detail (for expanding a local child call); rejects when it cannot be read. */
  loadTask(taskId: string): Promise<unknown>;
  agentName(ownerAccountId: string, agentId: string): string | undefined;
  /** Where the file of one revision can be downloaded (a cookie-authenticated GET). */
  downloadHref(revisionId: string): string;
  go(hash: string): void;
}
export interface CollaborationPanel {
  node: HTMLElement;
  /** Loads once and keeps following while live; later calls are no-ops. */
  start(): void;
  /** Reveals one artifact row (after the next successful load when nothing is loaded yet). */
  reveal(revisionId: string): void;
}

export function collaborationPanel(load: () => Promise<unknown>, options: CollaborationOptions): CollaborationPanel {
  const node = el("section", "process-section collab-panel"), status = el("p", "hint collab-status", "尚未读取");
  const tree = el("section", "collab-section collab-tree"), timeline = el("section", "collab-section collab-timeline"), list = el("section", "collab-section collab-artifacts"), proof = el("section", "collab-section collab-evidence");
  node.append(el("h3", "", "协作"), note("这件任务与其他 Agent 之间的调用、往来消息、产物和报告证据。仅本人可见。"));
  if (options.attentionSource) node.append(note("待处理项来自成员子任务「" + options.attentionSource.agentName + "」，请在下方对应调用里处理。", "hint collab-attention-source"));
  node.append(status, tree, timeline, list, proof);
  let started = false, busy = false, follow = options.live, signature = "", detail: CollabDetail | null = null, pending: string | null = null;
  const rows = new Map<string, HTMLElement>();
  const expanded = new Map<string, HTMLElement>();

  const nameOf = (call: CollabCall) => options.agentName(call.ownerAccountId, call.agent) ?? call.agent;
  function reveal(revisionId: string): void {
    const row = rows.get(revisionId);
    if (!row) { pending = detail === null ? revisionId : null; if (detail !== null) status.textContent = "该产物版本当前不可访问或不在产物列表中。"; return; }
    pending = null; status.textContent = follow ? "自动刷新中" : "";
    for (const other of rows.values()) other.classList.remove("highlight");
    row.classList.add("highlight"); row.setAttribute("tabindex", "-1"); row.focus(); row.scrollIntoView?.({ block: "center" });
  }
  const refChip = (revisionId: string, name: string | null, kind: string | null, external: boolean): HTMLElement => {
    const label = (name ?? "产物") + " · " + short(revisionId) + (kind ? " · " + kindLabels[kind as keyof typeof kindLabels] : "");
    if (external) return el("span", "chip external", "外部引用 · " + (name ?? short(revisionId)));
    const known = detail?.artifacts.some(item => item.revisionId === revisionId) ?? false;
    if (!known) { const chip = el("span", "chip unavailable", label + " · 不可访问"); return chip; }
    const chip = button(label, () => reveal(revisionId), "chip"); return chip;
  };
  /** Inline owner actions on a child waiting for the owner. Every request targets the CHILD task id, never the root. */
  function childActions(call: CollabCall, childId: string): HTMLElement {
    const box = el("div", "collab-pending"), line = el("p", "hint collab-pending-status");
    const request = options.childRequest!;
    const waiting = call.state === "input_required";
    box.append(el("strong", "", waiting ? "待你回复" : "待你授权或确认"), line);
    const done = () => { if (options.onChanged) options.onChanged(); else { signature = ""; void refresh(); } };
    const fail = (error: unknown) => {
      const status = (error as { status?: unknown } | null)?.status;
      line.textContent = status === 409 ? "子任务状态已变化，请重新读取后再处理。" : status === 404 ? "未找到该子任务或无法访问。" : "操作未完成，请重新读取并核对状态。";
    };
    const controls = new Set<HTMLButtonElement | HTMLTextAreaElement>();
    const run = async (action: () => Promise<unknown>) => {
      if (!options.alive()) return;
      for (const control of controls) control.disabled = true;
      line.textContent = "正在提交…";
      try { await action(); if (options.alive()) { line.textContent = "已提交，正在刷新。"; done(); } }
      catch (error) { if (options.alive()) { fail(error); for (const control of controls) control.disabled = false; } }
    };
    const track = <T extends HTMLButtonElement | HTMLTextAreaElement>(control: T): T => { controls.add(control); return control; };
    const rowsHost = el("div", "collab-pending-body");
    if (waiting) {
      const reply = track(el("textarea")) as HTMLTextAreaElement;
      reply.rows = 3; reply.maxLength = 4000; reply.setAttribute("aria-label", "回复 " + nameOf(call)); reply.name = "child-reply-" + short(childId); reply.id = "child-reply-" + short(childId);
      const send = track(button("回复", () => {
        const answer = reply.value.trim();
        if (!answer) { line.textContent = "请输入回复内容。"; return; }
        void run(async () => {
          const view = childPending(await request(childId, ""));
          await request(childId, "/reply", { method: "POST", body: { expectedRevision: view.revision, message: answer } });
        });
      }, "button primary"));
      rowsHost.append(reply, send);
    } else {
      const reload = (): void => {
        line.textContent = "正在读取待处理项…";
        void request(childId, "").then(raw => {
          if (!options.alive()) return;
          const view = childPending(raw);
          rowsHost.replaceChildren(); line.textContent = "";
          for (const approval of view.approvals) {
            const item = el("div", "collab-approval");
            item.append(el("span", "", approval.summary));
            for (const [label, decision, tone] of [["批准", "approve", "button primary"], ["拒绝", "reject", "button danger"]] as const) {
              item.append(track(button(label, () => { void run(async () => {
                const fresh = childPending(await request(childId, "")), target = fresh.approvals.find(row => row.approvalId === approval.approvalId);
                if (!target) throw Object.assign(new Error("stale"), { status: 409 });
                await request(childId, "/approvals/" + approval.approvalId, { method: "POST", body: { expectedRevision: target.revision, decision } });
              }); }, tone)));
            }
            rowsHost.append(item);
          }
          if (view.status === "waiting_for_account") {
            const go = el("a", "", "去「个人资源」连接") as HTMLAnchorElement; go.setAttribute("href", "#personal/accounts");
            go.addEventListener("click", (event: Event) => { event.preventDefault(); options.go("#personal/accounts"); });
            rowsHost.append(go);
          } else if (!view.approvals.length) line.textContent = "暂时没有可处理的授权项，可稍后重新读取。";
        }, () => { if (options.alive()) line.textContent = "子任务待处理项读取失败，请重试。"; });
      };
      reload();
    }
    box.append(rowsHost);
    const cancel = track(button("取消子任务", () => { void (async () => {
      if (options.confirm && !await options.confirm("取消子任务", "取消后该子任务不再继续，已进行的操作不会自动撤回。确认取消？")) return;
      await run(() => request(childId, "/cancel", { method: "POST", body: {} }));
    })(); }, "button small"));
    box.append(cancel);
    return box;
  }
  function callRows(parent: HTMLElement, calls: CollabCall[], level: number): void {
    const ul = el("ul", "collab-calls");
    for (const call of calls) {
      const [label, tone] = stateLabels[call.state];
      const li = el("li", "collab-call " + call.direction), head = el("div", "collab-call-head");
      li.style.marginLeft = level * 16 + "px";
      head.append(el("strong", "", (call.direction === "parent" ? "上游调用方 " : "") + nameOf(call)), el("span", tone ? "badge " + tone : "badge", label));
      if (call.childKind === "a2a") head.append(el("span", "badge", "外部 Agent"));
      const facts = [`深度 ${call.depth}`, call.deadlineAt === null ? "不限时" : `截止 ${dateText(call.deadlineAt)}`];
      if (call.reason) facts.push("原因 " + call.reason);
      if (call.remoteTaskId) facts.push("远端任务 " + call.remoteTaskId);
      if (call.externalRefs > 0) facts.push(`外部引用 ${call.externalRefs} 项`);
      li.append(head, el("div", "collab-call-facts", facts.join(" · ")));
      if (call.direction === "child" && call.childKind === "personal" && call.counterpartRequestId !== null && (call.state === "input_required" || call.state === "auth_required") && options.childRequest) {
        li.append(childActions(call, call.counterpartRequestId));
      }
      if (call.counterpartRequestId !== null && call.childKind === "personal") {
        const id = call.counterpartRequestId, row = el("div", "buttons");
        const link = el("a", "", call.direction === "parent" ? "打开上游任务" : "打开子任务") as HTMLAnchorElement;
        link.setAttribute("href", "#tasks/" + id);
        link.addEventListener("click", (event: Event) => { event.preventDefault(); options.go("#tasks/" + id); });
        row.append(link);
        if (call.direction === "child" && level < 3) {
          const toggle = button("展开下级调用", () => {
            const open = expanded.get(call.callId);
            if (open) { open.remove(); expanded.delete(call.callId); toggle.textContent = "展开下级调用"; return; }
            toggle.disabled = true;
            options.loadTask(id).then(value => {
              if (!options.alive()) return;
              const inner = collaborationDetail(value), children = inner.calls.filter(item => item.direction === "child"), box = el("div", "collab-sub");
              if (children.length) callRows(box, children, level + 1); else box.append(note("它没有再调用其他 Agent。"));
              li.append(box); expanded.set(call.callId, box); toggle.textContent = "收起下级调用";
            }, () => { if (options.alive()) status.textContent = "下级调用读取失败，请重试。"; }).finally(() => { toggle.disabled = false; });
          }, "text-btn");
          row.append(toggle);
        }
        li.append(row);
      }
      ul.append(li);
    }
    parent.append(ul);
  }
  function renderTree(source: CollabDetail) {
    tree.replaceChildren(el("h4", "", "调用树"));
    expanded.clear();
    const up = source.calls.filter(call => call.direction === "parent"), down = source.calls.filter(call => call.direction === "child");
    if (!up.length && !down.length) { tree.append(note("这件任务没有调用其他 Agent，也不是被其他 Agent 调用的。")); return; }
    if (up.length) callRows(tree, up, 0);
    const self = el("div", "collab-self", "本任务"); self.style.marginLeft = (up.length ? 16 : 0) + "px"; tree.append(self);
    if (down.length) callRows(tree, down, up.length ? 2 : 1);
  }
  function renderTimeline(source: CollabDetail) {
    timeline.replaceChildren(el("h4", "", "消息时间线"));
    if (!source.messages.length) { timeline.append(note("还没有往来消息。")); return; }
    for (const call of source.calls) {
      const messages = source.messages.filter(message => message.callId === call.callId);
      if (!messages.length) continue;
      const group = el("div", "collab-thread"), [label] = stateLabels[call.state];
      group.append(el("h5", "", (call.direction === "parent" ? "上游 " : "调用 ") + nameOf(call) + " · " + label));
      const ol = el("ol", "collab-messages");
      for (const message of messages) {
        // Arrows are relative to this task: out to the counterpart, or in from it.
        const outgoing = (call.direction === "child") === (message.direction === "to_child");
        const li = el("li", "collab-message " + message.purpose), head = el("div", "timeline-head");
        head.append(el("span", "", (outgoing ? "→ " : "← ") + purposeLabels[message.purpose]), el("time", "", dateText(message.createdAt)));
        li.append(head);
        for (const part of message.parts) {
          if (part.kind === "text") li.append(el("p", "collab-text", part.text));
          else if (part.kind === "data") { const box = el("details", "operation-json"); box.append(el("summary", "", "结构化数据"), el("pre", "", prettyJson(part.data))); li.append(box); }
          else li.append(refChip(part.revisionId, part.name, part.artifactKind, part.external));
        }
        ol.append(li);
      }
      group.append(ol); timeline.append(group);
    }
  }
  function copy(id: string, done: HTMLElement) {
    const clipboard = (globalThis as { navigator?: { clipboard?: { writeText(value: string): Promise<void> } } }).navigator?.clipboard;
    if (!clipboard) { done.textContent = id; return; }
    void clipboard.writeText(id).then(() => { done.textContent = "已复制"; }, () => { done.textContent = id; });
  }
  function renderArtifacts(source: CollabDetail) {
    list.replaceChildren(el("h4", "", "产物列表")); rows.clear();
    if (!source.artifacts.length) { list.append(note("这件任务还没有可读取的产物。")); return; }
    const byRevision = new Map(source.artifacts.map(item => [item.revisionId, item]));
    const link = (id: string, label: string): HTMLElement => byRevision.has(id) ? button(label + " " + short(id), () => reveal(id), "text-btn") : el("span", "hint", label + " " + short(id));
    const ul = el("ul", "collab-artifact-list");
    for (const item of source.artifacts) {
      const li = el("li", "collab-artifact"), head = el("div", "collab-artifact-head");
      li.dataset.revision = item.revisionId;
      head.append(el("strong", "", item.name), el("span", "badge", kindLabels[item.kind]), el("span", "badge", originLabels[item.origin]), el("span", item.state === "available" ? "badge good" : "badge wait", item.state === "available" ? "可用" : "已过期"));
      li.append(head, el("div", "collab-artifact-facts", `${item.mediaType} · ${size(item.sizeBytes)}`));
      const actions = el("div", "buttons"), copied = el("span", "hint");
      actions.append(el("code", "rev-short", short(item.revisionId)), button("复制版本", () => copy(item.revisionId, copied), "text-btn"), copied);
      if (item.supersedes) actions.append(link(item.supersedes, "替代"));
      if (item.derivedFrom) actions.append(link(item.derivedFrom, "派生自"));
      if (item.state === "available") {
        const download = el("a", "button small", "下载") as HTMLAnchorElement;
        download.setAttribute("href", options.downloadHref(item.revisionId)); download.setAttribute("download", ""); download.setAttribute("rel", "noopener");
        actions.append(download);
      }
      li.append(actions); ul.append(li); rows.set(item.revisionId, li);
    }
    list.append(ul);
  }
  function renderEvidence(source: CollabDetail) {
    proof.replaceChildren(el("h4", "", "报告证据"));
    if (!source.evidence.length) { proof.append(note("报告和产物文本里没有引用产物版本（revision_id=…）。")); return; }
    const ul = el("ul", "collab-evidence-list");
    for (const item of source.evidence) {
      const li = el("li", "collab-evidence-item");
      li.append(el("code", "rev-short", short(item.revisionId)), el("span", "", item.name ?? "（未知产物）"), el("span", item.available ? "badge good" : "badge wait", item.available ? "可用" : "不可访问"));
      if (item.available && rows.has(item.revisionId)) li.append(button("查看产物", () => reveal(item.revisionId), "text-btn"));
      ul.append(li);
    }
    proof.append(ul);
  }
  function render(source: CollabDetail) {
    detail = source;
    renderTree(source); renderArtifacts(source); renderTimeline(source); renderEvidence(source);
    if (pending !== null) reveal(pending);
  }
  async function refresh(): Promise<void> {
    if (busy || !options.alive()) return;
    busy = true;
    try {
      const raw = await load();
      if (!options.alive()) return;
      const next = collaborationDetail(raw), sig = JSON.stringify(next);
      // An unchanged answer is not re-rendered, so opened details and the reader's place survive polling.
      if (sig !== signature) { signature = sig; render(next); }
      status.textContent = follow ? "自动刷新中" : "";
    } catch { if (options.alive()) { status.textContent = "协作信息读取失败，请重试。"; follow = false; } }
    finally { busy = false; }
    if (follow && options.alive()) setTimeout(() => { if (follow && options.alive()) void refresh(); }, options.followMs ?? 3_000);
  }
  return {
    node,
    start() { if (started) return; started = true; status.textContent = "正在读取协作信息…"; void refresh(); },
    reveal(revisionId) { pending = revisionId; if (detail !== null) reveal(revisionId); },
  };
}
