import { join } from 'node:path';
import type { PluginCommandAdapter } from '../../../src/plugins/command-host.ts';
import { accountCredentialRoot, baseEnvironment, launch, readPrivateText } from '../../shared/command-utils.ts';
import { apiUrl, parseArguments, parseCredentials } from '../protocol.ts';
export function createCommandAdapter(): PluginCommandAdapter {
    return { async prepare(ctx, argv) {
        const root = accountCredentialRoot(ctx), stored = readPrivateText(root, 'connection.json');
        if (!stored) throw Error('gitlab_credentials_missing');
        const credentials = parseCredentials(stored), request = parseArguments(argv);
        if (request) apiUrl(credentials.baseUrl, request.endpoint);
        const script = ctx.dependencies.script;
        if (!script || script.executable) throw Error('gitlab_script_missing');
        return launch(ctx, [script.path, ...argv], {...baseEnvironment(ctx), GITLAB_CREDENTIAL_FILE: join(root, 'connection.json')}, () => [credentials.token, JSON.stringify(credentials.token).slice(1, -1)]);
    } };
}
