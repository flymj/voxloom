import type { LocaleKey } from "@/lib/i18n";
import type { WorkbenchActivityCall } from "../transport/types.ts";

export const ACTIVITY_POLL_MS = 5000;

export type CallState = WorkbenchActivityCall["state"];

export const CALL_STATE_KEYS: Readonly<Record<CallState, LocaleKey>> = {
  submitted: "wb.activity.state.submitted",
  running: "wb.activity.state.running",
  input_required: "wb.activity.state.input_required",
  auth_required: "wb.activity.state.auth_required",
  completed: "wb.activity.state.completed",
  failed: "wb.activity.state.failed",
  cancelled: "wb.activity.state.cancelled",
  unknown: "wb.activity.state.unknown",
};

const OPEN: readonly CallState[] = ["submitted", "running", "input_required", "auth_required"];

/** Not settled: the call may still change, so the list is read again. */
export function callIsOpen(call: Pick<WorkbenchActivityCall, "state">): boolean {
  return OPEN.includes(call.state);
}

/** The helper is working right now (the working indicator shows). */
export function callIsWorking(call: Pick<WorkbenchActivityCall, "state">): boolean {
  return call.state === "submitted" || call.state === "running";
}

export function validCall(value: unknown): value is WorkbenchActivityCall {
  const call = value as Partial<WorkbenchActivityCall> | null;
  return typeof call === "object" && call !== null && typeof call.callId === "string" && typeof call.taskId === "string"
    && typeof call.targetName === "string" && typeof call.state === "string" && call.state in CALL_STATE_KEYS
    && typeof call.startedAt === "number" && typeof call.brief === "string";
}

export function sortCalls(calls: readonly WorkbenchActivityCall[]): WorkbenchActivityCall[] {
  return [...calls].sort((a, b) => a.startedAt - b.startedAt || a.callId.localeCompare(b.callId));
}

export function mergeCall(calls: readonly WorkbenchActivityCall[], call: WorkbenchActivityCall): WorkbenchActivityCall[] {
  return calls.some((item) => item.callId === call.callId) ? calls.map((item) => (item.callId === call.callId ? call : item)) : sortCalls([...calls, call]);
}

export interface ActivityGroup {
  taskId: string;
  calls: WorkbenchActivityCall[];
  startedAt: number;
}

/** Calls grouped by the lead's task, groups and the calls inside them in the order they started. */
export function groupCalls(calls: readonly WorkbenchActivityCall[]): ActivityGroup[] {
  const groups = new Map<string, ActivityGroup>();
  for (const call of sortCalls(calls)) {
    const held = groups.get(call.taskId);
    if (held) held.calls.push(call);
    else groups.set(call.taskId, { taskId: call.taskId, calls: [call], startedAt: call.startedAt });
  }
  return [...groups.values()];
}
