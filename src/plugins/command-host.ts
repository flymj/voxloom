import { isDwsTwinContractProbe } from '../accounts/personal-tools/digital-twin/contract-probes.ts';
import { nativeDwsTwinFingerprint, prepareBoundNativeDwsLaunch } from '../accounts/personal-tools/native-dws-host.ts';
import { packageForSlot } from '../accounts/personal-tools/dws-connections.ts';
import { validNativeCliStdin } from "../executor/native-cli-stdin.ts";
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentRun } from '@aerie/agent-core';
import type { PersonalControlStore } from '../accounts/personal-tools/control-store.ts';
import { createPersonalCredentialDirs, type PersonalCredentialDirs } from '../accounts/personal-tools/credential-dirs.ts';
import { getPersonalIsolationCapabilities, preparePersonalIsolation, type PreparedPersonalIsolation } from '../accounts/personal-tools/isolation.ts';
import type { PersonalExternalIdentity, PersonalProcessIntent, PersonalProviderClaim } from '../accounts/personal-tools/model.ts';
import { PersonalProcessHost, PersonalProcessHostError, type PersonalProcessOutcome } from '../accounts/personal-tools/process-host.ts';
import { runtimeProcessGroupId } from '../accounts/personal-tools/process-evidence.ts';
import { validateHttpProxy } from '../config/http-proxy.ts';
import { joinedArgvBytes, nativeCliArgTooLong, NATIVE_CLI_MAX_ARGV_COUNT, NATIVE_CLI_MAX_JOINED_ARGV_BYTES } from '../executor/native-cli-contract.ts';
import type { ResolvedPluginDependency } from './dependencies.ts';
import type { PluginResourceSelection } from './model.ts';
import { PluginRegistry } from './registry.ts';
export type PluginLaunchPurpose = 'auth' | 'health' | 'disconnect' | 'command' | 'owner_message' | 'twin_probe' | 'twin_stream' | 'twin_history' | 'twin_search' | 'twin_self' | 'twin_send' | 'twin_card' | 'twin_stop' | 'twin_cleanup_probe';
export type PluginIsolationPolicy = 'unsandboxed' | 'seatbelt';
export interface PluginLaunchScope {
    readonly purpose: PluginLaunchPurpose;
    readonly isolation: PluginIsolationPolicy;
    readonly credentialRoot: string | null;
    readonly temporaryRoot: string | null;
    prepare(input: {
        readonly dependencyId: string;
        readonly argv: readonly string[];
        readonly environment: Readonly<Record<string, string>>;
        readonly cwd: string;
    }): PreparedPersonalIsolation;
}
export interface PluginCommandContext {
    readonly identity: PersonalExternalIdentity | null;
    readonly credentialGeneration: number | null;
    readonly dependencies: Readonly<Record<string, ResolvedPluginDependency>>;
    readonly config: Readonly<Record<string, string | boolean>>;
    readonly signal: AbortSignal;
    readonly deadline: number;
    readonly launchScope: PluginLaunchScope;
}
export interface PluginCommandLaunch {
    prepared: PreparedPersonalIsolation;
    deadlineAt: number;
    cleanup(): void | Promise<void>;
    credentialMasks: readonly string[];
    refreshCredentialMasks?(): readonly string[];
}
export interface PluginCommandAdapter {
    prepare(ctx: PluginCommandContext, argv: readonly string[]): Promise<PluginCommandLaunch>;
}
export interface PluginCommandRequest {
    userId: string;
    pluginId: string;
    generation: number | null;
    claim: PersonalProviderClaim;
    selection: PluginResourceSelection;
    config: Record<string, string | boolean>;
    identity: PersonalExternalIdentity | null;
    purpose: PluginLaunchPurpose;
    signal: AbortSignal;
    deadline: number;
    argv: readonly string[];
    stdinBase64?: string;
    alias?: string;
}
interface IssuedLaunch {
    prepared: PreparedPersonalIsolation;
    deadlineAt: number;
    credentialMasks: readonly string[];
    refreshCredentialMasks: () => readonly string[];
    cleanup(): Promise<void>;
}
interface PrivateLaunch {
    request: PluginCommandRequest;
    policy: PluginIsolationPolicy;
    prepared: PreparedPersonalIsolation;
    deadline: number;
    cleanup(): Promise<void>;
    armed: boolean;
    consumed: boolean;
    verifyNative?: () => void | Promise<void>;
    saturated?: boolean;
    intent?: PersonalProcessIntent;
    result?: PersonalProcessOutcome;
}
function validArgv(argv: readonly string[]) { if (!Array.isArray(argv) || argv.length > NATIVE_CLI_MAX_ARGV_COUNT || argv.some(a => typeof a !== 'string' || nativeCliArgTooLong(a) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(a)) || joinedArgvBytes(argv) > NATIVE_CLI_MAX_JOINED_ARGV_BYTES)
    throw Error('native_cli_arg_forbidden'); }
