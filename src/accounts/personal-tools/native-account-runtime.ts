import { agentRun } from "@aerie/agent-core";
import { createPersonalCredentialDirs } from "./credential-dirs.ts";
import { verifyDwsBinary } from "./dws-binary.ts";
import { PersonalProcessHost } from "./process-host.ts";
import { runtimeProcessGroupId } from "./process-evidence.ts";
import type { PersonalControlStore } from "./control-store.ts";
import type { PersonalProcessSupervisor } from "./process-host.ts";
export type NativeAccountProvider = "a1" | "github";

/** Native CLI processes keep credentials on the host, under one user's exact generation. */
export function createNativeAccountRuntime(options: { platformRoot: string; store: PersonalControlStore; provider: NativeAccountProvider; env?: Record<string, string | undefined>; supervisor?: PersonalProcessSupervisor }) {
  const env = {...(options.env ?? process.env)};
  const prefix = options.provider === "a1" ? "A1" : "GH";
  const dirs = createPersonalCredentialDirs(options.platformRoot);
  const binary = () => verifyDwsBinary({ env: { VOXLOOM_DWS_BINARY: env[`VOXLOOM_${prefix}_BINARY`], VOXLOOM_DWS_SHA256: env[`VOXLOOM_${prefix}_SHA256`] } });
  const readiness = () => {
    if (env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX === "required") return { ready: false, runMode: "sandboxed" as const, reason: `${options.provider}_sandbox_unavailable` };
    const result = binary();
    try { dirs.assertRootValid(); } catch { return { ready: false, runMode: "unsandboxed" as const, reason: `${options.provider}_credential_root_invalid` }; }
    return { ready: result.ok, runMode: "unsandboxed" as const, reason: result.ok ? null : result.reason.replace(/^dws_/, `${options.provider}_`) };
  };
  let service: agentRun.ProcessControlService | undefined;
  const owned = () => service ??= new agentRun.ProcessControlService();
  const supervisor = options.supervisor ?? {
    start: (start: Parameters<PersonalProcessSupervisor["start"]>[0]) => owned().start(start),
    wait: (id: string, wait: Parameters<PersonalProcessSupervisor["wait"]>[1]) => owned().wait(id, wait),
    terminate: (id: string, run: string) => owned().terminate(id, run),
    processGroupId: (id: string) => runtimeProcessGroupId(owned(), id),
  };
  const host = new PersonalProcessHost({ store: options.store, supervisor, assertReady: () => {
    // Exact selected executable verification belongs to the captured launch port.
    dirs.assertRootValid();
    if(env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX === "required") throw new Error(`${options.provider}_sandbox_unavailable`);
  } });
  return { dirs, host, binary, readiness, policy:()=>{if(env.VOXLOOM_PERSONAL_PROVIDER_SANDBOX==='required')throw Error(`${options.provider}_sandbox_unavailable`);return 'unsandboxed' as const;}, provider: options.provider, shutdown: async () => { await service?.shutdown(); } };
}
export type NativeAccountRuntime = ReturnType<typeof createNativeAccountRuntime>;
