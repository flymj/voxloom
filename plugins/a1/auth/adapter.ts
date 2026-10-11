import type { PluginAuthAdapter, PluginAuthContext } from '../../../src/plugins/auth-contract.ts';
import type { PersonalExternalIdentity } from '../../../src/accounts/personal-tools/model.ts';
import type { PersonalProcessOutcome } from '../../../src/accounts/personal-tools/process-host.ts';
import { parseA1AuthorizationOutput, validateA1Callback } from './protocol.ts';
export function parseA1Identity(output: string): PersonalExternalIdentity {
    const value = JSON.parse(output);
    const subject = value.emp_id, display = value.name || value.nickname || value.account;
    if (typeof subject !== 'string' || !subject || typeof display !== 'string' || !display || display.length > 256)
        throw Error('a1_identity_unparsed');
    return { subjectId: subject, displayName: display, organizationId: null };
}
function clean(result: PersonalProcessOutcome, phase: string) { if (result.processStatus !== 'completed' || result.returncode !== 0 || result.truncated)
    throw Error(`a1_${phase}_${result.returncode === null ? result.processStatus : 'exit_' + result.returncode}`); }
async function identity(ctx: PluginAuthContext) { const result = await ctx.run(['auth', 'whoami', '--format', 'json']); clean(result, 'identity'); try {
    return parseA1Identity(result.stdout);
}
catch {
    throw Error('a1_identity_unparsed');
} }
export function createAuthAdapter(): PluginAuthAdapter & {
    joinInputCompletion(): Promise<void>;
} {
    let relay: Promise<void> = Promise.resolve();
    return {
        async login(ctx) {
            let buffer = '', published = false, accepted = false;
            let relayFailure!: (error: Error) => void;
            const failed = new Promise<never>((_, reject) => { relayFailure = reject; });
            void failed.catch(() => { });
            const login = ctx.run(['auth', 'login', '--buc', '--format', 'json'], (_stream, chunk) => {
                buffer += chunk;
                if (buffer.length > 32768)
                    throw Error('a1_auth_output_too_large');
                if (published)
                    return;
                const start = buffer.indexOf('Opening browser for BUC login...'), end = buffer.indexOf('Waiting for authorization...');
                if (start < 0 || end < start)
                    return;
                let challenge;
                try {
                    challenge = parseA1AuthorizationOutput('0.2.72', buffer.slice(start, end + 'Waiting for authorization...'.length));
                }
                catch {
                    throw Error('a1_auth_protocol_unsupported');
                }
                published = true;
                const step = ctx.publishStep({ kind: 'browser_authorization', authorizationUrl: challenge.authorizationUrl, acceptsCallback: true, expiresAt: ctx.deadline });
                // Register input synchronously inside the output observer. Never return a promise to the observer.
                const input = ctx.consumeInput(step.id, step.revision, value => { validateA1Callback(challenge, value); });
                relay = input.then(async (value) => {
                    accepted = true;
                    ctx.signal.throwIfAborted();
                    const fields = validateA1Callback(challenge, value);
                    const query = new URLSearchParams(fields);
                    try {
                        const response = await fetch(`${challenge.redirectUri}?${query}`, { redirect: 'error', signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(5000)]) });
                        if (!response.ok)
                            throw Error();
                    }
                    catch {
                        throw Error('a1_callback_failed');
                    }
                });
                void relay.catch(() => relayFailure(Error('a1_callback_failed')));
            });
            const result = await Promise.race([login, failed]);
            clean(result, 'login');
            if (accepted)
                await relay;
            return identity(ctx);
        },
        async check(ctx) { return { status: 'verified', identity: await identity(ctx), capabilities: [{ id: 'a1', ready: true, reason: null }, { id: 'acode', ready: true, reason: null }] }; },
        async disconnect() { return { providerRevoked: false }; },
        async joinInputCompletion() { try {
            await relay;
        }
        catch { /* The host records the fixed auth failure. */ } }
    };
}