/** Operator configuration only; never inherit an ambient proxy or proxy local OAuth callbacks. */
export function pluginProxyEnvironment(pluginId: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
    const key = ['a1', 'dws', 'github'].includes(pluginId) ? `VOXLOOM_${pluginId.toUpperCase()}_HTTP_PROXY` : null;
    const value = key ? env[key] : undefined;
    if (!value) return {};
    const proxy = validateHttpProxy(value, 'plugin_proxy_invalid');
    return { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,::1' };
}
function within(root: string, path: string) { const rel = relative(root, path); return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'); }
function privatePath(root: string, path: string) { if (!isAbsolute(path) || !within(root, path) || realpathSync(path) !== path)
    throw Error('plugin_launch_path_invalid'); let current = root; for (const part of ['', ...relative(root, path).split('/').filter(Boolean)]) {
    current = join(current, part);
    const s = lstatSync(current);
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o700)
        throw Error('plugin_launch_path_invalid');
} }
/** Internal composition only: callers supply an existing captured claim and trusted arm operation.
 * No public execute API or independent authorization path is provided here. */
export class PluginCommandHost {
    readonly dirs: PersonalCredentialDirs;
    readonly #registry: PluginRegistry;
    readonly #issued = new WeakMap<object, PrivateLaunch>();
    readonly #hosts = new Map<PluginIsolationPolicy, PersonalProcessHost>();
    #service: agentRun.ProcessControlService | undefined;
    constructor(readonly store: PersonalControlStore, readonly options: {
        dirs?: PersonalCredentialDirs;
        policy?: (pluginId: string) => PluginIsolationPolicy;
        processHost?: PersonalProcessHost;
        processHosts?: Partial<Record<PluginIsolationPolicy, PersonalProcessHost>>;
        /** Trusted composition root only: true requires proof for this exact captured dependency selection. */
        verifyTwinContract?: (selection: PluginResourceSelection, request: PluginCommandRequest) => boolean;
    } = {}) {
        this.dirs = options.dirs ?? createPersonalCredentialDirs(store.plugins().platformRoot);
        this.#registry = new PluginRegistry(store.plugins());
    }
    #assert(request: PluginCommandRequest) { if (request.signal.aborted || Date.now() >= request.deadline)
        throw Error('plugin_launch_cancelled'); if(request.purpose==='twin_probe') {
            if(request.pluginId!=='dws' || !isDwsTwinContractProbe(request.argv)) throw Error('plugin_launch_refused');
            this.store.assertTwinProbeLaunch(request.claim, request.userId, request.generation);
        } else if(request.purpose==='owner_message') {if(request.pluginId!=='dws')throw Error('plugin_launch_refused');this.store.assertOwnerMessageLaunch(request.claim,request.userId,request.generation,request.identity,request.argv);} else if(request.purpose==='twin_history' || request.purpose==='twin_stream' || request.purpose==='twin_search' || request.purpose==='twin_self' || request.purpose==='twin_send' || request.purpose==='twin_card' || request.purpose==='twin_stop' || request.purpose==='twin_cleanup_probe') { if(request.pluginId!=='dws') throw Error('plugin_launch_refused'); if(request.purpose!=='twin_cleanup_probe' && this.options.verifyTwinContract?.(request.selection,request)!==true) throw Error('twin_contract_unavailable'); if(request.purpose==='twin_stream') this.store.assertTwinStreamLaunch(request.claim,request.userId,request.generation,request.identity,request.argv); else if(request.purpose==='twin_history') this.store.assertTwinHistoryLaunch(request.claim,request.userId,request.generation,request.identity,request.argv); else if(request.purpose==='twin_search' || request.purpose==='twin_self' || request.purpose==='twin_card') this.store.assertTwinSearchLaunch(request.claim,request.userId,request.generation,request.identity,request.argv); else if(request.purpose==='twin_send') this.store.assertTwinSendLaunch(request.claim,request.userId,request.generation,request.identity,request.argv); else if(request.purpose==='twin_cleanup_probe') this.store.assertTwinCleanupProbeLaunch(request.claim,request.userId,request.generation,request.identity,request.argv); else this.store.assertTwinStopLaunch(request.claim,request.userId,request.generation,request.identity,request.argv); } else this.store.assertPluginLaunch(request.claim, request.userId, request.pluginId, request.generation, request.purpose); const capture = this.store.claimPluginResources(request.claim); if (!capture?.commandsReady || JSON.stringify(capture.selection) !== JSON.stringify(request.selection))
        throw Error('plugin_launch_refused'); }
    #host(policy: PluginIsolationPolicy) {
        const override = this.options.processHosts?.[policy] ?? this.options.processHost;
        if (override)
            return override;
        let host = this.#hosts.get(policy);
        if (host)
            return host;
        let supervisor;
        if (policy === 'unsandboxed') {
            const owned = this.#service ??= new agentRun.ProcessControlService();
            supervisor = { start: (s: Parameters<agentRun.ProcessControlService['start']>[0]) => owned.start(s), wait: (id: string, w: Parameters<agentRun.ProcessControlService['wait']>[1]) => owned.wait(id, w), terminate: (id: string, run: string) => owned.terminate(id, run), processGroupId: (id: string) => runtimeProcessGroupId(owned, id) };
        }
        host = new PersonalProcessHost({ store: this.store, assertReady: () => { this.dirs.assertRootValid(); if (policy === 'seatbelt' && !getPersonalIsolationCapabilities().backendAvailable)
                throw Error('plugin_sandbox_unavailable'); }, ...(supervisor ? { supervisor } : {}) });
        this.#hosts.set(policy, host);
        return host;
    }
    async prepare(request: PluginCommandRequest): Promise<IssuedLaunch> {
        // Keep the same account, claim and operation through asynchronous adapter preparation and launch.
        request={...request, argv:[...request.argv], identity:request.identity && {...request.identity},
            config:{...request.config}, selection:structuredClone(request.selection)};
        this.#assert(request);
        validArgv(request.argv);
        if(request.stdinBase64!==undefined && (request.purpose!=="command" || !validNativeCliStdin(request.stdinBase64))) throw Error("native_cli_stdin_invalid");
        const pkg = await this.#registry.resolve(request.selection.ref);
        this.#assert(request);
        const entry = request.alias ? pkg.definition.commands.find(c => c.alias === request.alias) : pkg.definition.commands[0];
        if (!entry)
            throw Error('plugin_command_unavailable');
        const policy = this.options.policy?.(request.pluginId) ?? 'unsandboxed';
        if (policy !== 'unsandboxed' && policy !== 'seatbelt')
            throw Error('plugin_isolation_invalid');
        if (policy === 'seatbelt' && (process.platform !== 'darwin' || !getPersonalIsolationCapabilities().backendAvailable))
            throw Error('plugin_sandbox_unavailable');
        const dependencies = this.#registry.resolveDependencies(request.selection);
        const authless=request.generation===null;
        if(authless && (request.purpose!=='command'||pkg.definition.auth!==null||request.identity!==null))throw Error('plugin_launch_refused');
        // A credential directory belongs to the host-issued claim's account slot.
        // Different DWS connections execute the same pinned plugin but never share their HOME/keychain.
        const provider=this.store.providerOfClaim(request.claim);
        if (packageForSlot(provider) !== request.pluginId || request.selection.ref.pluginId !== request.pluginId)
            throw Error('plugin_launch_refused');
        if (request.pluginId === 'dws' && request.generation !== null && (request.purpose === 'command' || request.purpose === 'health' || request.purpose === 'twin_probe')) {
            const principal=this.store.currentBinding(request.userId,provider,request.generation).identity;
            if (!principal || !request.identity || principal.organizationId !== request.identity.organizationId || principal.subjectId !== request.identity.subjectId)
                throw Error('plugin_launch_refused');
        }
        const native=await prepareBoundNativeDwsLaunch(this.store,request,provider,policy);
        if (native) {
            // Only a private, claim-bound execution ticket leaves preparation. Native HOME and
            // executable never enter plugin adapters, runtime command previews or credential scans.
            const cleanup=async()=>{};
            const issued:IssuedLaunch={get prepared():never {throw Error('native_dws_private_launch');},
                deadlineAt:request.deadline,credentialMasks:[],refreshCredentialMasks:()=>[],cleanup};
            this.#issued.set(issued,{request,policy,prepared:native.prepared,deadline:request.deadline,cleanup,verifyNative:native.verifyCurrent,armed:false,consumed:false});
            return issued;
        }
        const credentialRoot=authless?null:join(this.dirs.root,request.userId,provider,`generation-${request.generation}`);
        if(credentialRoot!==null) {try {privatePath(credentialRoot,credentialRoot);}catch{throw Error('plugin_credentials_missing');}}
        const temporaryRoot=authless||policy==='seatbelt'||request.stdinBase64!==undefined?mkdtempSync(join(this.dirs.ensureInvocationRoot(),'plugin-')):null;
        const root=credentialRoot??temporaryRoot!;
        const plans = new Map<PreparedPersonalIsolation, {
            snapshot: PreparedPersonalIsolation;
            serialized: string;
        }>();
        let open = true;
        const scope: PluginLaunchScope = Object.freeze({ purpose: request.purpose === 'owner_message' || request.purpose === 'twin_self' || request.purpose === 'twin_send' ? 'command' : request.purpose === 'twin_probe' || request.purpose === 'twin_history' || request.purpose === 'twin_stream' || request.purpose === 'twin_search' || request.purpose === 'twin_card' || request.purpose === 'twin_stop' || request.purpose === 'twin_cleanup_probe' ? 'health' : request.purpose, isolation: policy, credentialRoot, temporaryRoot, prepare: (input: Parameters<PluginLaunchScope['prepare']>[0]) => {
                if (!open)
                    throw Error('plugin_scope_closed');
                this.#assert(request);
                validArgv(input.argv);
                if (input.dependencyId !== entry.executable)
                    throw Error('plugin_dependency_forbidden');
                const dependency = this.#registry.resolveDependencies(request.selection)[input.dependencyId];
                if (!dependency?.executable)
                    throw Error('plugin_dependency_unavailable');
                if (!(within(root, input.cwd) || (temporaryRoot && within(temporaryRoot, input.cwd))))
                    throw Error('plugin_launch_path_invalid');
                privatePath(within(root, input.cwd) ? root : temporaryRoot!, input.cwd);
                const environment: Record<string, string> = {};
                if (Object.keys(input.environment).length > 128)
                    throw Error('plugin_environment_invalid');
                for (const [key, value] of Object.entries(input.environment)) {
                    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || value.length > 16384 || /[\x00\r\n]/.test(value) || /^(?:DYLD_|LD_|NODE_OPTIONS$|BUN_OPTIONS$)/.test(key))
                        throw Error('plugin_environment_invalid');
                    environment[key] = value;
                }
                Object.assign(environment, pluginProxyEnvironment(request.pluginId));
                // The static A1 CLI's Go user lookup needs USER and the scoped HOME when
                // the host account is supplied by NSS and has no local passwd entry.
                if (request.pluginId === 'a1' && process.platform === 'linux') environment.USER ??= 'voxloom';
                for (const [key, value] of Object.entries(environment))
                    if (['HOME', 'TMPDIR'].includes(key) || key.startsWith('XDG_') || /(?:_DIR|_ROOT|_HOME)$/.test(key)) {
                        if (!within(root, value) && !(temporaryRoot && within(temporaryRoot, value)))
                            throw Error('plugin_environment_path_invalid');
                    }
                let prepared: PreparedPersonalIsolation;
                if (policy === 'seatbelt') {
                    const isolated = preparePersonalIsolation({ kind: 'credential-cli', authRoot: root, executable: dependency.path, argv: input.argv, temporaryRoot: temporaryRoot!, codeReadPaths: Object.values(dependencies).filter(d => !d.executable).map(d => d.path) });
                    prepared = { ...isolated, environment: { ...environment, ...isolated.environment } };
                }
                else
                    prepared = { command: [dependency.path, ...input.argv], environment, cwd: input.cwd };
                const snapshot = { command: [...prepared.command], environment: { ...prepared.environment }, cwd: prepared.cwd };
                plans.set(prepared, { snapshot, serialized: JSON.stringify(prepared) });
                return prepared;
            } });
        try {
            const module = await import(pathToFileURL(join(pkg.root, entry.adapter)).href);
            this.#assert(request);
            if (typeof module.createCommandAdapter !== 'function')
                throw Error('plugin_command_adapter_invalid');
            const adapter = module.createCommandAdapter() as PluginCommandAdapter;
            const context = Object.freeze({ identity: request.identity ? Object.freeze({ ...request.identity }) : null, credentialGeneration: request.generation, dependencies: Object.freeze(Object.fromEntries(Object.entries(dependencies).map(([k, v]) => [k, Object.freeze({ ...v })]))), config: Object.freeze({ ...request.config }), signal: request.signal, deadline: request.deadline, launchScope: scope });
            const launch = await adapter.prepare(context, Object.freeze([...request.argv]));
            this.#assert(request);
            const plan = plans.get(launch.prepared);
            if (!plan || JSON.stringify(launch.prepared) !== plan.serialized)
                throw Error('plugin_launch_plan_invalid');
            // Only these narrowly bound host operations may pass the CLI confirmation gate.
            if (request.purpose === 'owner_message' || request.purpose === 'twin_stop' || request.purpose === 'twin_send' || request.purpose === 'twin_card') plan.snapshot.command.push('--yes');
            if (!Number.isFinite(launch.deadlineAt) || launch.deadlineAt > request.deadline || launch.deadlineAt <= Date.now() || typeof launch.cleanup !== 'function' || !Array.isArray(launch.credentialMasks) || launch.credentialMasks.some(s => typeof s !== 'string'))
                throw Error('plugin_launch_invalid');
            // The host owns both the file and this fixed exec-only wrapper. Body bytes never
            // become shell source/argv, and the existing sandbox/credential plan is preserved.
            if (request.stdinBase64 !== undefined) {
                const inputPath = join(temporaryRoot!, "stdin.bin");
                writeFileSync(inputPath, Buffer.from(request.stdinBase64, "base64"), { flag: "wx", mode: 0o600 });
                plan.snapshot.command = ["/bin/sh", "-c", 'input=$1; shift; exec "$@" < "$input"', "voxloom-cli-stdin", inputPath, ...plan.snapshot.command];
            }
            const hook = launch.cleanup.bind(launch), refresh = launch.refreshCredentialMasks?.bind(launch);
            let cleaned = false;
            const cleanup = async () => { if (cleaned)
                return; await hook(); if (temporaryRoot)
                rmSync(temporaryRoot, { recursive: true, force: true }); cleaned = true; };
            const issued = { prepared: plan.snapshot, deadlineAt: launch.deadlineAt, credentialMasks: Object.freeze([...launch.credentialMasks]), refreshCredentialMasks: () => refresh?.() ?? [], cleanup: async () => { const state = this.#issued.get(issued)!; if (state.armed)
                    throw Error('plugin_cleanup_requires_closure'); await cleanup(); } };
            const checkManagedSource=request.pluginId==="dws" && request.purpose.startsWith("twin_") && request.generation!==null
                ? ()=>{if(nativeDwsTwinFingerprint(this.store,request.userId,provider,request.generation!)!=="managed") throw Error("plugin_launch_refused");}
                : undefined;
            this.#issued.set(issued, { request, policy, prepared: structuredClone(plan.snapshot), deadline: launch.deadlineAt, cleanup, ...(checkManagedSource?{verifyNative:checkManagedSource}:{}), armed: false, consumed: false });
            return issued;
        }
        catch (e) {
            if (temporaryRoot)
                rmSync(temporaryRoot, { recursive: true, force: true });
            throw e;
        }
        finally {
            open = false;
        }
    }
    async runPrepared(launch: IssuedLaunch, arm: () => PersonalProcessIntent, onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void, outputLimitBytes?: number): Promise<PersonalProcessOutcome> {
        const state = this.#issued.get(launch);
        if (!state || state.consumed)
            throw Error('plugin_launch_invalid');
        state.consumed = true;
        let intent: PersonalProcessIntent;
        try {
            this.#assert(state.request);
            this.#registry.resolveDependencies(state.request.selection);
            const verified=state.verifyNative?.();
            if(verified) {
                await verified;
                this.#assert(state.request);
                this.#registry.resolveDependencies(state.request.selection);
            }
            intent = arm();
            state.intent = intent;
            state.armed = true;
        }
        catch (e) {
            await state.cleanup();
            throw e;
        }
        const host = this.#host(state.policy);
        const saturation = state.request.purpose === 'twin_stream' ? new AbortController() : undefined;
        const bytes = { stdout: 0, stderr: 0 };
        const threshold = Math.max(1, Math.floor((outputLimitBytes ?? 65_536) / 2));
        const observer = saturation ? (stream: 'stdout' | 'stderr', chunk: string) => {
            const observed = onOutput?.(stream,chunk);
            bytes[stream] += Buffer.byteLength(chunk);
            if (bytes[stream] >= threshold) { state.saturated = true; saturation.abort(); }
            return observed;
        } : onOutput;
        const signal = saturation ? AbortSignal.any([state.request.signal,saturation.signal]) : state.request.signal;
        try {
            let result = await host.run({ intent, runId: `plugin-${randomUUID()}`, signal, deadlineAt: state.deadline, prepared: state.prepared, ...(observer ? { onOutput: observer } : {}), ...(outputLimitBytes === undefined ? {} : { outputLimitBytes }) });
            if (result.cleanup !== 'confirmed')
                result = await host.reconcile(intent);
            return await this.#finalize(state,result);
        }
        catch (e) {
            if (e instanceof PersonalProcessHostError && ['INVALID_INPUT', 'NOT_READY', 'CANCELLED', 'START_DENIED'].includes(e.code)) {
                this.store.acknowledgeClaimClosed(intent);
                await state.cleanup();
                state.armed = false;
            }
            throw e;
        }
    }
    /** Every confirmed closure, including a later reconcile, passes the same receipt gate. */
    async #finalize(state: PrivateLaunch, outcome: PersonalProcessOutcome): Promise<PersonalProcessOutcome> {
        let result = outcome;
        if (state.saturated && result.cleanup === 'confirmed') result = { ...result, truncated: true, publicError: 'STREAM_OUTPUT_SATURATED' };
        if (result.cleanup === 'confirmed') {
            await state.cleanup();
            state.armed = false;
            if (state.request.purpose === 'twin_stop') {
                const id = state.request.argv[2]!;
                const receipt = `cancelled personal subscription ${id}; `;
                if (result.processStatus === 'completed' && result.returncode === 0 && !result.truncated && result.authority === 'valid'
                  && ['personal bus still running', 'personal bus stopped', 'personal bus is not running'].some(end => result.stdout.trim() === receipt + end)) {
                    this.store.acknowledgeTwinStop(state.request.claim,id);
                } else result = { ...result, cleanup: 'pending', publicError: 'STREAM_CLEANUP_UNVERIFIED' };
            }
        }
        state.result = result;
        return result;
    }
    async reconcilePrepared(launch: IssuedLaunch): Promise<PersonalProcessOutcome> {
        const state = this.#issued.get(launch);
        if (!state?.intent)
            throw Error('plugin_launch_invalid');
        if (!state.armed && state.result)
            return state.result;
        const result = await this.#host(state.policy).reconcile(state.intent);
        return await this.#finalize(state,result);
    }
    async shutdown() { await this.#service?.shutdown(); }
}
