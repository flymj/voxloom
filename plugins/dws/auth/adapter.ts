import type { PluginAuthAdapter } from '../../../src/plugins/auth-contract.ts';
import { createDwsDevicePromptParser, parseDwsLoginResult, parseDwsProfileList, parseDwsGetSelf } from './protocol.ts';
const caps = [{ id: 'dws', ready: true, reason: null }];
function clean(r: {
    processStatus: string;
    returncode: number | null;
    truncated: boolean;
}, code: string) { if (r.processStatus !== 'completed' || r.returncode !== 0 || r.truncated)
    throw Error(code); }
export function createAuthAdapter(): PluginAuthAdapter {
    return {
        async login(ctx) {
            const parser = createDwsDevicePromptParser();
            let published = false;
            const login = await ctx.run(['auth', 'login', '--device', '--no-browser', '--format', 'json'], (stream, chunk) => {
                if (stream !== 'stderr')
                    return;
                parser.push(chunk);
                const failure = parser.failure();
                if (failure)
                    throw Error(failure);
                const challenge = parser.challenge();
                if (challenge && !published) {
                    published = true;
                    ctx.publishStep({ kind: 'device_code', verificationUrl: challenge.verificationUrl, userCode: challenge.userCode, verificationUriComplete: challenge.verificationCompleteUrl, expiresAt: Math.min(ctx.deadline, Date.now() + challenge.expiresInSeconds * 1000) });
                }
            });
            if (parser.failure())
                throw Error(parser.failure()!);
            clean(login, 'dws_login_failed');
            const logged = parseDwsLoginResult(login.stdout);
            if (!logged.ok)
                throw Error('dws_login_failed');
            if (!published)
                throw Error('dws_prompt_missing');
            const profiles = await ctx.run(['profile', 'list', '--format', 'json']);
            clean(profiles, 'dws_profile_failed');
            const listed = parseDwsProfileList(profiles.stdout);
            if (!listed.ok)
                throw Error(listed.code);
            const { corpId, userId, selector, organizationName, userName } = listed.selected;
            if ((logged.corpId !== undefined && logged.corpId !== corpId) || (logged.userId !== undefined && logged.userId !== userId))
                throw Error('dws_identity_mismatch');
            const self = await ctx.run(['--profile', selector, 'contact', 'user', 'get-self', '--format', 'json']);
            clean(self, 'dws_identity_failed');
            const parsed = parseDwsGetSelf(self.stdout, { corpId, userId, ...(userName ? {userName} : {}) });
            if (!parsed.ok)
                throw Error(parsed.code);
            if (!organizationName) return parsed.identity;
            // The selected profile's organization/user ids were checked against get-self above.
            const person = parsed.identity.displayName !== userId ? parsed.identity.displayName : "";
            const displayName = (person ? organizationName + " · " + person : organizationName).slice(0,256).replace(/[\uD800-\uDBFF]$/u,"");
            return {...parsed.identity,displayName,organizationName};
        },
        async check(ctx) {
            const status = await ctx.run(['auth', 'status', '--format', 'json']);
            if (status.processStatus !== 'completed' || status.returncode !== 0)
                return { status: 'unavailable' };
            const self = await ctx.run(['contact', 'user', 'get-self', '--format', 'json']);
            clean(self, 'dws_identity_failed');
            const parsed = parseDwsGetSelf(self.stdout);
            if (!parsed.ok)
                return { status: 'unavailable' };
            return { status: 'verified', identity: parsed.identity, capabilities: caps };
        }, async disconnect() { return { providerRevoked: false }; }
    };
}
