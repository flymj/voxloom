import { inProcess } from "@aerie/agent-core";
import {
  MACHINE_ERROR_CODES, machineInvocationSchema, machineResultSchema,
  type MachineErrorCode, type MachineOperation,
} from "../accounts/machine-protocol.ts";

export const MACHINE_PROVIDER_ID = "voxloom.machines";
export const MACHINE_INSTRUCTION = "For configured remote machines use machines.list then machines.exec; these reuse your saved passwordless connection. Each machine's timeoutMs is its saved per-command limit; a requested exec timeout can only narrow that limit and any task deadline. For longer work, use short commands and bounded polling, preserve partial output, and continue collecting and verifying results after a recoverable timeout. timedOut=true means this command reached a time limit; it does not establish SSH authentication or network failure. Do not use bare local ssh or ask for sudo/additional keys.";
export const HOST_ENV_MACHINE_INSTRUCTION = "In host-env mode, you may directly run local ssh / scp / rsync via run_command to access and work on any reachable remote machine (reusing the user's ~/.ssh/config, SSH_AUTH_SOCK, and passwordless keys) — remote machines do NOT need to be pre-configured in VoxLoom or Flybots; if SSH can reach it, you can use it. For machines that are also saved as managed targets, machines.list then machines.exec is additionally available (each target's timeoutMs caps per-command time; timedOut=true means a time limit, not SSH auth or network failure). Never ask for passwords or private keys in chat.";

const messages: Record<MachineErrorCode, string> = {
  machine_invalid_input: "The machine operation has invalid arguments.",
  machine_target_unknown: "The targetId was not found. Call machines.list and use its exact targetId and configVersion, not the display name. No SSH connection was attempted.",
  machine_offline: "That computer is not connected to the main computer right now, so nothing ran on it. Tell the person; it can be used again once Flybots is open and online there.",
  machine_unavailable: "Configured remote machines are unavailable for this run.",
  machine_config_changed: "The saved machine configuration changed. Use machines.list again before executing.",
  machine_credentials_unavailable: "The saved passwordless machine connection is unavailable.",
  machine_busy: "The remote machine is busy. Try again later.",
  machine_cancelled: "The remote machine operation was cancelled.",
  machine_timed_out: "The remote machine operation exceeded its deadline.",
  machine_execution_failed: "The remote machine operation failed.",
  machine_file_not_found: "The file to copy, or the folder it should go into, does not exist on that computer. Nothing was written.",
  machine_file_exists: "There is already a file at the destination. Nothing was written; pass overwrite: true only when the person wants it replaced.",
  machine_file_unusable: "That path cannot be copied: only regular files the person can read, up to 4 GiB, into a folder they can write to. Pack a folder into an archive first.",
  machine_file_changed: "The file changed while it was being copied. Nothing was written; try again.",
};
function refusal(code: MachineErrorCode): inProcess.HostCapabilityError {
  return new inProcess.HostCapabilityError(code, messages[code]);
}

export interface MachineCapabilityRun {
  runRef: string;
  personal: unknown | null;
  machinesEnabled: boolean;
  deadlineAt: number | null;
  final: boolean;
  cancelled: boolean;
  machineBinding: inProcess.HostCapabilityBinding | null;
}
export interface MachineCapabilityOptions {
  runForClientRequestId(id: string): MachineCapabilityRun | undefined;
  invoke(runRef: string, operation: MachineOperation, args: Record<string, unknown>, context: {
    signal: AbortSignal; deadlineAt: number | null;
  }): Promise<Record<string, unknown>>;
}
export function machineBindingForDispatch(input: {
  enabled: boolean; personal: unknown | null; clientRequestId: string; instructionRevision: number;
}): inProcess.HostCapabilityBinding | null {
  if (!input.enabled || input.personal === null || !Number.isSafeInteger(input.instructionRevision) || input.instructionRevision < 1) return null;
  return {
    schema_version: "flyclaw.runtime.host-capability-binding.v1",
    subject_id: `voxloom.personal:${input.clientRequestId}`, subject_revision: input.instructionRevision,
    grants: [{ provider_id: MACHINE_PROVIDER_ID, operations: ["list", "exec", "copy"] }],
  };
}

