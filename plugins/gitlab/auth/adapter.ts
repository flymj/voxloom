import type { PluginAuthAdapter, PluginAuthContext } from '../../../src/plugins/auth-contract.ts';
import type { PersonalExternalIdentity } from '../../../src/accounts/personal-tools/model.ts';
import { parseConnection, parseCredentials, validateToken } from '../protocol.ts';
async function identity(ctx: PluginAuthContext): Promise<PersonalExternalIdentity> {
    const stored = await ctx.credentials.readText('connection.json');
    if (!stored) throw Error('gitlab_credentials_missing');
    const connection = parseCredentials(stored), result = await ctx.run(['api', 'user']);
    if (result.processStatus !== 'completed' || result.returncode !== 0 || result.truncated) throw Error('gitlab_identity_failed');
    try {
        const value = JSON.parse(result.stdout).data;
        if (!Number.isSafeInteger(value.id) || value.id <= 0 || typeof value.username !== 'string' || !value.username) throw Error();
        const display = value.name || value.username;
        if (typeof display !== 'string' || !display || display.length > 256) throw Error();
        return {subjectId: String(value.id), displayName: display, organizationId: connection.baseUrl};
    } catch { throw Error('gitlab_identity_unparsed'); }
}
export function createAuthAdapter(): PluginAuthAdapter {
    return {
        async login(ctx) {
            const connection = parseConnection(ctx.config);
            const step = ctx.publishStep({kind: 'credential_input', label: 'GitLab access token', description: '输入已授权的 GitLab access token；请勿输入网站登录密码。', expiresAt: ctx.deadline});
            const token = await ctx.consumeInput(step.id, step.revision, validateToken);
            ctx.signal.throwIfAborted();
            await ctx.credentials.writeText('connection.json', JSON.stringify({...connection, token}));
            return identity(ctx);
        },
        async check(ctx) { return {status: 'verified', identity: await identity(ctx), capabilities: [{id:'gitlab', ready:true, reason:null}]}; },
        async disconnect() { return {providerRevoked:false}; },
    };
}
