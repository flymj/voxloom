import { join } from 'node:path';
import type { PluginCommandAdapter } from '../../../src/plugins/command-host.ts';
import { accountCredentialRoot, assertCommandArguments, browserEnvironment, readPrivateText, launch } from '../../shared/command-utils.ts';
export function createCommandAdapter(): PluginCommandAdapter {
    return { async prepare(ctx, argv) {
            assertCommandArguments(argv);
            const root = accountCredentialRoot(ctx);
            if (ctx.launchScope.purpose === 'command') {
                if (['alias', 'extension', 'extensions'].includes(argv[0]!))
                    throw Error('github_host_extension_unavailable');
                if (argv[0] === 'auth' && (argv[1] !== 'status' || argv.some(a => a.split('=', 1)[0] === '--show-token' || /^-[^-]*t/.test(a))))
                    throw Error('github_auth_managed_in_accounts');
                try {
                    const text = readPrivateText(root, 'config/config.yml');
                    const cfg = text ? Bun.YAML.parse(text) as {
                        aliases?: Record<string, unknown>;
                    } : null;
                    if (cfg?.aliases && Object.keys(cfg.aliases).some(a => { const words = a.split(/\s+/).filter(Boolean); return words.length > 0 && words.every((word, i) => argv[i] === word); }))
                        throw Error('github_host_extension_unavailable');
                }
                catch (e) {
                    if ((e as Error).message === 'github_host_extension_unavailable')
                        throw e;
                    throw Error('github_config_invalid');
                }
            }
            const masks = () => { try {
                const text = readPrivateText(root, 'config/hosts.yml');
                const hosts = text ? Bun.YAML.parse(text) as Record<string, {
                    oauth_token?: unknown;
                    users?: Record<string, {
                        oauth_token?: unknown;
                    }>;
                }> : {};
                return Object.values(hosts).flatMap(h => [h.oauth_token, ...Object.values(h.users ?? {}).map(u => u.oauth_token)]).filter((v): v is string => typeof v === 'string' && v.length > 0);
            }
            catch {
                return [];
            } };
            return launch(ctx, argv, { ...browserEnvironment(ctx), GH_CONFIG_DIR: join(root, 'config'), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1' }, masks);
        } };
}
