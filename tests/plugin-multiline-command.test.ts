import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginCommandRequestSchema } from '../src/executor/plugin-contract.ts';
import { materializePluginCliBin, startNativeCliSocketServer } from '../src/executor/native-cli-process.ts';
import { removeBuiltinFixture } from './helpers/plugin-builtins.ts';

test('plugin forwarder preserves a multiline message as one argument', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-multiline-')));
  const socketPath = join(root, 'cli.sock');
  const content = '雪君你好\n1. 注册\r\n2. 绑定\n\t完整指南';
  const seen: string[][] = [];
  const server = startNativeCliSocketServer({ socketPath, hasRun: () => true,
    route: async () => { throw Error('unexpected legacy route'); },
    pluginRoute: async request => {
      seen.push(request.argv);
      return { status: 'completed', stdout: request.argv[3]!, stderr: '', returncode: 0, truncated: false, reason: null };
    },
  });
  try {
    const bin = materializePluginCliBin({ executorRoot: root, socketPath, bun: process.execPath, runRef: 'run-multiline', bindings: [{ id: 'binding-1', alias: 'dws' }] });
    const child = Bun.spawn([join(bin.prependPath[0], 'dws'), 'chat', '+messages-send', '--markdown', content], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(stdout).toBe(content);
    expect(seen).toEqual([['chat', '+messages-send', '--markdown', content]]);
  } finally { server.close(); removeBuiltinFixture(root); }
});

test('plugin transport still rejects non-text control characters', () => {
  for (const control of ['\0', '\x01', '\x08', '\x0b', '\x0c', '\x0e', '\x1b', '\x1f', '\x7f']) {
    expect(pluginCommandRequestSchema.safeParse({ runRef: 'run-multiline', bindingId: 'binding-1', argv: ['chat', '--markdown', `hello${control}world`] }).success).toBe(false);
  }
});
