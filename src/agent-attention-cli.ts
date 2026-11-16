// `voxloom agent attention get|set <agent> [--schedule ID] ...`: the pacing policy (通知节奏) through the same read/write core as the
// control tools (src/control/attention-tools.ts). The control database is the machine's own; this is the operator door, not an account's.
import { openScheduleDeliveryStore } from "./accounts/personal-tools/control-store.ts";
import type { AdminService } from "./admin/admin-service.ts";
import { openTenantRegistry } from "./admin/platform-health.ts";
import { AttentionToolError, ATTENTION_FIELDS, attentionView, describeAttentionField, parseAttentionChange, writeAttention, type AttentionChange, type AttentionField, type AttentionTarget, type AttentionView } from "./control/attention-tools.ts";
import { parseOptions, success, type CliResult } from "./cli-support.ts";
import type { VoxLoomPaths } from "./config/paths.ts";

const LOCAL_OWNER = "platform";

/** `30m`, `2h`, `1d` as a whole number of `unit`; anything finer than the unit, or not a duration, is an error naming the flag. */
export function parseDuration(raw: string, unit: "hours" | "minutes", flag: string): number {
  const match = /^([1-9][0-9]{0,5})([mhd])$/u.exec(raw.trim());
  if (match === null) throw new Error(`${flag} must be like 30m, 2h or 1d, or off`);
  const minutes = Number(match[1]) * (match[2] === "m" ? 1 : match[2] === "h" ? 60 : 1440);
  if (unit === "hours") { if (minutes % 60 !== 0) throw new Error(`${flag} must be a whole number of hours`); return minutes / 60; }
  return minutes;
}

export function parseQuietHours(raw: string): { start: string; end: string } | null {
  if (raw === "off") return null;
  const match = /^([0-2][0-9]:[0-5][0-9])-([0-2][0-9]:[0-5][0-9])$/u.exec(raw);
  if (match === null) throw new Error("--quiet-hours must be HH:MM-HH:MM or off");
  return { start: match[1]!, end: match[2]! };
}

function render(view: AttentionView): string {
  const where = view.scope === "schedule" ? `schedule ${view.scheduleId} of ${view.ref}` : view.ref;
  const names: Record<AttentionField, string> = { quietHours: "quiet hours", repeatSuppression: "repeat suppression", mergeWindow: "merge window" };
  return [`Pacing policy for ${where} (layer revision ${view.revision})`,
    ...ATTENTION_FIELDS.map(field => `  ${names[field].padEnd(19)} ${describeAttentionField(field, view.policy).padEnd(34)} [${view.sources[field]}]`)].join("\n");
}

