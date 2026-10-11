import { join } from 'node:path';
import type { PluginCommandAdapter } from '../../../src/plugins/command-host.ts';
import { accountCredentialRoot, assertCommandArguments, browserEnvironment, privateDirectory, launch } from '../../shared/command-utils.ts';
export function createCommandAdapter(): PluginCommandAdapter {
    return { async prepare(ctx, argv) {
            assertCommandArguments(argv);
            if (ctx.launchScope.purpose === 'command' && argv[0] === 'auth' && !['whoami', 'status'].includes(argv[1] ?? ''))
                throw Error('a1_auth_managed_in_accounts');
            const path = join(accountCredentialRoot(ctx), 'a1');
            privateDirectory(path);
            return launch(ctx, argv, { ...browserEnvironment(ctx), A1_CONFIG_DIR: path, A1_AUTH_PROVIDER: 'buc', A1_NO_UPDATE_CHECK: '1', A1_NO_TELEMETRY: '1' });
        } };
}
