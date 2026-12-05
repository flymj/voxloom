import { test, expect } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import * as builtins from '../src/plugins/builtin-packages.ts';
import { buildPluginResourceTransfers } from '../src/executor/plugin-resources.ts';
import { PluginRegistry } from '../src/plugins/registry.ts';
/** discoverCliBinary probes PATH plus ~/.local/bin, /opt/homebrew/bin and /usr/local/bin, so a real host
 * CLI would otherwise be bound. Pin every builtin to a missing path to keep the unconfigured expectations. */
const noDiscoveredCli = {
    VOXLOOM_A1_BINARY: '/nonexistent', VOXLOOM_A1_SHA256: '0'.repeat(64),
    VOXLOOM_DWS_BINARY: '/nonexistent', VOXLOOM_DWS_SHA256: '0'.repeat(64),
    VOXLOOM_GH_BINARY: '/nonexistent', VOXLOOM_GH_SHA256: '0'.repeat(64),
    VOXLOOM_GERRIT_BINARY: '/nonexistent', VOXLOOM_GERRIT_SHA256: '0'.repeat(64),
    VOXLOOM_GITLAB_BINARY: '/nonexistent', VOXLOOM_GITLAB_SHA256: '0'.repeat(64),
};
/** Same bypass for the tests that deliberately supply their own a1 fixture binary. */
const { VOXLOOM_A1_BINARY: _a1, VOXLOOM_A1_SHA256: _a1Sha, ...noDiscoveredCliExceptA1 } = noDiscoveredCli;
test('a1 and github work without dws configuration and builtin bootstrap preserves admin removal', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-builtins-')));
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    try {
        builtins.bootstrapBuiltinPlugins(store, noDiscoveredCli);
        const registry = new PluginRegistry(store.plugins());
        const shippedVersions: Record<string, string> = { a1: '0.2.1', github: '0.2.0', dws: '0.2.2', gerrit: '0.2.0', gitlab: '0.2.0' };
        for (const id of ['a1', 'github', 'dws', 'gerrit', 'gitlab']) {
            const captured = registry.capture(id);
            expect(captured?.selection.ref.version).toBe(shippedVersions[id]);
            expect(captured?.commandsReady).toBe(false);
            const pkg = await registry.resolve(captured!.selection.ref);
            expect(pkg.definition.skills.map(s => s.name)).toContain('usage');
            const module = await import(join(pkg.root, pkg.definition.auth!.adapter));
            expect(typeof module.createAuthAdapter).toBe('function');
            const commands = await import(join(pkg.root, pkg.definition.commands[0]!.adapter));
            expect(typeof commands.createCommandAdapter).toBe('function');
        }
        const active = store.plugins().active('github')!;
        registry.remove('github', active.revision);
        builtins.bootstrapBuiltinPlugins(store, noDiscoveredCli);
        expect(registry.capture('github')).toBe(null);
    }
    finally {
        store.close();
    }
});
import { writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { installBuiltinFixture, removeBuiltinFixture } from './helpers/plugin-builtins.ts';
import { PluginReferences } from '../src/plugins/references.ts';
import * as supplements from '../src/plugins/supplemental-package.ts';
test('history-suppressed bootstrap restores hidden cleanup resources even with no executable', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-backfill-'))), store = PersonalControlStore.open(root, { isUserEnabled: () => true }), user = randomUUID();
    try {
        installBuiltinFixture(store, user, 'dws');
        const claim = store.claimProvider(user, 'dws', 'auth');
        const candidate = store.beginCandidate(claim, 'legacy');
        store.activateCandidate(claim, 'legacy', candidate.generation, { subjectId: 'u', displayName: 'U', organizationId: 'c' }, [{ id: 'dws', ready: true, reason: null }]);
        store.releaseClaim(claim);
        store.releaseBindingPluginResources(user, 'dws', candidate.generation);
        const registry = new PluginRegistry(store.plugins());
        registry.remove('dws', store.plugins().active('dws')!.revision);
        expect((await new PluginReferences(store.plugins()).collectUnreferencedPluginPackages()).some(r => r.pluginId === 'dws')).toBe(true);
        builtins.bootstrapBuiltinPlugins(store, noDiscoveredCli);
        expect(registry.capture('dws')).toBe(null);
        const capture = store.bindingPluginResources(user, 'dws', candidate.generation)!;
        expect(capture.selection.ref.version).toBe('0.2.2');
        expect(capture.selection.dependencyBindingRef).toBe(null);
        expect(capture.commandsReady).toBe(false);
        expect(await new PluginReferences(store.plugins()).collectUnreferencedPluginPackages()).toEqual([]);
    }
    finally {
        store.close();
        removeBuiltinFixture(root);
    }
});
test('source build and embedded materialization produce byte-identical refs', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-build-')));
    try {
        // Exercise the publishing entrypoint in its own process, as deployment does.
        // Plugin identities include compiled bytes. Release validation may use
        // a different Bun for the application than the pinned plugin publisher.
        const build = Bun.spawnSync([process.env.VOXLOOM_TEST_PLUGIN_BUILD_BUN ?? process.execPath, new URL('../scripts/build-plugin-packages.ts', import.meta.url).pathname,
            new URL('../plugins', import.meta.url).pathname, join(root, 'built')]);
        expect(build.exitCode).toBe(0);
        expect(JSON.parse(build.stdout.toString())).toEqual(await builtins.materializeBuiltinPlugins(root));
    }
    finally {
        removeBuiltinFixture(root);
    }
});
test('supplement import requires an explicit new version and verified source digest', async () => {
    expect(typeof supplements.buildSupplementalBuiltinPackage).toBe('function');
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-supplement-'))), bundle = join(root, 'bundle');
    mkdirSync(join(bundle, 'a1'), { recursive: true });
    writeFileSync(join(bundle, 'a1', 'SKILL.md'), '# Synthetic pinned A1 usage\n');
    try {
        // The embedded builtin a1 ships at 0.2.1, so only an explicitly newer version may be imported.
        const digest = supplements.supplementalSourceDigest(bundle, ['a1']);
        await expect(supplements.buildSupplementalBuiltinPackage({ pluginId: 'a1', version: '0.2.1', bundleRoot: bundle, expectedDigest: digest, outputRoot: join(root, 'out') })).rejects.toThrow();
        await expect(supplements.buildSupplementalBuiltinPackage({ pluginId: 'a1', version: '0.2.2', bundleRoot: bundle, expectedDigest: '0'.repeat(64), outputRoot: join(root, 'out') })).rejects.toThrow();
        const pkg = await supplements.buildSupplementalBuiltinPackage({ pluginId: 'a1', version: '0.2.2', bundleRoot: bundle, expectedDigest: digest, outputRoot: join(root, 'out') });
        expect(pkg.definition.skills.map(s => s.name)).toEqual(['usage', 'a1']);
        expect(pkg.ref.version).toBe('0.2.2');
    }
    finally {
        removeBuiltinFixture(root);
    }
});
import embeddedAssets from '../src/plugins/builtin-assets.json';
import { stageEmbeddedPluginPackageSync, type EmbeddedPluginPackage } from '../src/plugins/package-store.ts';
import type { PluginPackageRef } from '../src/plugins/model.ts';
test('a new builtin release starts beside immutable packages from the previous release', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-upgrade-existing-')));
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    const previousVersions: Record<string, string> = { a1: '0.1.2', dws: '0.1.1', github: '0.1.1', gerrit: '0.1.2', gitlab: '0.1.1' };
    const registry = new PluginRegistry(store.plugins());
    const previous: PluginPackageRef[] = [];
    try {
        for (const current of embeddedAssets) {
            const asset: EmbeddedPluginPackage = structuredClone(current);
            const definition = JSON.parse(asset.files['plugin.json']!.text);
            definition.version = previousVersions[definition.id];
            asset.files['plugin.json']!.text = JSON.stringify(definition, null, 2) + '\n';
            asset.files[definition.auth.adapter]!.text += '\n// Prior release compiler output.\n';
            const pkg = stageEmbeddedPluginPackageSync(asset, store.plugins().packagesRoot);
            registry.bootstrap(pkg);
            previous.push(pkg.ref);
        }
        expect(() => builtins.bootstrapBuiltinPlugins(store, noDiscoveredCli)).not.toThrow();
        for (const ref of previous) {
            expect(registry.capture(ref.pluginId)!.selection.ref).toEqual(ref);
            expect((await registry.resolve(ref)).ref).toEqual(ref);
        }
    } finally {
        store.close();
        removeBuiltinFixture(root);
    }
});
test('bootstrap preserves a different administrator version when builtin version was never registered', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-admin-selection-'))), store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    try {
        const asset = structuredClone(embeddedAssets[0]!);
        const definition = JSON.parse(asset.files['plugin.json']!.text);
        definition.version = '9.0.0';
        asset.files['plugin.json']!.text = JSON.stringify(definition);
        const pkg = stageEmbeddedPluginPackageSync(asset, store.plugins().packagesRoot);
        store.plugins().save(pkg);
        const registry = new PluginRegistry(store.plugins());
        await registry.admitDocuments(pkg.ref, 0);
        const binary = join(root, 'fixture'), script = '#!/bin/sh\nexit 0\n';
        writeFileSync(binary, script, { mode: 0o700 });
        expect(() => builtins.bootstrapBuiltinPlugins(store, { ...noDiscoveredCliExceptA1, VOXLOOM_A1_BINARY: binary, VOXLOOM_A1_SHA256: createHash('sha256').update(script).digest('hex') })).not.toThrow();
        expect(registry.capture('a1')!.selection.ref).toEqual(pkg.ref);
    }
    finally {
        store.close();
        removeBuiltinFixture(root);
    }
});
test('every builtin package yields a transferable plugin resource set', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-builtin-transfers-'))), packages = builtins.stageBuiltinPlugins(root);
    expect(packages.map(pkg => pkg.ref.pluginId).sort()).toEqual(['a1', 'dws', 'gerrit', 'github', 'gitlab']);
    for (const pkg of packages) expect((await buildPluginResourceTransfers([pkg])).map(transfer => transfer.ref.pluginId)).toEqual([pkg.ref.pluginId]);
    expect((await buildPluginResourceTransfers(packages)).map(transfer => transfer.ref.pluginId)).toEqual(packages.map(pkg => pkg.ref.pluginId));
});
test('builtin bootstrap exposes the manifest CLI build pin only where the manifest declares one', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-version-pin-')));
    const store = PersonalControlStore.open(root, { isUserEnabled: () => true });
    const binary = join(root, 'cli');
    const script = '#!/bin/sh\necho "a1 version 0.2.72 (2026-09-22)"\n';
    writeFileSync(binary, script);
    chmodSync(binary, 0o755);
    try {
        const results = builtins.bootstrapBuiltinPlugins(store, { ...noDiscoveredCliExceptA1, VOXLOOM_A1_BINARY: binary, VOXLOOM_A1_SHA256: createHash('sha256').update(script).digest('hex') });
        const byId = new Map(results.map(result => [result.pluginId, result]));
        expect(byId.get('a1')!.cliProbe).toEqual({ pluginId: 'a1', path: binary, sha256: createHash('sha256').update(script).digest('hex'), expectedVersions: ['0.2.72'] });
        // dws pins builds but has no configured binary here; github has neither.
        expect(byId.get('dws')!.cliProbe).toBe(null);
        expect(byId.get('github')!.cliProbe).toBe(null);
        const pinned = builtins.stageBuiltinPlugins(store.plugins().platformRoot)
            .filter(pkg => builtins.cliVersionPin(pkg).length > 0)
            .map(pkg => `${pkg.ref.pluginId}@${pkg.ref.version}`);
        expect(pinned).toEqual(['a1@0.2.1', 'dws@0.2.2']);
    }
    finally {
        store.close();
        removeBuiltinFixture(root);
    }
});
