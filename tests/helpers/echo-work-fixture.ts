import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PluginDependencyBindings } from '../../src/plugins/dependencies.ts';
import { parsePluginDefinition } from '../../src/plugins/manifest.ts';

/** Test-only assembly. The checked-in plugin.json is a SOURCE TEMPLATE, not an
 * installable package: it names built JS absent from the checkout. Only the returned
 * directory is staged. cli-code becomes a package asset with its actual built hash;
 * runtime remains a host-only deployment binding, never serialized into the package.
 * The caller supplies an existing private (0700) parent and removes it only after
 * draining hosts and confirming claim/process closure. The runtime copy is a sibling
 * of directory and must remain for the lifetime of all captured deployment bindings.
 * Requires Bun at test time only; no install, fetch, or production startup build. */
export async function assembleEchoWorkFixture(directory: string, version: '1.0.0' | '2.0.0' = '1.0.0'):
Promise<{ directory: string; bindings: PluginDependencyBindings }> {
    const deploymentRoot = realpathSync(dirname(directory));
    if ((statSync(deploymentRoot).mode & 0o777) !== 0o700) throw Error('echo_work_fixture_root_not_private');
    const source = mkdtempSync(join(deploymentRoot, '.echo-work-source-'));
    try {
        cpSync(join(import.meta.dir, '../fixtures/plugins/echo-work'), source, { recursive: true });
        mkdirSync(directory, { recursive: false });
        for (const entry of ['auth/adapter.ts', 'commands/adapter.ts', 'cli/echo-work.ts']) {
            const result = await Bun.build({ entrypoints: [join(source, entry)], target: 'node', format: 'esm',
                // Strip generated source-path comments so repeated assembly has identical bytes.
                define: { ECHO_WORK_FIXTURE_VERSION: JSON.stringify(version) }, minify: true });
            if (!result.success) throw new AggregateError(result.logs, 'echo_work_fixture_build_failed');
            if (result.outputs.length !== 1) throw Error('echo_work_fixture_build_not_self_contained');
            const output = join(directory, entry.replace(/\.ts$/, '.js'));
            mkdirSync(join(output, '..'), { recursive: true });
            writeFileSync(output, await result.outputs[0]!.text());
        }
        mkdirSync(join(directory, 'skills/usage'), { recursive: true });
        copyFileSync(join(source, 'skills/usage/SKILL.md'), join(directory, 'skills/usage/SKILL.md'));
        const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
        const manifest = parsePluginDefinition(JSON.parse(readFileSync(join(source, 'plugin.json'), 'utf8')));
        manifest.version = version;
        manifest.dependencies = manifest.dependencies.map(slot => slot.id === 'cli-code'
            ? { id: slot.id, source: 'package', path: 'cli/echo-work.js', sha256: sha256(readFileSync(join(directory, 'cli/echo-work.js'))), executable: false }
            : slot);
        writeFileSync(join(directory, 'plugin.json'), JSON.stringify(parsePluginDefinition(manifest), null, 2) + '\n');
        // A package-manager binary may have writable ancestors. Deploy identical bytes
        // under the test's private root; this sibling survives package-source removal.
        const runtime = join(deploymentRoot, 'echo-work-runtime');
        const runtimeHash = sha256(readFileSync(realpathSync(process.execPath)));
        if (!existsSync(runtime)) {
            copyFileSync(realpathSync(process.execPath), runtime, constants.COPYFILE_EXCL);
            chmodSync(runtime, 0o500);
        }
        if (sha256(readFileSync(runtime)) !== runtimeHash) throw Error('echo_work_fixture_runtime_changed');
        return { directory: realpathSync(directory), bindings: { runtime: { source: 'external', path: runtime,
            sha256: runtimeHash, executable: true, platform: process.platform, arch: process.arch } } };
    } finally { rmSync(source, { recursive: true, force: true }); }
}
