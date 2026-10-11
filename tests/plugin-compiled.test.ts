import { expect, test } from 'bun:test';
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { assertCompiledProvenance } from '../scripts/compiled-provenance.ts';
import { marketplaceAcceptance, marketplaceHarness, marketplaceRepo } from './helpers/plugin-marketplace-harness.ts';

// The ordinary pre-build suite must not consume yesterday's artifact. The final
// clean-build gate supplies the actual scripts/build.ts output explicitly.
const binary = process.env.VOXLOOM_TEST_PLUGIN_BINARY;
const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args]);
  if (result.exitCode !== 0) throw Error('Cannot inspect acceptance provenance');
  return new TextDecoder().decode(result.stdout).trim();
};
test.skipIf(!binary)('shipped binary qualifies clean provenance then runs fourth plugin from an empty unrelated cwd', async () => {
  const manifest = JSON.parse(readFileSync(join(marketplaceRepo, 'package.json'), 'utf8'));
  const dependency = manifest.dependencies['@aerie/agent-core'] as string;
  expect(dependency.startsWith('file:')).toBe(true);
  const runtimePackage = process.env.VOXLOOM_RUNTIME_SOURCE_ROOT
    ? realpathSync(join(process.env.VOXLOOM_RUNTIME_SOURCE_ROOT, 'agent-core'))
    : realpathSync(join(marketplaceRepo, dependency.slice(5)));
  const runtimeRoot = git(runtimePackage, 'rev-parse', '--show-toplevel');
  expect(git(marketplaceRepo, 'status', '--porcelain', '--untracked-files=no')).toBe('');
  expect(git(runtimeRoot, 'status', '--porcelain', '--untracked-files=no')).toBe('');
  const f = await marketplaceHarness(binary!);
  try {
    await f.command(['init']);
    const report = await f.command(['doctor', '--deep']);
    assertCompiledProvenance(report, git(marketplaceRepo, 'rev-parse', 'HEAD'), git(runtimeRoot, 'rev-parse', 'HEAD'));
  } finally { await f.close(); }
  await marketplaceAcceptance(binary!);
}, 360_000);
