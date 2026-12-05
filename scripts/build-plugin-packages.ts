import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { stageEmbeddedPluginPackageSync, type EmbeddedPluginPackage } from '../src/plugins/package-store.ts';
import type { PluginPackageRef } from '../src/plugins/model.ts';

/** A plugin version is immutable once an installation stored it, so rebuilt bytes need a new version. */
export function assertRebuiltAssetsBumpVersions(previous: readonly EmbeddedPluginPackage[], next: readonly EmbeddedPluginPackage[]): void {
    const identity = (asset: EmbeddedPluginPackage): { id: string; version: string } | null => {
        const raw = asset.files['plugin.json']?.text;
        if (typeof raw !== 'string') return null;
        try {
            const parsed = JSON.parse(raw) as { id?: unknown; version?: unknown };
            return typeof parsed.id === 'string' && typeof parsed.version === 'string' ? { id: parsed.id, version: parsed.version } : null;
        } catch { return null; }
    };
    const stored = new Map<string, { version: string; files: EmbeddedPluginPackage['files'] }>();
    for (const asset of previous) {
        const id = identity(asset);
        if (id) stored.set(id.id, { version: id.version, files: asset.files });
    }
    for (const asset of next) {
        const id = identity(asset);
        if (!id) continue;
        const previousAsset = stored.get(id.id);
        if (!previousAsset || previousAsset.version !== id.version) continue;
        if (JSON.stringify(previousAsset.files) !== JSON.stringify(asset.files))
            throw Error(`Plugin ${id.id} version ${id.version} already ships different bytes; bump plugins/${id.id}/plugin.json before regenerating.`);
    }
}

/** Build package-local entrypoints into standalone Bun modules; no runtime source-tree imports. */
export async function compileBuiltinAssets(sourceRoot: string): Promise<EmbeddedPluginPackage[]> {
    const assets: EmbeddedPluginPackage[] = [];
    for (const id of ['a1', 'github', 'dws', 'gerrit', 'gitlab']) {
        const root = join(sourceRoot, id), definition = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
        const files: EmbeddedPluginPackage['files'] = {};
        for (const entry of [definition.auth, ...definition.commands, definition.taskConnector].filter(Boolean)) {
            const source = entry.adapter, target = source.replace(/\.ts$/, '.js');
            const result = await Bun.build({ entrypoints: [join(root, source)], root: sourceRoot, target: 'bun', format: 'esm', minify: true });
            if (!result.success || result.outputs.length !== 1)
                throw Error('Plugin adapter build failed');
            files[target] = { text: await result.outputs[0]!.text(), executable: false };
            entry.adapter = target;
        }
        const scripts = [...new Set<string>([...definition.scripts, ...definition.dependencies.filter((dependency: { source: string; path?: string }) => dependency.source === 'package' && dependency.path?.endsWith('.ts')).map((dependency: { path: string }) => dependency.path)])];
        for (const source of scripts) {
            const target = source.replace(/\.ts$/, '.js');
            const result = await Bun.build({ entrypoints: [join(root, source)], root: sourceRoot, target: 'bun', format: 'esm', minify: true });
            if (!result.success || result.outputs.length !== 1) throw Error('Plugin script build failed');
            const text = await result.outputs[0]!.text();
            files[target] = { text, executable: false };
            definition.scripts = definition.scripts.map((path: string) => path === source ? target : path);
            for (const dependency of definition.dependencies)
                if (dependency.source === 'package' && dependency.path === source) {
                    dependency.path = target;
                    dependency.sha256 = createHash('sha256').update(text).digest('hex');
                }
        }
        for (const skill of definition.skills)
            for (const path of [skill.entry, ...skill.resources])
                files[path] = { text: readFileSync(join(root, path), 'utf8'), executable: false };
        files['plugin.json'] = { text: JSON.stringify(definition, null, 2) + '\n', executable: false };
        assets.push({ files });
    }
    return assets;
}
export async function buildPluginPackages(sourceRoot: string, outputRoot: string): Promise<PluginPackageRef[]> { return (await compileBuiltinAssets(sourceRoot)).map(asset => stageEmbeddedPluginPackageSync(asset, outputRoot).ref); }
if (import.meta.main) {
    const [source, output, embedded] = process.argv.slice(2);
    if (!source || !output)
        throw Error('Expected source and output directories');
    const assets = await compileBuiltinAssets(resolve(source));
    const refs = assets.map(asset => stageEmbeddedPluginPackageSync(asset, resolve(output)).ref);
    if (embedded) {
        let committed: EmbeddedPluginPackage[] = [];
        try { const parsed = JSON.parse(readFileSync(embedded, 'utf8')); if (Array.isArray(parsed)) committed = parsed as EmbeddedPluginPackage[]; } catch { /* first generation */ }
        assertRebuiltAssetsBumpVersions(committed, assets);
        writeFileSync(embedded, JSON.stringify(assets) + '\n');
    }
    console.log(JSON.stringify(refs));
}