export function createMachineCapabilityProvider(options: MachineCapabilityOptions): inProcess.HostCapabilityProvider {
  return {
    provider_id: MACHINE_PROVIDER_ID, revision: "1", namespace: "machines",
    operations: {
      list: {
        description: "List your configured remote machines, current configuration versions and saved per-command timeoutMs limits. Uses saved passwordless connections.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
      exec: {
        description: "Execute a command on a configured remote machine using its saved passwordless connection. Choose targetId and configVersion from machines.list. timeoutMs can only narrow the saved per-command limit and any task deadline. A timedOut result retains partial output; recover with shorter commands or bounded polling and collect the results. It does not by itself mean SSH authentication or network failure.",
        parameters: {
          type: "object", additionalProperties: false,
          properties: {
            targetId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
            configVersion: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            command: { type: "string", minLength: 1, maxLength: 16_384, pattern: "^[^\\u0000]*\\S[^\\u0000]*$" },
            timeoutMs: { type: "integer", minimum: 1, maximum: 3_600_000 },
          },
          required: ["targetId", "configVersion", "command"],
        },
      },
      copy: {
        description: "Copy one file between two of the person's own computers (targetIds that start with \"pc-\" in machines.list, or \"main\" for the computer you run on when machines.list or your instructions say so). The content goes straight across, any type and up to 4 GiB; it does not pass through this conversation. Paths are absolute or start with ~/; a toPath that is a folder keeps the file's name. An existing file is only replaced with overwrite: true. The answer's path, bytes and sha256 are what was written.",
        parameters: {
          type: "object", additionalProperties: false,
          properties: {
            fromTargetId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
            fromPath: { type: "string", minLength: 1, maxLength: 4_096 },
            toTargetId: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
            toPath: { type: "string", minLength: 1, maxLength: 4_096 },
            overwrite: { type: "boolean" },
          },
          required: ["fromTargetId", "fromPath", "toTargetId", "toPath"],
        },
      },
    },
    async invoke(context, operation, args) {
      if (context.signal.aborted) throw refusal("machine_cancelled");
      const current = options.runForClientRequestId(context.client_request_id);
      const originId = context.origin_client_request_id || context.client_request_id;
      const origin = options.runForClientRequestId(originId);
      const record = origin ?? current;
      if (!record || !origin || (current !== undefined && current !== origin) || context.provider_id !== MACHINE_PROVIDER_ID ||
        record.personal === null || !record.machinesEnabled || record.final || record.machineBinding === null ||
        record.machineBinding.subject_id !== context.subject_id || record.machineBinding.subject_revision !== context.subject_revision) {
        throw refusal("machine_unavailable");
      }
      if (record.cancelled) throw refusal("machine_cancelled");
      if (record.deadlineAt !== null && record.deadlineAt <= Date.now()) throw refusal("machine_timed_out");
      const invocation = machineInvocationSchema.safeParse({ operation, args });
      if (!invocation.success) throw refusal("machine_invalid_input");
      if (!record.machineBinding.grants.some(grant => grant.provider_id === MACHINE_PROVIDER_ID && grant.operations.includes(operation))) throw refusal("machine_unavailable");
      try {
        const result = await options.invoke(record.runRef, invocation.data.operation, invocation.data.args, { signal: context.signal, deadlineAt: record.deadlineAt });
        if (context.signal.aborted || record.cancelled) throw refusal("machine_cancelled");
        const safe = machineResultSchema.safeParse(result);
        if (!safe.success || (operation === "list") !== ("machines" in safe.data) || (operation === "copy") !== ("sha256" in safe.data)) throw refusal("machine_execution_failed");
        return safe.data;
      } catch (error) {
        if (context.signal.aborted || record.cancelled) throw refusal("machine_cancelled");
        const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        if (typeof code === "string" && (MACHINE_ERROR_CODES as readonly string[]).includes(code)) throw refusal(code as MachineErrorCode);
        if (code === "link_aborted") throw refusal("machine_cancelled");
        if (code === "link_deadline_exceeded") throw refusal("machine_timed_out");
        if (code === "link_closed" || code === "link_method_unknown" || code === "link_not_ready" || code === "link_heartbeat_lost") throw refusal("machine_unavailable");
        throw refusal("machine_execution_failed");
      }
    },
  };
}
