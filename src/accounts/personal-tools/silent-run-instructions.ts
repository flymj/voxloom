import type { LoopStore } from "../../loops/store.ts";
import type { ScheduleOrigin } from "./schedule-conversation.ts";
import type { PersonalScheduleStore } from "./schedule-store.ts";
import { isSilentResult, previousDeliveryBlock, silenceInstruction } from "./run-outcome-kind.ts";

/** How many earlier delivered occurrences are tried before giving up on finding a readable result. */
const LOOKBACK = 5;

export interface SilentRunPorts {
  schedule: ScheduleOrigin | undefined;
  watch?: unknown;
  requestId: string;
  loops: Pick<LoopStore, "byCycleRequest">;
  schedules: Pick<PersonalScheduleStore, "occurrence" | "get" | "deliveredBefore">;
  /** The final answer of a task that ended `completed`; null for anything else. */
  completedText(requestId: string): string | null;
}

/** Host instructions of silence-capable runs: the sentinel rule, and for a recurring schedule what was last delivered. Never throws. */
export function silentRunInstructions(ports: SilentRunPorts): string[] {
  const out: string[] = [];
  let loopCycle = false;
  try { loopCycle = ports.schedule === undefined && ports.watch === undefined && ports.loops.byCycleRequest(ports.requestId) !== null; } catch { /* not a loop cycle */ }
  const rule = silenceInstruction({ schedule: ports.schedule, watch: ports.watch, loopCycle });
  if (rule !== null) out.push(rule);
  if (ports.schedule !== undefined) {
    try {
      const { scheduleId, scheduledFor, userId } = ports.schedule;
      const now = ports.schedules.occurrence(scheduleId, scheduledFor);
      const schedule = now?.schedule ?? ports.schedules.get(userId, scheduleId);
      if (now !== null && schedule !== null && schedule.schedule.kind !== "once") {
        for (const prior of ports.schedules.deliveredBefore(scheduleId, scheduledFor, LOOKBACK)) {
          const text = prior.requestId === null ? null : ports.completedText(prior.requestId);
          if (text === null || text.trim() === "" || isSilentResult(text)) continue;
          const block = previousDeliveryBlock({ at: prior.scheduledFor, text, destination: prior.destination, executionSource: prior.executionSource },
            { destination: now.destination, executionSource: now.executionSource, timezone: schedule.timezone, recurring: true });
          // The most recent delivered result decides: an older one under a different destination must not stand in for it.
          if (block !== null) out.push(block);
          break;
        }
      }
    } catch { /* the block is a convenience; the run goes without it */ }
  }
  return out;
}
