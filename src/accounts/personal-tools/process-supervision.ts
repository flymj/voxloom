import type { agentRun } from "@aerie/agent-core";
import { PROCESS_BOOTSTRAP_ROLE, PROCESS_GUARDIAN_ROLE } from "@aerie/agent-core/process-supervision";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BUILD_INFO } from "../../build-info.ts";

/** Fixed parent-only composition. This single-process attestation depends on the
 * mandatory readiness gate's independent deny-fork proof; it supplies no isolation.
 * There are no caller-selected roles, entry paths, grace or startup extensions. */
export function personalParentSupervision(deadlineAt: number): NonNullable<agentRun.StartManagedProcessOptions["parent_supervision"]> {
  const executable = realpathSync(process.execPath);
  let invocation: string[];
  if (BUILD_INFO.binaryMode === "compiled") invocation = [executable];
  else if (BUILD_INFO.binaryMode === "source") {
    invocation = [executable, realpathSync(fileURLToPath(new URL("../../main.ts", import.meta.url)))];
  } else throw new Error("PERSONAL_PROCESS_SUPERVISION_UNAVAILABLE");
  return {
    bootstrapInvocation: [...invocation, PROCESS_BOOTSTRAP_ROLE],
    guardianInvocation: [...invocation, PROCESS_GUARDIAN_ROLE],
    deadline_at_ms: deadlineAt,
    grace_ms: 300,
    startup_timeout_ms: 5000,
    single_process: true,
  };
}
