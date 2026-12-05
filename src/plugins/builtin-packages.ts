import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import assets from './builtin-assets.json';
import { stageEmbeddedPluginPackageSync } from './package-store.ts';
import { PluginRegistry } from './registry.ts';
import type { PersonalControlStore } from '../accounts/personal-tools/control-store.ts';
import { discoverFixedFile, verifyFixedFile, type DwsBinaryResult } from '../accounts/personal-tools/dws-binary.ts';
import { createDependencyBinding, verifyDeploymentDependencies } from './dependencies.ts';
import type { PluginPackageRef, StoredPluginPackage } from './model.ts';
export function stageBuiltinPlugins(platformRoot: string): StoredPluginPackage[] { return assets.map(asset => stageEmbeddedPluginPackageSync(asset, join(platformRoot, 'plugins', 'packages'))); }
export async function materializeBuiltinPlugins(platformRoot: string): Promise<PluginPackageRef[]> { return stageBuiltinPlugins(platformRoot).map(pkg => pkg.ref); }
export interface BuiltinBootstrapResult {
    pluginId: string;
    state: 'introduced' | 'suppressed';
    reason: string | null;
}
const CLI_NAMES: Readonly<Record<string, string>> = { a1: 'a1', github: 'gh', dws: 'dws', gerrit: 'gerrit', gitlab: 'glab' };

function discoverCliBinary(pluginId: string, env: Readonly<Record<string, string | undefined>>) {
    const name = CLI_NAMES[pluginId];
    return name ? discoverFixedFile(name, { env }) : null;
}

/** All package bytes are materialized before the one shared transaction and before lifecycle construction.
 * Bindings are copied only on first introduction. Later environment drift is reported, never selected. */
export function bootstrapBuiltinPlugins(store: PersonalControlStore, env: Readonly<Record<string, string | undefined>> = process.env, verified: Readonly<Record<string, DwsBinaryResult>> = {}): BuiltinBootstrapResult[] {
    const packages = stageBuiltinPlugins(store.plugins().platformRoot), registry = new PluginRegistry(store.plugins());
    const mappings = new Map<string, {
        bindings?: unknown;
        reason: string | null;
    }>();
    for (const pkg of packages) {
        const prefix = ({ a1: 'A1', github: 'GH', dws: 'DWS', gerrit: 'GERRIT', gitlab: 'GITLAB' } as Record<string, string>)[pkg.ref.pluginId]!;
        const previous = verified[pkg.ref.pluginId];
        const explicitPath = env[`VOXLOOM_${prefix}_BINARY`];
        const result = previous?.ok
            ? verifyFixedFile({ path: previous.path, executable: true, canonical: true })
            : explicitPath !== undefined
                ? verifyFixedFile({ path: explicitPath, executable: true, canonical: true })
                : (discoverCliBinary(pkg.ref.pluginId, env) ?? { ok: false as const, reason: 'missing' as const });
        if (!result.ok) {
            mappings.set(pkg.ref.pluginId, { reason: `${pkg.ref.pluginId}_binary_${result.reason}` });
            continue;
        }
        const bindings = { cli: { source: 'external', path: result.path, sha256: result.sha256, executable: true, platform: process.platform, arch: process.arch } };
        try {
            verifyDeploymentDependencies(pkg, createDependencyBinding(pkg, bindings), store.plugins().managedRoot);
            mappings.set(pkg.ref.pluginId, { bindings, reason: null });
        }
        catch {
            mappings.set(pkg.ref.pluginId, { reason: `${pkg.ref.pluginId}_binary_invalid` });
        }
    }
    const generations = store.legacyPluginGenerations();
    // Retired trees may outlive their account row after a failed local cleanup. Enumerate names only.
    const credentialRoot = join(store.plugins().platformRoot, 'personal-auth');
    try {
        const root = lstatSync(credentialRoot);
        if (!root.isDirectory() || root.isSymbolicLink() || root.uid !== process.getuid?.())
            throw Error('Invalid credential root');
        for (const user of readdirSync(credentialRoot, { withFileTypes: true })) {
            if (!user.isDirectory() || !/^[-0-9a-f]{36}$/.test(user.name))
                continue;
            for (const pkg of packages) {
                const path = join(credentialRoot, user.name, pkg.ref.pluginId);
                let entries;
                try {
                    const s = lstatSync(path);
                    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid?.())
                        throw Error('Invalid credential directory');
                    entries = readdirSync(path, { withFileTypes: true });
                }
                catch (e) {
                    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
                        continue;
                    throw e;
                }
                for (const entry of entries) {
                    const m = /^generation-([1-9][0-9]{0,14})$/.exec(entry.name);
                    if (m && entry.isDirectory())
                        generations.push({ userId: user.name, pluginId: pkg.ref.pluginId, generation: Number(m[1]) });
                }
            }
        }
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
            throw e;
    }
    return store.plugins().transaction(() => packages.map(pkg => {
        const mapping = mappings.get(pkg.ref.pluginId)!;
        const state = registry.bootstrap(pkg, mapping.bindings ? { bindings: mapping.bindings } : {});
        const missing = generations.filter(g => g.pluginId === pkg.ref.pluginId && !store.bindingPluginResources(g.userId, g.pluginId, g.generation));
        if (missing.length) {
            store.plugins().saveForRetention(pkg);
            // Never resolve a historical null from the current pointer. This is the first explicit migration choice.
            const binding = mapping.bindings ? store.plugins().saveDependencyBinding(pkg.ref, mapping.bindings).ref : null;
            for (const g of missing)
                if (!store.bindingPluginResources(g.userId, g.pluginId, g.generation))
                    store.retainBindingPluginResources(g.userId, g.pluginId, g.generation, { selection: { ref: pkg.ref, dependencyBindingRef: binding }, commandsReady: binding !== null, grantGeneration: null, config: {}, capabilities: [...pkg.definition.capabilities] });
        }
        let reason = mapping.reason;
        if (mapping.bindings && store.plugins().bootstrapState(pkg.ref.pluginId) === "introduced") {
            let hasVersion = store.plugins().versions().some(v => v.pkg.ref.pluginId === pkg.ref.pluginId && v.pkg.ref.version === pkg.ref.version && v.pkg.ref.digest === pkg.ref.digest);
            if (!hasVersion) {
                store.plugins().save(pkg);
                hasVersion = true;
            }
            const bindingInfo = store.plugins().selectedDependencyBinding(pkg.ref);
            const active = store.plugins().active(pkg.ref.pluginId);
            if (bindingInfo.dependencyBindingRef === null) {
                registry.bind(pkg.ref, mapping.bindings, bindingInfo.revision);
            }
            if (active && ((active.digest !== pkg.ref.digest && active.documents_admitted) || (!active.enabled && active.documents_admitted))) {
                store.plugins().setActive(pkg.ref, active.revision + 1, true, true);
            }
            const desired = createDependencyBinding(pkg, mapping.bindings).ref;
            const selected = hasVersion ? store.plugins().selectedDependencyBinding(pkg.ref).dependencyBindingRef : null;
            if (selected !== desired)
                reason = 'plugin_binding_selection_required';
        }
        return { pluginId: pkg.ref.pluginId, state, reason };
    }));
}
