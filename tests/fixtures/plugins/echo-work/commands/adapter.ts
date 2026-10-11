import { join } from 'node:path';
import type { PluginCommandAdapter } from '../../../../../src/plugins/command-host.ts';

declare const ECHO_WORK_FIXTURE_VERSION: '1.0.0' | '2.0.0';

export function createCommandAdapter(): PluginCommandAdapter {
    return { async prepare(ctx, argv) {
        if (ctx.signal.aborted || Date.now() >= ctx.deadline)
            throw Error('echo_work_command_cancelled');
        const root = ctx.launchScope.credentialRoot;
        if (ctx.launchScope.purpose !== 'command' || !ctx.identity || root === null || ctx.credentialGeneration === null)
            throw Error('echo_work_identity_required');
        const [command, ...args] = argv;
        if (!(command === 'echo' || (command === 'whoami' && args.length === 0)
            || (ECHO_WORK_FIXTURE_VERSION === '2.0.0' && command === 'summarize' && args.length === 0)))
            throw Error('echo_work_command_unavailable');
        const code = ctx.dependencies['cli-code'];
        if (!code || code.source !== 'package' || code.executable)
            throw Error('echo_work_cli_asset_missing');
        const prepared = ctx.launchScope.prepare({ dependencyId: 'runtime', argv: [code.path, ...argv],
            environment: { HOME: join(root, 'home'), TMPDIR: ctx.launchScope.temporaryRoot ?? root, ECHO_WORK_IDENTITY: JSON.stringify(ctx.identity) },
            cwd: join(root, 'home') });
        return { prepared, deadlineAt: ctx.deadline, cleanup() {}, credentialMasks: [] };
    } };
}
