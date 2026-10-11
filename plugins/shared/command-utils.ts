import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginCommandContext } from '../../src/plugins/command-host.ts';
export function accountCredentialRoot(ctx: PluginCommandContext): string {
    const root=ctx.launchScope.credentialRoot;
    if(root===null || ctx.credentialGeneration===null)throw Error('plugin_credentials_missing');
    return root;
}
// Package policy remains enforced when a caller bypasses the legacy native transport.
const forbiddenArguments = new Set(['--profile', '--yes', '--config', '-y', '--assume-yes', '--no-confirm', '--skip-confirm', '--auto-confirm']);
export function assertCommandArguments(argv: readonly string[], allowAuthProfile = false): void {
    for (const arg of argv) {
        const flag = arg.split('=', 1)[0]!;
        if (forbiddenArguments.has(flag) && !(allowAuthProfile && flag === '--profile'))
            throw Error('native_cli_arg_forbidden');
    }
}
export function privateDirectory(path: string) { try {
    mkdirSync(path, { mode: 0o700 });
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST')
        throw e;
} const s = lstatSync(path); if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o700)
    throw Error('plugin_credential_path_invalid'); }
export function baseEnvironment(ctx: PluginCommandContext) { const root = accountCredentialRoot(ctx); for (const p of ['home', 'tmp', 'config', 'keychain'])
    privateDirectory(join(root, p)); return { HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', XDG_CONFIG_HOME: join(root, 'config') }; }
export function browserEnvironment(ctx: PluginCommandContext) { const env = baseEnvironment(ctx), bin = join(accountCredentialRoot(ctx), 'bin'); privateDirectory(bin); for (const name of ['open', 'xdg-open', 'x-www-browser', 'www-browser']) {
    const path = join(bin, name);
    try {
        const s = lstatSync(path);
        if (s.isSymbolicLink() || !s.isFile() || s.nlink !== 1 || s.uid !== process.getuid?.())
            throw Error('plugin_credential_path_invalid');
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
            throw e;
    }
    writeFileSync(path, '#!/voxloom-browser-disabled\n', { mode: 0o700 });
} return { ...env, PATH: `${bin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`, BROWSER: '/voxloom-browser-disabled' }; }
export function readPrivateText(root: string, relative: string): string | null { let current = root; try {
    for (const part of relative.split('/')) {
        current = join(current, part);
        const s = lstatSync(current);
        if (s.isSymbolicLink() || s.uid !== process.getuid?.())
            throw Error('plugin_credential_path_invalid');
    }
    const s = lstatSync(current);
    if (!s.isFile() || s.nlink !== 1 || s.size > 262144)
        throw Error('plugin_credential_path_invalid');
    return readFileSync(current, 'utf8');
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
        return null;
    throw e;
} }
export function credentialMasks(root: string): string[] { const values: string[] = []; let remaining = 2000; function walk(path: string, depth: number) { if (depth > 3)
    return; let names: string[]; try {
    names = readdirSync(path);
}
catch {
    return;
} for (const name of names) {
    if (--remaining < 0)
        return;
    const p = join(path, name);
    let s;
    try {
        s = lstatSync(p);
    }
    catch {
        continue;
    }
    if (s.isSymbolicLink() || s.uid !== process.getuid?.())
        continue;
    if (s.isDirectory())
        walk(p, depth + 1);
    else if (s.isFile() && s.nlink === 1 && s.size <= 262144) {
        const text = readFileSync(p, 'utf8');
        for (const m of text.matchAll(/["']?[A-Za-z0-9_.-]*(?:token|secret|password|passwd|credential|api[_-]?key)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?([A-Za-z0-9._~+/-]{16,})["']?/gi))
            if (m[1])
                values.push(m[1]);
    }
} } walk(root, 0); return values; }
export function launch(ctx: PluginCommandContext, argv: readonly string[], environment: Record<string, string>, extraMasks: () => string[] = () => []) { const masks = () => [...credentialMasks(accountCredentialRoot(ctx)), ...extraMasks()]; return { prepared: ctx.launchScope.prepare({ dependencyId: 'cli', argv, environment, cwd: environment.HOME! }), deadlineAt: ctx.deadline, credentialMasks: masks(), refreshCredentialMasks: masks, cleanup: () => { } }; }
