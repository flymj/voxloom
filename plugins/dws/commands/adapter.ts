import { join } from 'node:path';
import type { PluginCommandAdapter } from '../../../src/plugins/command-host.ts';
import { accountCredentialRoot, assertCommandArguments, baseEnvironment, launch } from '../../shared/command-utils.ts';
export function createCommandAdapter(): PluginCommandAdapter {
    return { async prepare(ctx, argv) {
            assertCommandArguments(argv, ctx.launchScope.purpose === 'auth');
            const purpose = ctx.launchScope.purpose;
            if (purpose === 'command' && argv[0] === 'auth' && !['whoami', 'status'].includes(argv[1] ?? ''))
                throw Error('dws_auth_managed_in_accounts');
            if (purpose !== 'auth' && argv.some(a => a.split('=', 1)[0] === '--profile'))
                throw Error('dws_profile_override_forbidden');
            let args = [...argv];
            if (purpose === 'health' || purpose === 'command') {
                const principal = ctx.identity;
                const part = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,127}$/;
                if (!principal?.organizationId || !part.test(principal.organizationId) || !part.test(principal.subjectId))
                    throw Error('dws_identity_invalid');
                args = ['--profile', `${principal.organizationId}:${principal.subjectId}`, ...argv];
            }
            const root = accountCredentialRoot(ctx);
            return launch(ctx, args, { ...baseEnvironment(ctx), DWS_CONFIG_DIR: join(root, 'config'), DWS_KEYCHAIN_DIR: join(root, 'keychain'), DWS_DISABLE_KEYCHAIN: '1' });
        } };
}
