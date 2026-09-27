import { inProcess } from "@aerie/agent-core";
import { ZodError } from "zod";
import { RobotPushRefusal } from "../notify/robot-push-broker.ts";
import { RoutineBroker } from "./routine-broker.ts";
import { RoutineServiceError } from "./routine-service.ts";

export const ROUTINE_PROVIDER_ID = "voxloom.routines";
export const ROUTINE_NAMESPACE = "schedule";
export const ROUTINE_PROVIDER_REVISION = "1";
export const ROUTINE_OPERATIONS: readonly string[] = Object.freeze(["list", "create", "update", "pause", "resume", "delete", "run_now", "history"]);
const delivery = {
  type: "object", properties: { kind: { type: "string", enum: ["conversation", "robot"] }, robot: { type: "string", description: "Bound robot name, alias or ID, required for kind robot." } }, required: ["kind"], additionalProperties: false,
};
const taskFields = {
  displayName: { type: "string", minLength: 1, maxLength: 120 }, message: { type: "string", minLength: 1, maxLength: 4000, description: "Complete read-only Agent task." },
  schedule: { type: "object", properties: {
    kind: { type: "string", enum: ["once", "interval", "daily", "weekly"] },
    at: { type: "string", description: "Exact ISO instant or local YYYY-MM-DDTHH:mm for once." },
    timezone: { type: "string", description: "IANA timezone, defaults to Asia/Shanghai." },
    everySeconds: { type: "integer", minimum: 60 }, startAt: { type: "string" },
    time: { type: "string", pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$" },
    daysOfWeek: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 }, minItems: 1, maxItems: 7, uniqueItems: true },
  }, required: ["kind"], additionalProperties: false }, delivery,
};
const identity = { routineId: { type: "string", minLength: 1 }, expectedRevision: { type: "integer", minimum: 1 } };
const pageProperties = { limit: { type: "integer", minimum: 1, maximum: 20, default: 10 }, offset: { type: "integer", minimum: 0, maximum: 1_000_000, default: 0 } };

export function createRoutineProvider(broker: RoutineBroker): inProcess.HostCapabilityProvider {
  return {
    provider_id: ROUTINE_PROVIDER_ID, revision: ROUTINE_PROVIDER_REVISION, namespace: ROUTINE_NAMESPACE,
    operations: {
      list: { description: "Page this requester’s routine metadata (full tasks omitted) and allowed targets. Follow nextOffset and nextTargetOffset until null; now is authoritative host time.", parameters: { type: "object", properties: { ...pageProperties, targetOffset: { type: "integer", minimum: 0, maximum: 1_000_000, default: 0 } }, additionalProperties: false } },
      create: { description: "Propose a read-only scheduled task. Always requires human confirmation of time, full task and destination; never guess ambiguous times.", parameters: { type: "object", properties: taskFields, required: ["displayName", "message", "schedule"], additionalProperties: false } },
      update: { description: "Propose changes to an owned routine; the complete merged task requires confirmation.", parameters: { type: "object", properties: { ...identity, patch: { type: "object", properties: taskFields, additionalProperties: false } }, required: ["routineId", "expectedRevision", "patch"], additionalProperties: false } },
      ...Object.fromEntries(["pause", "resume", "delete", "run_now"].map(operation => [operation, {
        description: `Request ${operation} for an owned routine, subject to human confirmation.`, parameters: { type: "object", properties: identity, required: ["routineId", "expectedRevision"], additionalProperties: false },
      }])),
      history: { description: "Page owned job summaries using nextOffset. With jobId, page the fully public-sanitized result by Unicode character offset using nextResultOffset; message/error previews carry truncation flags, not full content.", parameters: { type: "object", properties: {
        routineId: { type: "string" }, jobId: { type: "string" }, ...pageProperties,
        resultOffset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 },
        resultLimit: { type: "integer", minimum: 1, maximum: 4000, default: 4000 },
      }, required: ["routineId"], additionalProperties: false } },
    },
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw new inProcess.HostCapabilityError("schedule_cancelled", "The run was cancelled.");
      try {
        return broker.invoke({ subject_id: context.subject_id, run_id: context.run_id, client_request_id: context.client_request_id, origin_client_request_id: context.origin_client_request_id || context.client_request_id, call_id: context.call_id }, operation, args);
      } catch (error) {
        if (error instanceof RoutineServiceError || error instanceof RobotPushRefusal) throw new inProcess.HostCapabilityError(error.code, error.message);
        if (error instanceof ZodError) throw new inProcess.HostCapabilityError("schedule_invalid_arguments", "Invalid routine arguments; specify an exact time, a complete task and an allowed target.");
        throw new inProcess.HostCapabilityError("schedule_request_failed", "Cannot prepare this routine; check the exact schedule, ownership and target.");
      }
    },
  };
}
