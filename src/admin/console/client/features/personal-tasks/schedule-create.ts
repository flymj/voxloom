import { el, button, note } from "../../ui/dom.ts";
import { newCommandId } from "../../core/command-id.ts";
import type { FeatureContext } from "../types.ts";
import type { HomeAgent } from "../home/model.ts";
import { record, uuid } from "../personal-account/metadata.ts";
import { scheduleRecord, type ScheduleItem } from "./schedules.ts";

/** A private draft: no live schedule exists until the owner presses Create. */
export function scheduleCreateForm(ctx: FeatureContext, agents: HomeAgent[], callbacks: {
  current(): boolean; saved(item: ScheduleItem): Promise<void>; cancel(): void;
}) {
  const node = el("section", "vt-schedule-detail vt-schedule-create"), error = note("", "hint error");
  const labels = new Map<HTMLElement, HTMLElement>();
  const field = <T extends HTMLElement>(label: string, input: T) => { const box = el("div", "field"), caption = el("label", "field-label", label); caption.htmlFor = input.id; box.append(caption, input); node.append(box); labels.set(input, box); return input; };
  const select = (id: string, options: Array<[string, string]>) => {
    const input = el("select"); input.id = id;
    for (const [value, label] of options) { const option = el("option", "", label); option.value = value; input.append(option); }
    input.value = options[0]?.[0] ?? ""; return input;
  };
  const input = (id: string, type: string, value: string) => { const node = el("input"); node.id = id; node.type = type; node.value = value; return node; };
  node.append(el("h2", "", "新建定时任务"));
  const agent = field("执行助手", select("schedule-agent", agents.map(a => [a.key, a.name])));
  const message = el("textarea"); message.id = "schedule-message"; message.rows = 10; message.maxLength = 8192;
  field("完整提示词", message);
  const kind = field("重复规则", select("schedule-kind", [["daily", "每天"], ["once", "单次"], ["weekly", "每周"], ["interval", "固定间隔"]]));
  const zone = field("时区", input("schedule-zone", "text", "Asia/Shanghai"));
  const time = field("执行时间", input("schedule-time", "time", "09:00"));
  const at = field("首次执行日期和时间", input("schedule-at", "datetime-local", ""));
  const days = field("星期", select("schedule-day", [["1", "周一"], ["2", "周二"], ["3", "周三"], ["4", "周四"], ["5", "周五"], ["6", "周六"], ["0", "周日"]]));
  const interval = field("间隔（分钟，至少 15 分钟）", input("schedule-interval", "number", "60")); interval.min = "15";
  node.append(note("日期和时间按所选时区解释。执行结果保存在「我的任务」。"));
  const fields = [agent, message, kind, zone, time, at, days, interval];
  let busy = false, touched = false, command: {signature: string; key: string} | null = null;
  const sync = () => {
    for (const control of fields) control.disabled = busy;
    labels.get(time)!.hidden = kind.value === "once" || kind.value === "interval";
    labels.get(at)!.hidden = kind.value !== "once";
    labels.get(days)!.hidden = kind.value !== "weekly";
    labels.get(interval)!.hidden = kind.value !== "interval";
    save.disabled = busy || !agents.length; cancel.disabled = busy;
  };
  const save = button("创建定时任务", () => { void submit(); }, "button primary");
  const cancel = button("取消创建", callbacks.cancel);
  node.append(error, save, cancel);
  for (const control of fields) { control.addEventListener("input", () => { touched = true; }); control.addEventListener("change", () => { touched = true; sync(); }); }
  async function submit() {
    if (!callbacks.current() || busy) return;
    const selected = agents.find(a => a.key === agent.value);
    if (!selected || !message.value.trim() || !message.value.isWellFormed() || message.value.length > 8192 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(message.value)) { error.textContent = "请选择助手并填写完整提示词（最多 8192 字符）。"; return; }
    try { new Intl.DateTimeFormat("en", {timeZone:zone.value}); } catch { error.textContent = "请输入有效时区，例如 Asia/Shanghai。"; return; }
    // The server owns timezone-aware instant validation; this check catches clearly expired local dates too.
    if (kind.value === "once" && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(at.value) || Date.parse(at.value + "Z") < Date.now() - 14 * 3_600_000)) { error.textContent = "请选择未来的执行时间。"; return; }
    if ((kind.value === "daily" || kind.value === "weekly") && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time.value)) { error.textContent = "请输入有效执行时间。"; return; }
    const minutes = Number(interval.value);
    if (kind.value === "interval" && (!Number.isInteger(minutes) || minutes < 15 || minutes > 525600)) { error.textContent = "间隔必须是 15 至 525600 分钟的整数。"; return; }
    const schedule = kind.value === "once" ? {kind:"once",at:at.value,timezone:zone.value}
      : kind.value === "interval" ? {kind:"interval",everySeconds:minutes * 60,timezone:zone.value}
      : kind.value === "weekly" ? {kind:"weekly",time:time.value,daysOfWeek:[Number(days.value)],timezone:zone.value}
      : {kind:"daily",time:time.value,timezone:zone.value};
    const body = {agent:{ownerAccountId:selected.ownerAccountId,agentId:selected.agentId,revision:selected.revision}, message:message.value, schedule};
    const signature = JSON.stringify(body);
    if (!command || command.signature !== signature) command = {signature,key:newCommandId()};
    busy = true; error.textContent = "正在创建…"; sync();
    try {
      const value = await ctx.request("/api/auth/v1/personal-schedules", {method:"POST",body:{...body,idempotencyKey:command.key}});
      const item = scheduleRecord(value, uuid(record(value).scheduleId));
      if (!callbacks.current()) return;
      busy = false; touched = false;
      await callbacks.saved(item);
    } catch { if (callbacks.current()) error.textContent = "创建未成功，请检查时间和助手权限后重试。草稿已保留。"; }
    finally { busy = false; if (callbacks.current()) sync(); }
  }
  sync();
  return {node, isDirty:() => touched, isBusy:() => busy};
}
