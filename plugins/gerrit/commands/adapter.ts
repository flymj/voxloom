import { join } from 'node:path';
import type { PluginCommandAdapter } from '../../../src/plugins/command-host.ts';
import { accountCredentialRoot, baseEnvironment, launch, readPrivateText } from '../../shared/command-utils.ts';
import { apiUrl, parseArguments, parseCredentials } from '../protocol.ts';
export function createCommandAdapter(): PluginCommandAdapter {
    return { async prepare(ctx, argv) {
        const root = accountCredentialRoot(ctx);
        const stored = readPrivateText(root, 'connection.json');
        if (!stored) throw Error('gerrit_credentials_missing');
        const credentials = parseCredentials(stored), request = parseArguments(argv);
        if (request) apiUrl(credentials.baseUrl, request.endpoint);
        const script = ctx.dependencies.script;
        if (!script || script.executable) throw Error('gerrit_script_missing');
        const masks = () => [credentials.token, Buffer.from(`${credentials.username}:${credentials.token}`).toString('base64')];
        return launch(ctx, [script.path, ...argv], { ...baseEnvironment(ctx), GERRIT_CREDENTIAL_FILE: join(root, 'connection.json') }, masks);
    } };
}