export function agentAttentionCommand(admin: AdminService, paths: VoxLoomPaths, args: readonly string[], json: boolean, now: () => number = Date.now): CliResult {
  const action = args[0] ?? "";
  if (action !== "get" && action !== "set") throw new Error("usage: agent attention get|set <agent> [--schedule ID] [--quiet-hours HH:MM-HH:MM|off] [--timezone TZ] [--repeat-window DUR|off] [--merge-window DUR|off] [--inherit FIELD,...] [--reset] [--expected-revision N]");
  const agentArg = args[1] !== undefined && !args[1].startsWith("--") ? args[1] : undefined;
  const options = parseOptions(args.slice(agentArg === undefined ? 1 : 2), ["--agent", "--schedule", "--quiet-hours", "--timezone", "--repeat-window", "--merge-window", "--inherit", "--expected-revision"], ["--reset"]);
  const agent = agentArg ?? options.values.get("--agent")?.trim();
  const scheduleId = options.values.get("--schedule")?.trim();
  if ((agent === undefined || agent === "") && scheduleId === undefined) throw new Error("agent (or --schedule) is required");
  if (action === "get") for (const flag of ["--quiet-hours", "--timezone", "--repeat-window", "--merge-window", "--inherit", "--expected-revision"]) if (options.values.has(flag)) throw new Error(`${flag} is only for attention set`);
  const handle = openScheduleDeliveryStore(paths.root);
  try {
    const store = handle.store.attention();
    let target: AttentionTarget, timezone: string | undefined;
    if (scheduleId !== undefined) {
      const record = handle.store.find(scheduleId);
      if (record === null) throw new Error(`schedule ${scheduleId} not found`);
      if (agent !== undefined && agent !== "" && ![record.agentId, `${record.ownerAccountId}/${record.agentId}`].includes(agent)) throw new Error("the schedule does not belong to that Agent");
      target = { userId: record.userId, ownerAccountId: record.ownerAccountId, agentId: record.agentId, scheduleId };
      timezone = record.timezone;
    } else {
      const slash = agent!.indexOf("/");
      const ownerAccountId = slash > 0 ? agent!.slice(0, slash) : LOCAL_OWNER, agentId = slash > 0 ? agent!.slice(slash + 1) : agent!;
      if (ownerAccountId === LOCAL_OWNER) admin.agent(agentId);
      else {
        const opened = openTenantRegistry(paths, ownerAccountId);
        try { if (opened.registry === null || !opened.registry.listAgents().some(item => item.agentId === agentId)) throw new Error(`Agent ${agent} not found`); } finally { opened.registry?.close(); }
      }
      target = { userId: ownerAccountId, ownerAccountId, agentId };
    }
    if (action === "get") {
      const view = attentionView(store, target, timezone);
      return json ? success(view, true) : success(render(view), false);
    }
    const input: Record<string, unknown> = {};
    const current = attentionView(store, target, timezone);
    const quiet = options.values.get("--quiet-hours"), zone = options.values.get("--timezone");
    if (quiet !== undefined) {
      const window = parseQuietHours(quiet);
      if (window === null && zone !== undefined) throw new Error("--timezone needs quiet hours, not off");
      input.quietHours = window === null ? null : { ...window, ...(zone === undefined ? {} : { timezone: zone }) };
    } else if (zone !== undefined) {
      const base = current.layers[target.scheduleId === undefined ? "agent" : "schedule"]?.settings?.quietHours ?? current.policy.quietHours;
      if (base === null || base === undefined) throw new Error("--timezone needs quiet hours: pass --quiet-hours too");
      const { start, end } = base as { start: string; end: string };
      input.quietHours = { start, end, timezone: zone };
    }
    const repeat = options.values.get("--repeat-window"), merge = options.values.get("--merge-window");
    if (repeat !== undefined) input.repeatSuppression = repeat === "off" ? { enabled: false, windowHours: current.policy.repeatSuppression.windowHours } : { enabled: true, windowHours: parseDuration(repeat, "hours", "--repeat-window") };
    if (merge !== undefined) input.mergeWindow = merge === "off" ? { enabled: false, windowMinutes: current.policy.mergeWindow.windowMinutes } : { enabled: true, windowMinutes: parseDuration(merge, "minutes", "--merge-window") };
    const inherit = options.flags.has("--reset") ? [...ATTENTION_FIELDS] : (options.values.get("--inherit")?.split(",").map(item => item.trim()).filter(Boolean) ?? []);
    if (inherit.length > 0) input.inherit = inherit;
    const expectedRaw = options.values.get("--expected-revision");
    if (expectedRaw !== undefined && !/^\d+$/u.test(expectedRaw)) throw new Error("--expected-revision must be a non-negative integer");
    let change: AttentionChange;
    try { change = parseAttentionChange(input); } catch (error) { throw error instanceof AttentionToolError ? new Error(error.message) : error; }
    try {
      const done = writeAttention(store, target, change, expectedRaw === undefined ? undefined : Number(expectedRaw), now(), timezone);
      if (json) return success({ written: done.changed, view: done.view, changes: done.changes }, true);
      return success([done.changed ? "Pacing policy updated." : "No change; nothing was written.", ...done.changes.map(row => `  ${row.label}: ${row.before} -> ${row.after}`), render(done.view)].join("\n"), false);
    } catch (error) { throw error instanceof AttentionToolError ? new Error(`${error.code}: ${error.message}`) : error; }
  } finally { handle.close(); }
}
