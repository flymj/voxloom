import { PluginRegistry } from '../../plugins/registry.ts';
import { PluginCommandHost } from '../../plugins/command-host.ts';
import type { DwsInflightRegistry } from './dws-inflight.ts';
import { PluginAccountHost } from '../../plugins/account-host.ts';
import type { PluginAuthSessionView } from '../../plugins/auth-contract.ts';
import { parseA1Identity } from '../../../plugins/a1/auth/adapter.ts';
import { parseGithubIdentity, parseGithubCode } from '../../../plugins/github/auth/adapter.ts';
import type { PersonalControlStore } from './control-store.ts';
import { fail } from './control-validation.ts';
import type { PersonalAuthSessionView } from './http-contract.ts';
import type { NativeAccountProvider, NativeAccountRuntime } from './native-account-runtime.ts';
export function parseNativeIdentity(provider: NativeAccountProvider, output: string) { return provider === 'a1' ? parseA1Identity(output) : parseGithubIdentity(output); }
export function parseGithubPrompt(output: string): PersonalAuthSessionView['step'] { const code = parseGithubCode(output); return code ? { kind: 'github_device', verificationUrl: 'https://github.com/login/device', userCode: code } : null; }
function legacy(view: PluginAuthSessionView): PersonalAuthSessionView {
    const step = view.step;
    return { sessionId: view.sessionId, provider: view.pluginId, expiresAt: view.expiresAt, errorCode: view.errorCode, status: view.status,
        step: step?.kind === 'browser_authorization' ? { kind: 'a1_callback', authorizationUrl: step.authorizationUrl } : step ? { kind: 'github_device', verificationUrl: step.verificationUrl, userCode: step.userCode } : null };
}
/** Thin legacy HTTP/service facade. Package bootstrap and personal installation are required. */
export class NativeAccountLifecycle {
    readonly host: PluginAccountHost;
    constructor(readonly store: PersonalControlStore, readonly runtime: NativeAccountRuntime,inflight?:DwsInflightRegistry) {
        this.host = new PluginAccountHost(store, { dirs: runtime.dirs, processHost: runtime.host, commandHost: new PluginCommandHost(store,{dirs:runtime.dirs,processHost:runtime.host,policy:()=>runtime.policy()}), abortOperations:(u,p)=>inflight?.abortAndWait(u,p)??Promise.resolve(), shutdown: () => runtime.shutdown() });
    }
    get provider() { return this.runtime.provider; }
    runtimeView() { const old=this.runtime.readiness();let capture;try{capture=new PluginRegistry(this.store.plugins()).capture(this.provider);}catch{return {...old,ready:false,reason:"plugin_package_unavailable"};}const blocked=old.reason?.includes('sandbox')||old.reason?.includes('credential_root');return {...old,ready:!blocked&&capture?.commandsReady===true,reason:blocked?old.reason:capture?.commandsReady?null:old.reason??`${this.provider}_not_ready`}; }
    async authorize(user: string) { return legacy(await this.host.authorize(user, this.provider)); }
    authSession(user: string, id: string) { const view = this.host.session(user, id); if (view.pluginId !== this.provider)
        fail('NOT_FOUND'); return legacy(view); }
    async callback(user: string, id: string, value: string) { const view = this.host.session(user, id); if (view.pluginId !== this.provider || !view.step)
        fail('CONFLICT'); await this.host.submitInput(user, id, view.step.id, view.step.revision, value); await this.host.joinInputCompletion(user, id); return this.authSession(user, id); }
    async cancelAuth(user: string, id: string) { this.authSession(user, id); await this.host.cancel(user, id); }
    check(user: string) { return this.host.check(user, this.provider); }
    revoke(user: string) { return this.host.revoke(user, this.provider); }
    drain() { return this.host.drain(); }
}
