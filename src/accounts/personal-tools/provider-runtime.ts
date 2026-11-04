import { agentRun } from "@aerie/agent-core";
import { assertPersonalPlatformStorageRoot, type PersonalControlStore } from "./control-store.ts";
import { createPersonalCredentialDirs, type PersonalCredentialDirs } from "./credential-dirs.ts";
import { verifyDwsBinary, type DwsBinaryResult } from "./dws-binary.ts";
import { getPersonalIsolationCapabilities } from "./isolation.ts";
import { runtimeProcessGroupId } from "./process-evidence.ts";
import { PersonalProcessHost, type PersonalProcessSupervisor } from "./process-host.ts";
import { resolveProviderRunMode, type ProviderRunMode } from "./provider-runner.ts";

/** 16 MiB of document content plus JSON envelope and escaping slack. */
export const DWS_EXPORT_OUTPUT_BYTES = 24 * 1024 * 1024;
export type DwsNotReadyReason =
  | "dws_binary_unconfigured" | "dws_binary_invalid" | "dws_binary_mismatch"
  | "dws_sandbox_unavailable" | "dws_sandbox_setting_invalid" | "dws_credential_root_invalid";
export interface DwsReadiness { ready: boolean; runMode: ProviderRunMode; reason: DwsNotReadyReason | null }
export interface DwsReadinessOptions {
  platformRoot: string;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: string;
}

/**
 * Pure status for the account view; creates nothing and never throws. For a requested but
 * unavailable/invalid sandbox setting the reported mode is the stricter "sandboxed".
 */
export function dwsReadiness(options: DwsReadinessOptions): DwsReadiness {
  const env = {...(options.env ?? process.env)};
  const platform = options.platform ?? process.platform;
  const mode = resolveProviderRunMode(env, platform);
  const runMode: ProviderRunMode = mode === "unsandboxed" ? "unsandboxed" : "sandboxed";
  const notReady = (reason: DwsNotReadyReason): DwsReadiness => ({ ready: false, runMode, reason });
  if (typeof mode === "object") return notReady(mode.notReady);
  if (mode === "sandboxed" && platform === process.platform && !getPersonalIsolationCapabilities(platform).backendAvailable) return notReady("dws_sandbox_unavailable");
  try {
    createPersonalCredentialDirs(options.platformRoot).assertRootValid();
  } catch { return notReady("dws_credential_root_invalid"); }
  const binary = verifyDwsBinary({ env });
  if (!binary.ok) return notReady(binary.reason);
  return { ready: true, runMode, reason: null };
}

export interface DwsProviderRuntimeOptions extends DwsReadinessOptions {
  store: PersonalControlStore;
  /** Test-only synthetic supervisor override. */
  supervisor?: PersonalProcessSupervisor;
}
export interface DwsProviderRuntime {
  readonly host: PersonalProcessHost;
  readonly capturedHost?: PersonalProcessHost;
  /** Same store and supervision as `host`, with a 24 MiB output ceiling: only the DingTalk document export uses it. */
  readonly exportHost?: PersonalProcessHost;
  readonly dirs: PersonalCredentialDirs;
  /** Frozen operator environment snapshot taken at construction; the launch plan reads its proxy selection from here. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readiness(): DwsReadiness;
  /** Synchronously throws Error(reason code) unless DWS is ready. */
  assertReady(): void;
  verifyBinary(): DwsBinaryResult;
  /** Stops the in-process Runtime supervisor (unsandboxed mode). Call at service shutdown. */
  shutdown(): Promise<void>;
}

export function createDwsProviderRuntime(options: DwsProviderRuntimeOptions): DwsProviderRuntime {
  const { platformRoot, store } = options;
  assertPersonalPlatformStorageRoot(platformRoot);
  const env = {...(options.env ?? process.env)};
  const dirs = createPersonalCredentialDirs(platformRoot);
  const readiness = () => dwsReadiness({ platformRoot, env, ...(options.platform ? { platform: options.platform } : {}) });
  const assertReady = () => {
    const state = readiness();
    if (!state.ready) throw new Error(state.reason ?? "dws_not_ready");
  };
  // Supervision follows the run mode. Sandboxed (darwin) keeps the host's default Runtime with the
  // fixed parent-death guardian. Unsandboxed uses plain Runtime process control (own process group,
  // hard timeout, positive closure proof): the guardian transport is unsupported on Linux and its
  // single-process attestation would be wrong for a CLI that may spawn children.
  let service: agentRun.ProcessControlService | undefined;
  let supervisor = options.supervisor;
  if (!supervisor && resolveProviderRunMode(env, options.platform ?? process.platform) === "unsandboxed") {
    const owned = service = new agentRun.ProcessControlService();
    supervisor = {
      start: (start) => owned.start(start),
      wait: (id, wait) => owned.wait(id, wait),
      terminate: (id, runId) => owned.terminate(id, runId),
      // Runtime spawns the child detached (pgid === pid) but hides the pid; read it for operator recovery.
      processGroupId: (id) => runtimeProcessGroupId(owned, id),
    };
  }
  const capturedHost = new PersonalProcessHost({ store, assertReady: () => { dirs.assertRootValid(); const mode=resolveProviderRunMode(env,options.platform??process.platform);if(typeof mode==="object")throw Error(mode.notReady); }, ...(supervisor ? { supervisor } : {}) });
  const host=new PersonalProcessHost({store,assertReady,...(supervisor?{supervisor}:{})});
  const exportHost=new PersonalProcessHost({store,assertReady,maxOutputBytes:DWS_EXPORT_OUTPUT_BYTES,...(supervisor?{supervisor}:{})});
  return { host, capturedHost, exportHost, dirs, env, readiness, assertReady, verifyBinary: () => verifyDwsBinary({ env }),
    shutdown: async () => { await service?.shutdown(); } };
}
