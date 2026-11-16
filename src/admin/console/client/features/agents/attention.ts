import { button, el, input, note } from "../../ui/dom.ts";
import { describeError } from "../../ui/index.ts";

/** 通知节奏: the pacing policy of proactive schedule notifications (server: src/control/attention-tools.ts, GET/PUT .../attention). */
export interface AttentionPolicy {
  quietHours: { start: string; end: string; timezone?: string } | null;
  repeatSuppression: { enabled: boolean; windowHours: number };
  mergeWindow: { enabled: boolean; windowMinutes: number };
}
export type AttentionField = "quietHours" | "repeatSuppression" | "mergeWindow";
export type AttentionSource = "default" | "agent" | "schedule";
export interface AttentionView { scope: "agent" | "schedule"; revision: number; policy: AttentionPolicy; sources: Record<AttentionField, AttentionSource>; scheduleTimezone: string | null }
export interface AttentionContext { request(path: string, options?: { method?: string; body?: unknown }): Promise<unknown>; guard(): void; isCurrent(): boolean }

const FIELDS: AttentionField[] = ["quietHours", "repeatSuppression", "mergeWindow"];
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const clock = (value: unknown): string => { if (typeof value !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(value)) throw new Error("attention_invalid"); return value; };
const count = (value: unknown, min: number, max: number): number => { if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error("attention_invalid"); return value as number; };

export function parseAttention(payload: unknown): AttentionView {
  if (!object(payload) || !object(payload.policy) || !object(payload.sources)) throw new Error("attention_invalid");
  const p = payload.policy, quiet = p.quietHours, repeat = p.repeatSuppression, merge = p.mergeWindow;
  if (!object(repeat) || !object(merge) || typeof repeat.enabled !== "boolean" || typeof merge.enabled !== "boolean") throw new Error("attention_invalid");
  let quietHours: AttentionPolicy["quietHours"] = null;
  if (quiet !== null) {
    if (!object(quiet)) throw new Error("attention_invalid");
    quietHours = { start: clock(quiet.start), end: clock(quiet.end), ...(typeof quiet.timezone === "string" && quiet.timezone !== "" ? { timezone: quiet.timezone } : {}) };
  }
  const sources = Object.fromEntries(FIELDS.map(field => {
    const source = (payload.sources as Record<string, unknown>)[field];
    if (source !== "default" && source !== "agent" && source !== "schedule") throw new Error("attention_invalid");
    return [field, source];
  })) as Record<AttentionField, AttentionSource>;
  if (payload.scope !== "agent" && payload.scope !== "schedule") throw new Error("attention_invalid");
  return { scope: payload.scope, revision: count(payload.revision, 0, Number.MAX_SAFE_INTEGER), sources, scheduleTimezone: typeof payload.scheduleTimezone === "string" ? payload.scheduleTimezone : null,
    policy: { quietHours, repeatSuppression: { enabled: repeat.enabled, windowHours: count(repeat.windowHours, 1, 168) }, mergeWindow: { enabled: merge.enabled, windowMinutes: count(merge.windowMinutes, 1, 120) } } };
}

export interface AttentionDraft { quiet: boolean; start: string; end: string; timezone: string; repeat: boolean; repeatHours: string; merge: boolean; mergeMinutes: string }
export function attentionDraft(policy: AttentionPolicy): AttentionDraft {
  return { quiet: policy.quietHours !== null, start: policy.quietHours?.start ?? "22:00", end: policy.quietHours?.end ?? "07:00", timezone: policy.quietHours?.timezone ?? "",
    repeat: policy.repeatSuppression.enabled, repeatHours: String(policy.repeatSuppression.windowHours), merge: policy.mergeWindow.enabled, mergeMinutes: String(policy.mergeWindow.windowMinutes) };
}

/** The fields that differ from what is in force, as the PUT body; null (with a reason) when the draft is invalid, and an empty body when nothing differs. */
export function attentionChange(view: AttentionView, draft: AttentionDraft): { body: Record<string, unknown> } | { error: string } {
  const body: Record<string, unknown> = { expectedRevision: view.revision };
  const was = attentionDraft(view.policy);
  if (draft.quiet !== was.quiet || (draft.quiet && (draft.start !== was.start || draft.end !== was.end || draft.timezone.trim() !== was.timezone))) {
    if (!draft.quiet) body.quietHours = null;
    else {
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(draft.start) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(draft.end)) return { error: "请填写有效的开始和结束时间。" };
      if (draft.start === draft.end) return { error: "开始和结束时间不能相同。" };
      const timezone = draft.timezone.trim();
      body.quietHours = { start: draft.start, end: draft.end, ...(timezone === "" ? {} : { timezone }) };
    }
  }
  if (draft.repeat !== was.repeat || (draft.repeat && draft.repeatHours !== was.repeatHours)) {
    const hours = Number(draft.repeatHours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 168) return { error: "重复内容抑制的时长需要是 1 到 168 小时的整数。" };
    body.repeatSuppression = { enabled: draft.repeat, windowHours: draft.repeat ? hours : view.policy.repeatSuppression.windowHours };
  }
  if (draft.merge !== was.merge || (draft.merge && draft.mergeMinutes !== was.mergeMinutes)) {
    const minutes = Number(draft.mergeMinutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) return { error: "合并窗口需要是 1 到 120 分钟的整数。" };
    body.mergeWindow = { enabled: draft.merge, windowMinutes: draft.merge ? minutes : view.policy.mergeWindow.windowMinutes };
  }
  return { body };
}

