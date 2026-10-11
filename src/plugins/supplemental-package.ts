import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import assets from './builtin-assets.json';
import { stageEmbeddedPluginPackageSync, type EmbeddedPluginPackage } from './package-store.ts';
import { A1_PROVIDER_SKILL_NAMES, DWS_PROVIDER_SKILL_NAMES, A1_SKILL_VERSION, DWS_SKILL_VERSION } from '../skills/default-provider-skills.ts';
/** Administrator-only packaging helper. Never called during ordinary startup or build. */
function snapshot(root: string, names: readonly string[]) {
    if (realpathSync(root) !== root || !lstatSync(root).isDirectory())
        throw Error('Invalid supplemental root');
    const files: Record<string, {
        text: string;
        executable: boolean;
    }> = {};
    let bytes = 0, count = 0;
    function walk(path: string) {
        if (++count > 20000)
            throw Error('Supplemental inventory too large');
        const full = join(root, path), stat = lstatSync(full);
        if (stat.isSymbolicLink() || realpathSync(full) !== full)
            throw Error('Linked supplemental asset');
        if (stat.isDirectory()) {
            for (const name of readdirSync(full).sort())
                walk(`${path}/${name}`);
            return;
        }
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || (bytes += stat.size) > 32 * 1024 * 1024)
            throw Error('Invalid supplemental asset');
        const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const before = fstatSync(fd), buffer = readFileSync(fd), after = fstatSync(fd), current = lstatSync(full);
            if (before.ino !== stat.ino || before.dev !== stat.dev || before.ctimeMs !== after.ctimeMs || current.ino !== before.ino || current.dev !== before.dev)
                throw Error('Supplement changed during import');
            const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
            files[path] = { text, executable: !!(stat.mode & 0o111) };
        }
        finally {
            closeSync(fd);
        }
    }
    for (const name of [...names].sort()) {
        walk(name);
        if (!files[`${name}/SKILL.md`])
            throw Error('Supplemental Skill missing');
    }
    const inventory = Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([path, file]) => ({ path, sha256: createHash('sha256').update(file.text).digest('hex'), executable: file.executable }));
    return { files, digest: createHash('sha256').update(JSON.stringify(inventory)).digest('hex') };
}
export function supplementalSourceDigest(root: string, names: readonly string[]): string { return snapshot(root, names).digest; }
export async function buildSupplementalBuiltinPackage(input: {
    pluginId: 'a1' | 'dws';
    version: string;
    bundleRoot: string;
    expectedDigest: string;
    outputRoot: string;
}) {
    const asset = structuredClone(assets.find(a => JSON.parse(a.files['plugin.json']!.text).id === input.pluginId)!) as EmbeddedPluginPackage;
    const definition = JSON.parse(asset.files['plugin.json']!.text);
    if (input.version === definition.version)
        throw Error('Supplemental import requires a new explicit package version');
    const names = input.pluginId === 'a1' ? A1_PROVIDER_SKILL_NAMES : DWS_PROVIDER_SKILL_NAMES, source = snapshot(input.bundleRoot, names);
    if (!/^[a-f0-9]{64}$/.test(input.expectedDigest) || source.digest !== input.expectedDigest)
        throw Error('Supplemental source digest mismatch');
    for (const [path, file] of Object.entries(source.files))
        asset.files[`supplemental/${path}`] = file;
    for (const name of names)
        definition.skills.push({ name, description: `Pinned supplemental ${name} usage`, entry: `supplemental/${name}/SKILL.md`, resources: Object.keys(source.files).filter(p => p.startsWith(`${name}/`) && p !== `${name}/SKILL.md`).map(p => `supplemental/${p}`) });
    definition.version = input.version;
    asset.files['plugin.json'] = { text: JSON.stringify(definition, null, 2) + '\n', executable: false };
    asset.files['supplemental-source.json'] = { text: JSON.stringify({ pluginId: input.pluginId, skillVersion: input.pluginId === 'a1' ? A1_SKILL_VERSION : DWS_SKILL_VERSION, sourceDigest: source.digest, source: 'administrator-verified-deployment-bundle' }) + '\n', executable: false };
    return stageEmbeddedPluginPackageSync(asset, input.outputRoot);
}
