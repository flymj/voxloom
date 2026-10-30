import { PluginRegistry } from '../../plugins/registry.ts';
import { PluginAccountHost } from '../../plugins/account-host.ts';
import { PluginCommandHost } from '../../plugins/command-host.ts';
import type { PluginAuthSessionView } from '../../plugins/auth-contract.ts';
import type { PersonalControlStore } from './control-store.ts';
import type { DwsProviderRuntime } from './provider-runtime.ts';
import type { DwsInflightRegistry } from './dws-inflight.ts';
import type { PersonalAuthSessionView } from './http-contract.ts';
import { fail } from './control-validation.ts';
export interface DwsAccountLifecycleOptions {
    store: PersonalControlStore;
    runtime: DwsProviderRuntime;
    lifetimeMs?: number;
    inflight?: DwsInflightRegistry;
    commandHost?: PluginCommandHost;
    drainTwinStreams?: (userId: string, pluginId: string) => Promise<void>;
    beginTwinChange?: (userId: string, pluginId: string, mode: "authorize" | "check" | "revoke") => Promise<() => void>;
}
function legacy(view: PluginAuthSessionView): PersonalAuthSessionView { const step = view.step; return { sessionId: view.sessionId, provider: view.pluginId, status: view.status, errorCode: view.status === 'expired' ? (view.errorCode ?? 'dws_auth_expired') : view.errorCode, expiresAt: step?.expiresAt ?? view.expiresAt, step: step?.kind === 'device_code' ? { kind: 'dws_device', verificationUrl: step.verificationUrl, verificationCompleteUrl: step.verificationUriComplete ?? step.verificationUrl, userCode: step.userCode } : null }; }
/** Compatibility facade; authentication, protocol and command rules live in the captured package. */
export class DwsAccountLifecycle {
    readonly host: PluginAccountHost;
    readonly commands: PluginCommandHost;
    constructor(readonly options: DwsAccountLifecycleOptions) {
        const { store, runtime } = options;
        this.commands = options.commandHost ?? new PluginCommandHost(store, { dirs: runtime.dirs, processHost: runtime.capturedHost ?? runtime.host, policy: () => { const mode = runtime.readiness(); if (mode.reason === 'dws_sandbox_unavailable' || mode.reason === 'dws_sandbox_setting_invalid')
                throw Error(mode.reason); return mode.runMode === 'sandboxed' ? 'seatbelt' : 'unsandboxed'; } });
        this.host = new PluginAccountHost(store, { dirs: runtime.dirs, processHost: runtime.capturedHost ?? runtime.host, commandHost: this.commands, ...(options.lifetimeMs === undefined ? {} : { lifetimeMs: options.lifetimeMs }), ...(options.beginTwinChange ? { beginTwinChange: options.beginTwinChange } : {}), ...(options.drainTwinStreams ? { drainTwinStreams: options.drainTwinStreams } : {}), abortOperations: (u, p) => options.inflight?.abortAndWait(u, p) ?? Promise.resolve(), shutdown: () => runtime.shutdown() });
    }
    runtimeView() {
        const old=this.options.runtime.readiness();
        let capture;try{capture=new PluginRegistry(this.options.store.plugins()).capture('dws');}catch{return {...old,ready:false,reason:'plugin_package_unavailable'};}
        const blocked=old.reason?.includes('sandbox')||old.reason?.includes('credential_root');
        return {...old,ready:!blocked&&capture?.commandsReady===true,reason:blocked?old.reason:capture?.commandsReady?null:old.reason??'dws_not_ready'};
    }
    async authorize(user: string) { return legacy(await this.host.authorize(user, 'dws')); }
    authSession(user: string, id: string) { const view = this.host.session(user, id); if (view.pluginId !== 'dws')
        fail('NOT_FOUND'); return legacy(view); }
    async cancelAuth(user: string, id: string) { this.authSession(user, id); await this.host.cancel(user, id); }
    check(user: string) { return this.host.check(user, 'dws'); }
    revoke(user: string) { return this.host.revoke(user, 'dws'); }
    drain() { return this.host.drain(); }
}
