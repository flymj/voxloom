import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootstrapBuiltinPlugins } from '../../src/plugins/builtin-packages.ts';
import { PluginRegistry } from '../../src/plugins/registry.ts';
import type { PersonalControlStore } from '../../src/accounts/personal-tools/control-store.ts';
/** Explicit synthetic deployment + personal grant; never called by production. */
export function installBuiltinFixture(store: PersonalControlStore, user: string, provider: string) {
    const root = store.plugins().platformRoot, path = join(root, 'synthetic-plugin-cli'), text = '#!/bin/sh\nexit 0\n';
    if (!existsSync(path))
        writeFileSync(path, text, { mode: 0o700 });
    const sha256 = createHash('sha256').update(text).digest('hex');
    bootstrapBuiltinPlugins(store, { VOXLOOM_A1_BINARY: path, VOXLOOM_A1_SHA256: sha256, VOXLOOM_GH_BINARY: path, VOXLOOM_GH_SHA256: sha256, VOXLOOM_DWS_BINARY: path, VOXLOOM_DWS_SHA256: sha256 });
    const registry = new PluginRegistry(store.plugins()), active = store.plugins().active(provider)!;
    if (!registry.capture(provider)?.commandsReady) {
        const ref = { pluginId: provider, version: active.version!, digest: active.digest! };
        const selected = store.plugins().selectedDependencyBinding(ref);
        registry.bind(ref, { cli: { source: 'external', path, sha256, executable: true, platform: process.platform, arch: process.arch } }, selected.revision);
        registry.resolveDependencies({ ref, dependencyBindingRef: store.plugins().selectedDependencyBinding(ref).dependencyBindingRef });
        store.plugins().setActive(ref, active.revision + 1, true, true);
    }
    const old = store.installations().get(user, provider);
    if (!old.installed)
        store.installations().setInstalled(user, provider, { installed: true, expectedRevision: old.revision, idempotencyKey: randomUUID() });
}
export function removeBuiltinFixture(path: string) { if (!existsSync(path))
    return; function writable(p: string) { const s = lstatSync(p); if (s.isDirectory() && !s.isSymbolicLink()) {
    chmodSync(p, 0o700);
    for (const entry of readdirSync(p))
        writable(join(p, entry));
} } writable(path); rmSync(path, { recursive: true, force: true }); }