const SOURCE_TEXT: Record<AttentionSource, string> = { default: "默认", agent: "Agent 设置", schedule: "本定时任务" };
export const attentionLine = (field: AttentionField, policy: AttentionPolicy): string => field === "quietHours"
  ? (policy.quietHours === null ? "关闭" : `${policy.quietHours.start}–${policy.quietHours.end}（${policy.quietHours.timezone ?? "定时任务所在时区"}）`)
  : field === "repeatSuppression" ? (policy.repeatSuppression.enabled ? `开启，${policy.repeatSuppression.windowHours} 小时内相同内容不重复发送` : "关闭")
  : (policy.mergeWindow.enabled ? `开启，${policy.mergeWindow.windowMinutes} 分钟内同时就绪的结果合并成一条` : "关闭");
const LABEL: Record<AttentionField, string> = { quietHours: "免打扰时段", repeatSuppression: "重复内容抑制", mergeWindow: "合并窗口" };

export interface AttentionPanel { node: HTMLElement; load(): Promise<void> }
/** `path` is `/api/auth/v1/agents/:id/attention` or `/api/auth/v1/personal-schedules/:id/attention`; both read with GET and change with PUT. */
export function createAttentionPanel(ctx: AttentionContext, path: string, kind: "agent" | "schedule"): AttentionPanel {
  const node = el("div", "va-attention"), body = el("div"), message = el("p", "message"); message.setAttribute("role", "status"); message.setAttribute("aria-live", "polite");
  node.append(body, message);
  let view: AttentionView | null = null, busy = false;
  const inherit = kind === "schedule" ? "跟随 Agent 设置" : "恢复默认";
  const alive = (): boolean => node.isConnected !== false && ctx.isCurrent();

  function paint() {
    if (view === null) return;
    const current = view;
    body.replaceChildren();
    for (const field of FIELDS) {
      const row = el("p", "va-attention-row"); row.append(el("strong", "", LABEL[field] + "："), el("span", "", attentionLine(field, current.policy) + " "), el("span", "muted", "（来源：" + SOURCE_TEXT[current.sources[field]] + "）"));
      body.append(row);
    }
    const draft = attentionDraft(current.policy);
    const quiet = input("attention-quiet", "", "checkbox"); quiet.checked = draft.quiet;
    const start = input("attention-start", draft.start, "time"), end = input("attention-end", draft.end, "time");
    const zone = input("attention-zone", draft.timezone); zone.placeholder = current.scheduleTimezone ?? "留空：按各定时任务所在时区";
    const repeat = input("attention-repeat", "", "checkbox"); repeat.checked = draft.repeat;
    const hours = input("attention-hours", draft.repeatHours, "number"); hours.min = "1"; hours.max = "168";
    const merge = input("attention-merge", "", "checkbox"); merge.checked = draft.merge;
    const minutes = input("attention-minutes", draft.mergeMinutes, "number"); minutes.min = "1"; minutes.max = "120";
    const row = (...nodes: Array<HTMLElement | string>) => { const line = el("div", "va-attention-form"); line.append(...nodes.map(item => typeof item === "string" ? el("span", "", item) : item)); return line; };
    const label = (control: HTMLInputElement, text: string) => { const wrap = el("label", "check-row"); wrap.append(control, el("span", "", text)); return wrap; };
    const form = el("div", "va-attention-fields");
    form.append(row(label(quiet, "免打扰时段"), start, "至", end, zone), row(label(repeat, "重复内容抑制"), hours, "小时"), row(label(merge, "合并窗口"), minutes, "分钟"));
    const save = button("保存", () => { void write(() => {
      const change = attentionChange(current, { quiet: quiet.checked, start: start.value, end: end.value, timezone: zone.value, repeat: repeat.checked, repeatHours: hours.value, merge: merge.checked, mergeMinutes: minutes.value });
      if ("error" in change) { message.textContent = change.error; return null; }
      if (Object.keys(change.body).length === 1) { message.textContent = "没有改动。"; return null; }
      return change.body;
    }, "已保存。"); });
    const reset = button(inherit, () => { void write(() => ({ expectedRevision: current.revision, inherit: [...FIELDS] }), "已恢复。"); }, "button text");
    body.append(form, el("div", "va-attention-actions"));
    body.lastElementChild!.append(save, reset);
    body.append(note("只影响定时任务的主动通知：到点后免打扰时段内的通知会等到时段结束再发；相同内容在时长内不重复发送；同时就绪的结果合并成一条。需要你决定、失败或不确定的结果，以及你主动要求的任务，不受影响。"));
  }
  async function write(build: () => Record<string, unknown> | null, done: string) {
    if (busy || view === null || !alive()) return;
    const bodyValue = build();
    if (bodyValue === null) return;
    busy = true; message.textContent = "正在保存…";
    try {
      ctx.guard(); const saved = parseAttention(await ctx.request(path, { method: "PUT", body: bodyValue })); ctx.guard();
      if (!alive()) return;
      view = saved; message.textContent = done; paint();
    } catch (error) {
      if (!alive()) return;
      const conflict = object(error) && error.status === 409;
      message.textContent = conflict ? "设置已被其他操作修改，已重新读取最新值，请再试一次。" : "保存未成功：" + describeError(error).message;
      if (conflict) { busy = false; await load(); }
    } finally { busy = false; }
  }
  async function load() {
    body.replaceChildren(note("正在读取通知节奏…"));
    try {
      ctx.guard(); const next = parseAttention(await ctx.request(path)); ctx.guard();
      if (!alive()) return;
      view = next; paint();
    } catch { if (alive()) body.replaceChildren(note("通知节奏读取失败，稍后重试。"), button("重新读取", () => { void load(); }, "button text")); }
  }
  return { node, load };
}
