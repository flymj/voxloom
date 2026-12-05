import { packageForSlot } from '../accounts/personal-tools/dws-connections.ts';
import { PluginCommandHost } from './command-host.ts';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isAsyncFunction, isPromise, isProxy } from 'node:util/types';
import { fail, fields } from '../accounts/personal-tools/control-validation.ts';
import type { PersonalControlStore, PluginClaimCapture } from '../accounts/personal-tools/control-store.ts';
import type { PersonalCredentialDirs } from '../accounts/personal-tools/credential-dirs.ts';
import type { PersonalAccountView, PersonalProviderClaim, PersonalProcessIntent } from '../accounts/personal-tools/model.ts';
import type { PersonalProcessHost, PersonalProcessOutcome } from '../accounts/personal-tools/process-host.ts';
import type { PluginAuthAdapter, PluginAuthContext, PluginAuthInputValidator, PluginAuthPrompt, PluginAuthSessionView, PluginAuthStep } from './auth-contract.ts';
import type { ResolvedPluginDependency } from './dependencies.ts';
import { pluginRelativePathSchema, type PluginId, type PluginResourceSelection, type StoredPluginPackage } from './model.ts';
import { PluginRegistry } from './registry.ts';
const ASYNC_PROTOTYPE = Object.getPrototypeOf(async () => { });
export interface PluginLaunchRequest {
    userId: string;
    pluginId: PluginId;
    /** The host-validated account slot. Only this slot owns the credential directory. */
    credentialProvider: string;
    generation: number;
    config: Record<string, string | boolean>;
    selection: PluginResourceSelection;
    dependencies: Record<string, ResolvedPluginDependency>;
    argv: readonly string[];
}
/** Trusted composition port, replaced by package command preparation in Task 5. */
export interface PluginAccountHostOptions {
    dirs: PersonalCredentialDirs;
    processHost: PersonalProcessHost;
    commandHost?: PluginCommandHost;
    lifetimeMs?: number;
    abortOperations?:(userId:string,pluginId:string)=>Promise<void>;
    /** Trusted listener owner; resolves only after its processes are positively closed. */
    drainTwinStreams?:(userId:string,pluginId:string)=>Promise<void>;
    beginTwinChange?:(userId:string,pluginId:string,mode:'authorize'|'check'|'revoke')=>Promise<()=>void>;
    prepare?(request: PluginLaunchRequest): {
        command: string[];
        environment: Record<string, string>;
        cwd: string;
    };
    shutdown?(): Promise<void>;
}
interface InputSlot {
    step: PluginAuthStep;
    validator?: PluginAuthInputValidator;
    resolve(value: string): void;
    reject(error: Error): void;
    validating: boolean;
    violated: boolean;
}
interface Work {
    user: string;
    pluginId: PluginId;
    generation: number;
    claim: PersonalProviderClaim;
    capture: PluginClaimCapture;
    controller: AbortController;
    deadline: number;
    pending: boolean;
    sequence: number;
    arm(): PersonalProcessIntent;
    done: Promise<void>;
    processes: Set<Promise<PersonalProcessOutcome>>;
    adapter?: PluginAuthAdapter;
}
interface Login extends Work {
    sessionId: string;
    attemptId: string;
    previous: number;
    phase: 'starting' | 'awaiting_user' | 'verifying';
    step: PluginAuthStep | null;
    revision: number;
    slot: InputSlot | null;
    success: boolean;
    allocated: boolean;
}
/** One provider-neutral lifecycle. Every launch is tied to a durable captured resource selection. */
export class PluginAccountHost {
    readonly #revokes = new Map<string, {
        controller: AbortController;
        done: Promise<PersonalAccountView>;
    }>();
    readonly #runs = new Map<string, Login>();
    readonly #checks = new Map<string, Work>();
    readonly #registry: PluginRegistry;
    constructor(readonly store: PersonalControlStore, readonly options: PluginAccountHostOptions) { this.#registry = new PluginRegistry(store.plugins()); }
    #key(user: string, p: string) { return `${user}:${p}`; }
    #account(user: string, p: string): PersonalAccountView { const a = this.store.accounts(user).find(a => a.provider === p); if (!a)
        fail('NOT_FOUND'); return a; }
    #abort(run: Work) { run.controller.abort(); if ('slot' in run)
        this.#settle(run as Login); }
    #settle(run: Login) { const slot = run.slot; run.slot = null; run.step = null; slot?.reject(new Error('Authentication stopped')); }
    async #beginTwinChange(user: string, plugin: string, mode: 'authorize'|'check'|'revoke'): Promise<() => void> {
        if (this.options.beginTwinChange) return this.options.beginTwinChange(user, plugin, mode);
        await this.options.drainTwinStreams?.(user, plugin);
        return () => {};
    }
    #assert(run: Work) { const slot = ('slot' in run ? (run as Login).slot : null); if (slot?.validating) {
        slot.violated = true;
        fail('CONFLICT');
    } if (run.controller.signal.aborted || Date.now() >= run.deadline)
        fail('CONFLICT'); this.store.assertPluginClaim(run.claim); }
    async authorize(user: string, pluginId: PluginId): Promise<PluginAuthSessionView> {
        const key = this.#key(user, pluginId);
        const old = this.#runs.get(key);
        if (old)
            return this.session(user, old.sessionId);
        this.store.accounts(user); // Validate owner before invoking the trusted lifecycle hook.
        const release = await this.#beginTwinChange(user,pluginId,'authorize');
        let transferred = false;
        try {
        // Another caller may have created the shared session while the listener drained.
        const existing = this.#runs.get(key);
        if (existing) return this.session(user, existing.sessionId);
        const previous = this.store.accounts(user).find(a => a.provider === pluginId)?.generation ?? 0;
        const { session, claim } = this.store.reserveAuthSession(user, pluginId, Math.min(900000,this.options.lifetimeMs ?? 900000));
        const capture = this.store.claimPluginResources(claim);
        if (!capture)
            fail('UNAVAILABLE');
        const run: Login = { user, pluginId, generation: session.generation, claim, capture, controller: new AbortController(), deadline: session.deadline, pending: false, sequence: 0,
            arm: () => this.store.armCandidate(claim, session.attemptId, session.generation), done: Promise.resolve(), processes: new Set(), sessionId: session.sessionId, attemptId: session.attemptId,
            previous, phase: 'starting', step: null, revision: 0, slot: null, success: false, allocated: false };
        this.#runs.set(key, run);
        run.done = this.#login(run).finally(release); transferred = true;
        return this.session(user, session.sessionId);
        } finally { if (!transferred) release(); }
    }
    session(user: string, id: string): PluginAuthSessionView {
        const record = this.store.readAuthSession(user, id);
        const run = this.#runs.get(this.#key(user, record.provider));
        if (record.status !== 'active' && run?.sessionId === id)
            this.#abort(run);
        return { sessionId: id, pluginId: record.provider, expiresAt: record.deadline, errorCode: record.errorCode,
            status: record.status === 'active' ? run?.phase ?? 'starting' : record.status === 'completed' ? 'connected' : record.status,
            step: record.status === 'active' && run?.sessionId === id ? run.step : null };
    }
    #input(user: string, id: string, stepId: string, revision: number): {
        run: Login;
        slot: InputSlot;
    } {
        const view = this.session(user, id);
        const run = this.#runs.get(this.#key(user, view.pluginId));
        if (run?.slot?.validating) {
            run.slot.violated = true;
            fail('CONFLICT');
        }
        if (!run || run.sessionId !== id || view.status !== 'awaiting_user' || !run.slot || run.slot.validating || run.slot.step.id !== stepId || run.slot.step.revision !== revision || Date.now() >= run.slot.step.expiresAt)
            fail('CONFLICT');
        this.#assert(run);
        return { run, slot: run.slot };
    }
    async submitInput(user: string, id: string, stepId: string, revision: number, value: string): Promise<PluginAuthSessionView> {
        const { run, slot } = this.#input(user, id, stepId, revision);
        if (typeof value !== 'string' || value.length > 16384 || !value.isWellFormed())
            fail('INVALID_INPUT');
        slot.validating = true;
        slot.violated = false;
        try {
            const result = slot.validator?.(value) as unknown;
            if (isPromise(result))
                void Promise.prototype.then.call(result, undefined, () => { });
            if (result !== undefined || slot.violated)
                fail('INVALID_INPUT');
        }
        catch {
            slot.validating = false;
            fail('INVALID_INPUT');
        }
        slot.validating = false;
        // No await from the first owner/slot check to the second authority check and consumption.
        const current = this.#input(user, id, stepId, revision);
        if (current.slot !== slot)
            fail('CONFLICT');
        run.slot = null;
        run.step = null;
        run.phase = 'verifying';
        slot.resolve(value);
        return this.session(user, id);
    }
    /** Private old-HTTP timing bridge. The optional adapter method joins relay only, never login. */
    async joinInputCompletion(user: string, id: string): Promise<void> {
        const view = this.session(user, id);
        const adapter = this.#runs.get(this.#key(user, view.pluginId))?.adapter as (PluginAuthAdapter & {
            joinInputCompletion?: () => Promise<void>;
        }) | undefined;
        await adapter?.joinInputCompletion?.();
    }
    async cancel(user: string, id: string): Promise<void> {
        const record = this.store.readAuthSession(user, id);
        this.store.stopAuthSession(user, id, 'cancelled', null);
        const run = this.#runs.get(this.#key(user, record.provider));
        if (run?.sessionId === id) {
            this.#abort(run);
            await run.done;
        }
    }
    async #untilStopped<T>(run:Work,operation:Promise<T>):Promise<T> {
        let stop!:()=>void;
        const cancelled=new Promise<never>((_,reject)=>{stop=()=>reject(new Error('Authentication stopped'));if(run.controller.signal.aborted)stop();else run.controller.signal.addEventListener('abort',stop,{once:true});});
        try{return await Promise.race([operation,cancelled]);}
        finally{run.controller.signal.removeEventListener('abort',stop);}
    }
    async #load(run: Work): Promise<StoredPluginPackage> {
        this.#assert(run);
        if (run.capture.selection.ref.pluginId !== packageForSlot(run.pluginId)) fail('CONFLICT');
        const pkg = await this.#registry.resolve(run.capture.selection.ref);
        this.#assert(run);
        if (!pkg.definition.auth)
            fail('UNAVAILABLE');
        const module = await import(pathToFileURL(join(pkg.root, pkg.definition.auth.adapter)).href);
        this.#assert(run);
        if (typeof module.createAuthAdapter !== 'function')
            fail('UNAVAILABLE');
        run.adapter = module.createAuthAdapter();
        if (!run.adapter || !['login', 'check', 'disconnect'].every(k => typeof (run.adapter as any)[k] === 'function'))
            fail('UNAVAILABLE');
        return pkg;
    }
    #watch(run: Work) {
        const timer = setInterval(() => { try {
            if ('step' in run && (run as Login).step && Date.now() >= (run as Login).step!.expiresAt) {
                this.store.stopAuthSession(run.user, (run as Login).sessionId, 'expired', null);
                throw Error();
            }
            this.#assert(run);
        }
        catch {
            this.#abort(run);
        } }, 25);
        timer.unref();
        return timer;
    }
    async #login(run: Login) {
        const timer = this.#watch(run);
        try {
            const pkg = await this.#untilStopped(run,this.#load(run));
            try{this.options.dirs.createGenerationDir(run.user,run.pluginId,run.generation);}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw Error(failureCode(run.pluginId,'credential_dir_exists'));throw error;}
            run.allocated = true;
            this.options.dirs.ensureGenerationDir(run.user, run.pluginId, run.generation);
            const identity = await this.#untilStopped(run,run.adapter!.login(this.#context(run, pkg, run)));
            this.#assert(run);
            run.phase = 'verifying';
            this.store.activateCandidate(run.claim, run.attemptId, run.generation, identity, run.capture.capabilities.map(id => ({ id, ready: true, reason: null })));
            run.success = true;
            if (run.previous > 0) {
                this.options.dirs.removeGenerationDir(run.user, run.pluginId, run.previous);
                this.store.releaseBindingPluginResources(run.user, run.pluginId, run.previous);
            }
        }
        catch (error) {
            try {
                const record = this.store.readAuthSession(run.user, run.sessionId);
                if (record.status === 'active')
                    this.store.stopAuthSession(run.user, run.sessionId, 'failed', run.pending ? failureCode(run.pluginId, 'cleanup_pending') : safeCode(error, run.pluginId));
            }
            catch { }
        }
        finally {
            clearInterval(timer);
            this.#abort(run);
            await Promise.allSettled([...run.processes]);
            if (!run.pending) {
                if (!run.success) {
                    try {
                        this.store.cancelCandidate(run.claim, run.attemptId, run.generation);
                    }
                    catch { }
                    try {
                        if (run.allocated)
                            this.options.dirs.removeGenerationDir(run.user, run.pluginId, run.generation);
                    }
                    catch {
                        run.pending = true;
                    }
                }
                if (!run.pending)
                    try {
                        this.store.releaseClaim(run.claim);
                    }
                    catch { }
            }
            this.#runs.delete(this.#key(run.user, run.pluginId));
        }
    }
    #context(run: Work, pkg: StoredPluginPackage, login?: Login): PluginAuthContext {
        const credentials = this.#credentials(run);
        return { signal: run.controller.signal, deadline: run.deadline, config: Object.freeze({ ...run.capture.config }), credentialGeneration: run.generation, credentials,
            run: (argv, observer) => this.#exec(run, argv, observer),
            publishStep: (prompt) => {
                this.#assert(run);
                if (!login)
                    fail('CONFLICT');
                const validated = validatePrompt(prompt, pkg, run.deadline);
                this.#settle(login);
                const step = Object.freeze({ ...validated, id: randomUUID(), revision: ++login.revision });
                login.step = step;
                login.phase = 'awaiting_user';
                return step;
            },
            consumeInput: (stepId, revision, validate) => {
                this.#assert(run);
                if (!login || !login.step || login.step.id !== stepId || login.step.revision !== revision || login.slot || Date.now() >= login.step.expiresAt)
                    fail('CONFLICT');
                if (validate !== undefined && (typeof validate !== 'function' || isProxy(validate) || isAsyncFunction(validate) || Object.getPrototypeOf(validate) === ASYNC_PROTOTYPE))
                    fail('INVALID_INPUT');
                const promise = new Promise<string>((resolve, reject) => { login.slot = { step: login.step!, resolve, reject, validating: false, violated: false, ...(validate ? { validator: validate } : {}) }; });
                void promise.catch(() => { });
                return promise;
            } };
    }
    #credentials(run: Pick<Work, 'user' | 'pluginId' | 'generation'>, assert = () => this.#assert(run as Work)): PluginAuthContext['credentials'] {
        const path = (relative: string, createParents = false) => {
            assert();
            if (!pluginRelativePathSchema.safeParse(relative).success)
                fail('INVALID_INPUT');
            let current = this.options.dirs.ensureGenerationDir(run.user, run.pluginId, run.generation).dir;
            const parts = relative.split('/');
            for (const part of parts.slice(0, -1)) {
                current = join(current, part);
                if (createParents)
                    try {
                        mkdirSync(current, { mode: 0o700 });
                    }
                    catch (error) {
                        if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
                            throw error;
                    }
                const stat = lstatSync(current);
                if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.())
                    fail('INVALID_INPUT');
            }
            return join(current, parts.at(-1)!);
        };
        return {
            readText: async (relative) => { let fd: number; try {
                fd = openSync(path(relative), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT')
                    return null;
                throw error;
            } try {
                const stat = fstatSync(fd);
                if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || stat.uid !== process.getuid?.())
                    fail('INVALID_INPUT');
                return readFileSync(fd, 'utf8');
            }
            finally {
                closeSync(fd);
            } },
            writeText: async (relative, text) => { if (typeof text !== 'string' || Buffer.byteLength(text) > 1024 * 1024)
                fail('INVALID_INPUT'); const fd = openSync(path(relative, true), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600); try {
                const stat = fstatSync(fd);
                if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.())
                    fail('INVALID_INPUT');
                ftruncateSync(fd, 0);
                writeFileSync(fd, text, { encoding: 'utf8' });
            }
            finally {
                closeSync(fd);
            } },
            mkdir: async (relative) => { const target = path(relative, true); try {
                mkdirSync(target, { mode: 0o700 });
            }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
                    throw error;
            } const stat = lstatSync(target); if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.())
                fail('INVALID_INPUT'); }
        };
    }
    #exec(run: Work, argv: readonly string[], onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void): Promise<PersonalProcessOutcome> {
        const job = this.#execute(run, argv, onOutput);
        run.processes.add(job);
        void job.then(() => run.processes.delete(job), () => run.processes.delete(job));
        return job;
    }
    async #execute(run: Work, argv: readonly string[], onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void): Promise<PersonalProcessOutcome> {
        this.#assert(run);
        if (!Array.isArray(argv) || argv.length > 1024 || argv.some(v => typeof v !== 'string' || v.includes('\0') || v.length > 16384))
            fail('INVALID_INPUT');
        if(this.options.commandHost){
            const launch=await this.options.commandHost.prepare({userId:run.user,pluginId:packageForSlot(run.pluginId),generation:run.generation,claim:run.claim,selection:run.capture.selection,config:{...run.capture.config},identity:('sessionId' in run)?null:this.store.accounts(run.user).find(a=>a.provider===run.pluginId)?.identity??null,purpose:('sessionId' in run)?'auth':'health',signal:run.controller.signal,deadline:run.deadline,argv});
            try {const result=await this.options.commandHost.runPrepared(launch,()=>{this.#assert(run);return run.arm();},onOutput);if(result.cleanup!=='confirmed'){run.pending=true;throw Error(`${run.pluginId}_cleanup_pending`);}return result;}
            catch(error){run.pending=this.store.inspectProviderClaim(run.user,run.pluginId)?.intents.length!==0;throw error;}
        }
        const dependencies = this.#registry.resolveDependencies(run.capture.selection);
        const prepared = this.options.prepare!({ userId: run.user, pluginId: packageForSlot(run.pluginId), credentialProvider: run.pluginId, generation: run.generation, config: { ...run.capture.config }, selection: run.capture.selection, dependencies, argv });
        const intent = run.arm();
        try {
            let result = await this.options.processHost.run({ intent, runId: `plugin-${randomUUID()}-${++run.sequence}`, signal: run.controller.signal, deadlineAt: run.deadline, prepared, ...(onOutput ? { onOutput } : {}) });
            if (result.cleanup !== 'confirmed')
                result = await this.options.processHost.reconcile(intent);
            if (result.cleanup !== 'confirmed') {
                run.pending = true;
                throw Error(`${run.pluginId}_cleanup_pending`);
            }
            return result;
        }
        catch (error) {
            run.pending = true;
            throw error;
        }
    }
    async check(user: string, p: PluginId): Promise<PersonalAccountView> {
        if (this.#account(user,p).state !== 'connected') fail('CONFLICT');
        const release = await this.#beginTwinChange(user,p,'check');
        try {
        const account = this.#account(user, p);
        if (account.state !== 'connected')
            fail('CONFLICT');
        const claim = this.store.claimProvider(user, p, 'health');
        const capture = this.store.claimPluginResources(claim);
        if (!capture)
            fail('UNAVAILABLE');
        const run: Work = { user, pluginId: p, generation: account.generation, claim, capture, controller: new AbortController(), deadline: Date.now() + 60000, pending: false, sequence: 0, arm: () => this.store.armHealth(claim, account.generation), done: Promise.resolve(), processes: new Set() };
        const timer = this.#watch(run);
        const job = (async () => { try {
            const pkg = await this.#untilStopped(run,this.#load(run));
            try {
                const result = await this.#untilStopped(run,run.adapter!.check(this.#context(run, pkg)));
                this.#assert(run);
                this.store.recordHealth(claim, account.generation, result);
            }
            catch (error) {
                if (!run.pending) {
                    this.#assert(run);
                    this.store.recordHealth(claim, account.generation, { status: 'unavailable', reason: safeCode(error, p).startsWith(`${packageForSlot(p)}_`) ? safeCode(error, p) : 'unavailable' });
                }
            }
        }
        finally {
            clearInterval(timer);
            this.#abort(run);
            await Promise.allSettled([...run.processes]);
            if (!run.pending)
                this.store.releaseClaim(claim);
        } })();
        run.done = job.catch(() => { });
        this.#checks.set(this.#key(user, p), run);
        try {
            await job;
        }
        finally {
            this.#checks.delete(this.#key(user, p));
        }
        return this.#account(user, p);
        } finally { release(); }
    }
    async revoke(user: string, p: PluginId): Promise<PersonalAccountView> {
        const key = this.#key(user, p);
        const ongoing = this.#revokes.get(key);
        if (ongoing)
            return ongoing.done;
        const account = this.#account(user, p);
        const capture = this.store.bindingPluginResources(user, p, account.generation);
        // Revoke business authority before any import, adapter call, cancellation join or filesystem I/O.
        const fence = this.store.beginRevoke(user, p);
        const run = this.#runs.get(key), check = this.#checks.get(key);
        if (run)
            this.#abort(run);
        if (check)
            this.#abort(check);
        const controller = new AbortController();
        const deadline = Date.now() + 60000;
        const job = (async () => {
            const release = await this.#beginTwinChange(user,p,'revoke');
            try {
            await Promise.all([run?.done, check?.done,this.options.abortOperations?.(user,p)]);
            if (this.store.hasUnreleasedProviderClaim(user, p))
                fail('CONFLICT');
            this.store.assertPluginRevoke(user, p, fence.generation);
            const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
            timer.unref();
            try {
                if (capture && account.generation > 0) {
                    const assert = () => { if (controller.signal.aborted || Date.now() >= deadline)
                        fail('CONFLICT'); this.store.assertPluginRevoke(user, p, fence.generation); };
                    const denied = () => { throw Error('plugin_disconnect_execution_unsupported'); };
                    const context: PluginAuthContext = { signal: controller.signal, deadline, config: Object.freeze({ ...capture.config }), credentialGeneration: account.generation,
                        credentials: this.#credentials({ user, pluginId: p, generation: account.generation }, assert), run: async () => denied(), publishStep: denied, consumeInput: async () => denied() };
                    const disconnect = (async () => {
                        if (capture.selection.ref.pluginId !== packageForSlot(p)) fail('CONFLICT');
                        const pkg = await this.#registry.resolve(capture.selection.ref);
                        assert();
                        if (!pkg.definition.auth)
                            return;
                        const module = await import(pathToFileURL(join(pkg.root, pkg.definition.auth.adapter)).href);
                        assert();
                        const adapter = module.createAuthAdapter() as PluginAuthAdapter;
                        await adapter.disconnect(context);
                    })();
                    const stopped = new Promise<void>(resolve => { if (controller.signal.aborted)
                        resolve();
                    else
                        controller.signal.addEventListener('abort', () => resolve(), { once: true }); });
                    // Local cleanup is unconditional after closure proof. Failed/missing adapters cannot restore authority.
                    await Promise.race([disconnect, stopped]);
                }
            }
            catch { /* A fixed local revoke never depends on provider output or availability. */ }
            finally {
                clearTimeout(timer);
                controller.abort();
            }
            this.store.assertPluginRevoke(user, p, fence.generation);
            this.options.dirs.removeProviderDirs(user, p);
            this.store.finishRevoke(user, p, fence.generation);
            return this.#account(user, p);
            } finally { release(); }
        })();
        this.#revokes.set(key, { controller, done: job });
        try {
            return await job;
        }
        finally {
            this.#revokes.delete(key);
        }
    }
    async drain() { const revokes = [...this.#revokes.values()]; for (const revoke of revokes)
        revoke.controller.abort(); const runs = [...this.#runs.values()], checks = [...this.#checks.values()]; for (const run of runs) {
        try {
            this.store.stopAuthSession(run.user, run.sessionId, 'cancelled', null);
        }
        catch { }
        this.#abort(run);
    } for (const check of checks)
        this.#abort(check); await Promise.all([...runs, ...checks].map(r => r.done)); await Promise.allSettled(revokes.map(r => r.done)); await this.options.shutdown?.(); }
}
function failureCode(p:string,suffix:string):string {
    const code=`${packageForSlot(p)}_${suffix}`;
    return /^[a-z][a-z0-9_]{0,63}$/.test(code)?code:`plugin_${suffix}`;
}
function safeCode(error: unknown, p: string):string {
    p=packageForSlot(p);
    return error instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(error.message) && new RegExp(`^${p}_[a-z0-9_]{1,48}$`).test(error.message) ? error.message : failureCode(p,'auth_failed');
}
function validatePrompt(prompt: PluginAuthPrompt, pkg: StoredPluginPackage, deadline: number): PluginAuthPrompt {
    const value = fields(prompt, prompt.kind === 'credential_input' ? ['kind', 'label', 'description', 'expiresAt'] : prompt.kind === 'browser_authorization' ? ['kind', 'authorizationUrl', 'acceptsCallback', 'expiresAt'] : Object.hasOwn(prompt, 'verificationUriComplete') ? ['kind', 'verificationUrl', 'userCode', 'verificationUriComplete', 'expiresAt'] : ['kind', 'verificationUrl', 'userCode', 'expiresAt']);
    if (!pkg.definition.auth?.kinds.includes(value.kind as any) || !Number.isSafeInteger(value.expiresAt) || Number(value.expiresAt) <= Date.now() || Number(value.expiresAt) > deadline)
        fail('INVALID_INPUT');
    const url = (v: unknown) => { if (typeof v !== 'string' || v.length > 8192 || !v.isWellFormed() || /[\x00-\x20\x7f]/.test(v))
        fail('INVALID_INPUT'); let parsed: URL; try {
        parsed = new URL(v);
    }
    catch {
        fail('INVALID_INPUT');
    } if (parsed.username || parsed.password || !pkg.definition.auth!.allowedAuthorizationOrigins.includes(parsed.origin))
        fail('INVALID_INPUT'); };
    if (value.kind === 'credential_input') {
        for (const text of [value.label, value.description])
            if (typeof text !== 'string' || !text.trim() || text.length > 4096 || /[\x00-\x1f\x7f]/.test(text))
                fail('INVALID_INPUT');
    }
    else if (value.kind === 'browser_authorization') {
        url(value.authorizationUrl);
        if (typeof value.acceptsCallback !== 'boolean')
            fail('INVALID_INPUT');
    }
    else {
        url(value.verificationUrl);
        if (value.verificationUriComplete !== undefined)
            url(value.verificationUriComplete);
        if (typeof value.userCode !== 'string' || !value.userCode || value.userCode.length > 256 || /[\x00-\x1f\x7f]/.test(value.userCode))
            fail('INVALID_INPUT');
    }
    return { ...value } as PluginAuthPrompt;
}
