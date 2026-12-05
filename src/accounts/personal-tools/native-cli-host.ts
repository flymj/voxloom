import { validNativeCliStdin } from "../../executor/native-cli-stdin.ts";
import { PluginCommandHost } from '../../plugins/command-host.ts';
import type { PersonalControlStore, PersonalRunScope } from './control-store.ts';
import type { PersonalProviderClaim } from './model.ts';
import type { DwsInflightRegistry } from './dws-inflight.ts';
import type { DwsProviderRuntime } from './provider-runtime.ts';
import type { NativeAccountRuntime } from './native-account-runtime.ts';
import { isNativeCliDeploymentGapReason, NATIVE_CLI_FORBIDDEN_ARG, NATIVE_CLI_MAX_ARGV_COUNT, NATIVE_CLI_MAX_JOINED_ARGV_BYTES, NATIVE_CLI_MAX_OUTPUT_BYTES, joinedArgvBytes, nativeCliArgTooLong, nativeCliArgSizeRefusal, type NativeCliName, type NativeCliStatus, type NativeCliWireResult } from '../../executor/native-cli-contract.ts';
export type { NativeCliName, NativeCliStatus };
/** The wire contract's result shape is the host outcome: one definition, four consumers. */
export type NativeCliOutcome = NativeCliWireResult;
export interface NativeCliExecInput {
    userId: string;
    cli: string;
    /** Trusted parent-resolved ID; absent only for the legacy builtin facade. */
    bindingId?: string;
    preparation?: {sessionId:string;preparationId:string};
    /** Model/general-exec argv WITHOUT the CLI name; the host prepends its own identity selector. */
    argv: readonly string[];
    stdinBase64?: string;
    signal: AbortSignal;
    deadlineAt: number | null;
    runTag: string;
    runScope: PersonalRunScope;
    /** Trusted live caller/share authority, rechecked before preparation and atomic launch. */
    authorize?: () => boolean;
}
export interface NativeCliHostOptions {
    store: PersonalControlStore;
    runtime: DwsProviderRuntime;
    a1?: () => NativeAccountRuntime | undefined;
    github?: () => NativeAccountRuntime | undefined;
    inflight?: DwsInflightRegistry;
    clock?: () => number;
    lifetimeMs?: number;
}
/** Match whole credential labels, never metadata such as tokenCount or passwordResetRequired. */
const CREDENTIAL_KEY = "(?:token|(?:access|refresh|id|auth|oauth|session)[_-]?token|(?:app|client)[_-]?secret|secret|password|passwd|credential|api[_-]?key)";
/** Capped or interrupted output can stop inside a quoted credential, including after an escape. */
const CREDENTIAL_ASSIGNMENT = new RegExp(String.raw `(?<![A-Za-z0-9_.-])(["']?${CREDENTIAL_KEY}["']?\s*[:=]\s*)("(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[^\s"'\\,;]+)`, "gi");
const CREDENTIAL_BEARER = /(?<![A-Za-z0-9_.-])(["']?authorization["']?\s*[:=]\s*["']?)bearer\s+([^\s"'\\,;]+)/gi;
function redact(text: string, secrets: readonly string[] = []): string {
    let safe = text.replace(CREDENTIAL_ASSIGNMENT, (_match, label: string, value: string) => {
        const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
        return `${label}${quote}[redacted]${quote}`;
    }).replace(CREDENTIAL_BEARER, "$1Bearer [redacted]");
    for (const secret of secrets)
        if (secret)
            safe = safe.replaceAll(secret, "[redacted]");
    return safe;
}
function refused(reason: string): NativeCliOutcome { return { status: 'failed', stdout: '', stderr: '', returncode: null, truncated: false, reason }; }
function validArgv(argv: readonly string[]) { return Array.isArray(argv) && argv.length > 0 && argv.length <= NATIVE_CLI_MAX_ARGV_COUNT && argv.every(a => typeof a === 'string' && !nativeCliArgTooLong(a) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(a) && !NATIVE_CLI_FORBIDDEN_ARG.has(a.split('=', 1)[0]!)) && joinedArgvBytes(argv) <= NATIVE_CLI_MAX_JOINED_ARGV_BYTES; }
/** Legacy transport facade. Alias selection and command semantics come from package manifests. */
export function createNativeCliHost(options: NativeCliHostOptions): {
    execute(input: NativeCliExecInput): Promise<NativeCliOutcome>;
    reconcile(): Promise<void>;
} {
    const { store } = options;
    // Builtin runtime compatibility is composition data only; no provider command logic lives here.
    const runtimes: Record<string, () => {
        host: DwsProviderRuntime['host'];
        dirs: DwsProviderRuntime['dirs'];
        policy: () => 'unsandboxed' | 'seatbelt';
    } | undefined> = {
        dws: () => ({ ...options.runtime, host: options.runtime.capturedHost ?? options.runtime.host, policy: () => { const mode = options.runtime.readiness(); if (mode.reason === 'dws_sandbox_unavailable' || mode.reason === 'dws_sandbox_setting_invalid')
                throw Error(mode.reason); return mode.runMode === 'sandboxed' ? 'seatbelt' : 'unsandboxed'; } }),
        a1: () => options.a1?.(), github: () => options.github?.()
    };
    const hosts = new Map<string, PluginCommandHost>();
    const pending=new Map<PersonalProviderClaim,{host:PluginCommandHost;launch:Awaited<ReturnType<PluginCommandHost['prepare']>>}>();
    return { async execute(input) {
            const authorized = () => { try { return input.authorize?.() !== false; } catch { return false; } };
            if (!authorized()) return refused("personal_shared_scope_required");
            if (input.stdinBase64!==undefined && !validNativeCliStdin(input.stdinBase64)) return refused("native_cli_stdin_invalid");
            const sizeRefusal = Array.isArray(input.argv) ? nativeCliArgSizeRefusal(input.argv) : null;
            if (sizeRefusal !== null) return { ...refused(sizeRefusal.reason), stderr: sizeRefusal.message };
            if (!validArgv(input.argv) && !(input.bindingId!==undefined && input.argv.length===0))
                return refused('native_cli_arg_forbidden');
            if (input.signal.aborted)
                return { status: 'cancelled', stdout: '', stderr: '', returncode: null, truncated: false, reason: null };
            let scope;
            try {scope=store.assertRuntimeConnection(input.runScope.runtimeClaim,input.runScope.connection);}
            catch {return refused('native_cli_run_unknown');}
            if(scope.userId!==input.userId)return refused('native_cli_run_unknown');
            const snapshot=store.snapshots().get(scope.requestId);
            const entry=snapshot?.entries.find(e=>e.commandBindings.some(c=>c.alias===input.cli && (input.bindingId===undefined || c.id===input.bindingId)));
            if(!entry)return refused('plugin_command_refused');
            const provider=entry.ref.pluginId;
            try {store.snapshots().assertGrant(scope.requestId,provider);}catch{return refused('plugin_installation_revoked');}
            if(input.bindingId!==undefined) {
                const prepared=input.preparation&&store.snapshots().prepared(scope.requestId,input.preparation.sessionId,input.preparation.preparationId);
                if(!prepared?.entries.some(e=>e.ref.pluginId===provider&&e.preparation?.documentsReady))return refused('plugin_preparation_invalid');
            } else if(!({dws:'dws',a1:'a1',gh:'github'} as Record<string,string>)[input.cli] || ({dws:'dws',a1:'a1',gh:'github'} as Record<string,string>)[input.cli]!==provider)return refused('plugin_command_refused');
            const authless=store.plugins().version(entry.ref).pkg.definition.auth===null;
            if(authless && input.bindingId===undefined)return refused('plugin_command_refused');
            let slot:string;try{slot=store.pluginCredentialProvider(input.userId,scope.requestId,provider);}catch{return refused("plugin_account_unavailable");}
            const account=store.accounts(input.userId).find(a=>a.provider===slot);
            if(!authless && (account?.state!=='connected'||!account.identity||account.generation!==entry.accountGeneration))return refused('plugin_account_unavailable');
            let claim: PersonalProviderClaim;
            try {
                claim = store.claimProvider(input.userId, provider, 'operation', undefined, input.runScope);
            }
            catch {
                return refused('native_cli_busy');
            }
            const capture = store.claimPluginResources(claim)!;
            const handle = options.inflight?.begin(input.userId, slot, capture.grantGeneration ?? 0), signal = handle ? AbortSignal.any([input.signal, handle.signal]) : input.signal;
            let armed = false;
            try {
                let host = hosts.get(provider);
                if (!host) {
                    const runtime = runtimes[provider]?.();
                    host = new PluginCommandHost(store, runtime ? { dirs: runtime.dirs, processHost: runtime.host, policy: runtime.policy } : {});
                    hosts.set(provider, host);
                }
                const launch = await host.prepare({ userId: input.userId, pluginId: provider, generation: authless?null:account!.generation, claim, selection: capture.selection, config: capture.config, identity: authless?null:account!.identity, purpose: 'command', signal, deadline: Math.min(input.deadlineAt ?? Infinity, (options.clock ?? Date.now)() + (options.lifetimeMs ?? 120000)), argv: input.argv, ...(input.stdinBase64===undefined?{}:{stdinBase64:input.stdinBase64}), alias: input.cli });
                pending.set(claim,{host,launch});
                const outcome = await host.runPrepared(launch, () => { if (!authorized()) throw Error("personal_shared_scope_required"); const intent = store.armExec(claim, authless?null:account!.generation, input.runScope); armed = true; return intent; }, undefined, NATIVE_CLI_MAX_OUTPUT_BYTES);
                if (outcome.cleanup !== 'confirmed')
                    return { status: 'cleanup_pending', stdout: '', stderr: '', returncode: null, truncated: false, reason: 'native_cli_cleanup_pending' };
                store.releaseClaim(claim);
                pending.delete(claim);
                armed = false;
                const masks = [...launch.credentialMasks, ...launch.refreshCredentialMasks()];
                const status: NativeCliStatus = outcome.processStatus === 'completed' ? 'completed' : outcome.processStatus === 'cancelled' ? 'cancelled' : outcome.processStatus === 'timeout' ? 'timeout' : 'failed';
                return { status, stdout: redact(outcome.stdout, masks), stderr: redact(outcome.stderr, masks), returncode: outcome.returncode, truncated: outcome.truncated, reason: status === 'timeout' ? 'native_cli_timeout' : null };
            }
            catch (e) {
                const intents = store.inspectProviderClaim(input.userId, slot)?.intents;
                const cleanupPending = armed && (intents?.length ?? 1) > 0;
                if (cleanupPending)
                    return { status: 'cleanup_pending', stdout: '', stderr: '', returncode: null, truncated: false, reason: 'native_cli_cleanup_pending' };
                try {
                    store.releaseClaim(claim);
                    pending.delete(claim);
                }
                catch { }
                const code = e instanceof Error && /^[a-z][a-z0-9_]{0,95}$/.test(e.message) ? e.message : 'native_cli_exec_failed';
                return refused(isNativeCliDeploymentGapReason(code)?'plugin_launch_refused':code);
            }
            finally {
                handle?.end();
            }
        }, async reconcile(){
          for(const [claim,state] of pending){
            try {const result=await state.host.reconcilePrepared(state.launch);if(result.cleanup==='confirmed'){store.releaseClaim(claim);pending.delete(claim);}}catch{/* Original owner/launch remains retained on uncertainty. */}
          }
        } };
}
