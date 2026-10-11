import type { PluginAuthAdapter, PluginAuthContext } from '../../../../../src/plugins/auth-contract.ts';
import type { PersonalExternalIdentity } from '../../../../../src/accounts/personal-tools/model.ts';

function identity(ctx: PluginAuthContext): PersonalExternalIdentity {
    // This is a synthetic label, never host ownership or production account authority.
    const owner = ctx.config.fixtureOwner;
    if (typeof owner !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(owner))
        throw Error('echo_work_fixture_owner_invalid');
    if (ctx.signal.aborted || Date.now() >= ctx.deadline)
        throw Error('echo_work_auth_cancelled');
    return { subjectId: `echo-work:${owner}`, displayName: owner, organizationId: null };
}

export function createAuthAdapter(): PluginAuthAdapter {
    return {
        async login(ctx) {
            const result = identity(ctx);
            // The reserved .invalid URL is display-only; no browser, callback, or network is used.
            const step = ctx.publishStep({ kind: 'device_code', verificationUrl: 'https://echo-work.invalid/local', userCode: 'complete', expiresAt: ctx.deadline });
            await ctx.consumeInput(step.id, step.revision, value => {
                if (value !== 'complete') throw Error('echo_work_completion_invalid');
            });
            identity(ctx);
            await ctx.credentials.writeText('fixture-identity.json', JSON.stringify({ generation: ctx.credentialGeneration, identity: result }));
            return result;
        },
        async check(ctx) {
            const expected = identity(ctx);
            const stored = await ctx.credentials.readText('fixture-identity.json');
            if (!stored) throw Error('echo_work_identity_missing');
            const record = JSON.parse(stored);
            if (record.generation !== ctx.credentialGeneration || JSON.stringify(record.identity) !== JSON.stringify(expected))
                throw Error('echo_work_identity_mismatch');
            return { status: 'verified', identity: expected, capabilities: [{ id: 'echo-work.commands', ready: true, reason: null }] };
        },
        async disconnect() {
            // The host owns generation removal and claim/resource closure.
            return { providerRevoked: false };
        },
    };
}
