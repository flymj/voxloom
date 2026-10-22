import type { PluginAuthAdapter, PluginAuthContext } from '../../../src/plugins/auth-contract.ts';
import type { PersonalExternalIdentity } from '../../../src/accounts/personal-tools/model.ts';
import { parseConnection, parseCredentials, validateToken } from '../protocol.ts';
async function identity(ctx: PluginAuthContext): Promise<PersonalExternalIdentity> {
    const stored = await ctx.credentials.readText('connection.json');
    if (!stored) throw Error('gerrit_credentials_missing');
    const connection = parseCredentials(stored);
    const result = await ctx.run(['api', 'accounts/self/detail']);
    if (result.processStatus !== 'completed' || result.returncode !== 0 || result.truncated) throw Error('gerrit_identity_failed');
    try {
        const value = JSON.parse(result.stdout);
        if (!Number.isSafeInteger(value._account_id) || value._account_id <= 0 || value.username !== connection.username) throw Error();
        const display = value.name || value.username;
        if (typeof display !== 'string' || !display || display.length > 256) throw Error();
        return { subjectId: String(value._account_id), displayName: display, organizationId: connection.baseUrl };
    } catch { throw Error('gerrit_identity_unparsed'); }
}
export function createAuthAdapter(): PluginAuthAdapter {
    return {
        async login(ctx) {
            const connection = parseConnection(ctx.config);
            const step = ctx.publishStep({ kind: 'credential_input', label: 'Gerrit HTTP token / HTTP password',
                description: '在 Gerrit 的 Settings → HTTP Credentials（旧版为 HTTP Password）生成 token，粘贴到这里。请勿填写网站登录密码。', expiresAt: ctx.deadline });
            const token = await ctx.consumeInput(step.id, step.revision, validateToken);
            ctx.signal.throwIfAborted();
            await ctx.credentials.writeText('connection.json', JSON.stringify({ ...connection, token }));
            return identity(ctx);
        },
        async check(ctx) { return { status: 'verified', identity: await identity(ctx), capabilities: [{ id: 'gerrit', ready: true, reason: null }] }; },
        async disconnect() { return { providerRevoked: false }; },
    };
}
