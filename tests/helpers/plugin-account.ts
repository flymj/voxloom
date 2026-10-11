import { installBuiltinFixture } from "./plugin-builtins.ts";
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PersonalControlStore } from '../../src/accounts/personal-tools/control-store.ts';
import { parsePluginDefinition } from '../../src/plugins/manifest.ts';
/** Small declared fixture for synchronous store/claim tests. No adapter, CLI or real account. */
export function installAccountTestPlugin(store: PersonalControlStore, user: string, id: string): void {
    if (['dws', 'a1', 'github'].includes(id)) {
        installBuiltinFixture(store, user, id);
        return;
    }
    const registry = store.plugins();
    if (!registry.active(id)) {
        const definition = parsePluginDefinition({ id, version: '1.0.0', hostApiVersion: 1, display: { name: id, description: 'Account test fixture', icon: 'code' }, configFields: [], auth: null,
            capabilities: id === 'a1' ? ['a1', 'acode'] : [id], skills: [], scripts: [], commands: [], dependencies: [], credentialFormat: 'test-v1' });
        const manifest = JSON.stringify(definition), hash = (s: string) => createHash('sha256').update(s).digest('hex');
        const entries = [{ path: '', kind: 'directory', mode: 0o555 }, { path: 'plugin.json', kind: 'file', mode: 0o444, sha256: hash(manifest) }];
        const ref = { pluginId: id, version: definition.version, digest: hash(JSON.stringify(entries)) };
        const root = join(registry.packagesRoot, id, ref.version, ref.digest);
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'plugin.json'), manifest, { mode: 0o444 });
        writeFileSync(join(root, '.voxloom-package.json'), JSON.stringify({ format: 1, entries }), { mode: 0o444 });
        chmodSync(root, 0o555);
        registry.save({ ref, definition, root });
        registry.setActive(ref, 1, true);
    }
    const installation = store.installations().get(user, id);
    if (!installation.installed)
        store.installations().setInstalled(user, id, { installed: true, expectedRevision: installation.revision, idempotencyKey: randomUUID() });
}
export function removeAccountTestRoot(root: string): void {
    const writable = (p: string) => { chmodSync(p, 0o700); for (const e of readdirSync(p, { withFileTypes: true }))
        if (e.isDirectory())
            writable(join(p, e.name)); };
    writable(root);
    rmSync(root, { recursive: true, force: true });
}
