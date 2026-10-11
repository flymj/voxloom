import type { PluginAuthAdapter, PluginAuthContext } from '../../../src/plugins/auth-contract.ts';
import type { PersonalExternalIdentity } from '../../../src/accounts/personal-tools/model.ts';
import type { PersonalProcessOutcome } from '../../../src/accounts/personal-tools/process-host.ts';
export function parseGithubIdentity(output: string): PersonalExternalIdentity {
    const value = JSON.parse(output), subject = value.id, display = value.login;
    if ((typeof subject !== 'string' && !(typeof subject === 'number' && Number.isSafeInteger(subject))) || !String(subject) || typeof display !== 'string' || !display || display.length > 256)
        throw Error('github_identity_unparsed');
    return { subjectId: String(subject), displayName: display, organizationId: null };
}
export function parseGithubCode(output: string): string | null { return /(?:one-time code|code)\s*:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(output)?.[1]?.toUpperCase() ?? null; }
function clean(result: PersonalProcessOutcome, phase: string) { if (result.processStatus !== 'completed' || result.returncode !== 0 || result.truncated)
    throw Error(`github_${phase}_${result.returncode === null ? result.processStatus : 'exit_' + result.returncode}`); }
async function identity(ctx: PluginAuthContext) { const result = await ctx.run(['api', '--hostname', 'github.com', 'user']); clean(result, 'identity'); try {
    return parseGithubIdentity(result.stdout);
}
catch {
    throw Error('github_identity_unparsed');
} }
export function createAuthAdapter(): PluginAuthAdapter {
    return {
        async login(ctx) {
            let buffer = '', published = false;
            const result = await ctx.run(['auth', 'login', '--web', '--hostname', 'github.com', '--git-protocol', 'https', '--insecure-storage', '--skip-ssh-key'], (_stream, chunk) => {
                buffer += chunk;
                if (buffer.length > 32768)
                    throw Error('github_auth_output_too_large');
                if (published)
                    return;
                const code = parseGithubCode(buffer);
                if (code) {
                    published = true;
                    ctx.publishStep({ kind: 'device_code', verificationUrl: 'https://github.com/login/device', userCode: code, expiresAt: ctx.deadline });
                }
            });
            clean(result, 'login');
            return identity(ctx);
        },
        async check(ctx) { return { status: 'verified', identity: await identity(ctx), capabilities: [{ id: 'github', ready: true, reason: null }] }; },
        async disconnect() { return { providerRevoked: false }; }
    };
}
