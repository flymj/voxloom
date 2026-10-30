import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NATIVE_CLI_MAX_STDIN_BYTES, validNativeCliStdin } from '../src/executor/native-cli-stdin.ts';
import { parseNativeCliRouteRequest } from '../src/executor/native-cli-contract.ts';
import { linkSchemas } from '../src/executor/link-server.ts';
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

test('plugin forwarder carries an 8192-byte Chinese report intact and explains 8193-byte refusals before dispatch', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-long-body-')));
  const socketPath = join(root, 'cli.sock');
  // 8187 bytes of Chinese, four bytes of emoji, one newline: exactly 8192.
  const content = '报'.repeat(2729) + '🙂\n';
  const seen: string[][] = [];
  const server = startNativeCliSocketServer({ socketPath, hasRun: () => true,
    route: async () => { throw Error('unexpected legacy route'); },
    pluginRoute: async request => {
      seen.push(request.argv);
      return { status: 'completed', stdout: request.argv[4]!, stderr: '', returncode: 0, truncated: false, reason: null };
    },
  });
  try {
    const bin = materializePluginCliBin({ executorRoot: root, socketPath, bun: process.execPath, runRef: 'run-long-body', bindings: [{ id: 'binding-1', alias: 'dws' }] });
    for (const [body, allowed] of [[content, true], [content + 'x', false]] as const) {
      const argv = ['chat', 'message', 'send', '--content', body];
      expect(pluginCommandRequestSchema.safeParse({ runRef: 'run-long-body', bindingId: 'binding-1', argv }).success).toBe(allowed);
      expect(linkSchemas.nativeCliParams.safeParse({ runRef: 'run-long-body', cli: 'dws', argv }).success).toBe(allowed);
      expect(parseNativeCliRouteRequest(JSON.stringify({ runRef: 'run-long-body', cli: 'dws', argv })) !== null).toBe(allowed);
      const child = Bun.spawn([join(bin.prependPath[0], 'dws'), ...argv], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (allowed) {
        expect({ code, stderr, stdout }).toEqual({ code: 0, stderr: '', stdout: content });
      } else {
        expect(code).toBe(5);
        expect(stdout).toBe('');
        expect(stderr).toContain('native_cli_arg_too_large');
        expect(stderr).toContain('8193');
        expect(stderr).toContain('8192');
        expect(stderr).toContain('UTF-8');
        expect(stderr).toContain('not executed');
        expect(stderr).not.toContain('plugin_command_refused');
        expect(stderr).not.toContain('报');
      }
    }
    expect(seen).toEqual([['chat', 'message', 'send', '--content', content]]);
  } finally { await server.close(); removeBuiltinFixture(root); }
});


test('plugin forwarder transfers piped binary stdin intact instead of creating an empty document', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-stdin-')));
  const socketPath = join(root, 'cli.sock');
  const body = Buffer.from('中文正文\r\n# 报告\n\t空白保留\n' + '正文🙂'.repeat(6000) + '\0结束');
  let seen: unknown;
  const server = startNativeCliSocketServer({ socketPath, hasRun: () => true,
    route: async () => { throw Error('unexpected legacy route'); },
    pluginRoute: async request => {
      seen = request;
      const stdin = (request as unknown as {stdinBase64?:string}).stdinBase64;
      return { status: 'completed', stdout: stdin ?? '', stderr: '', returncode: 0, truncated: false, reason: null };
    },
  });
  try {
    const bin = materializePluginCliBin({ executorRoot: root, socketPath, bun: process.execPath, runRef: 'run-stdin', bindings: [{ id: 'binding-1', alias: 'dws' }] });
    const child = Bun.spawn([join(bin.prependPath[0], 'dws'), 'doc', '+create', '--content', '-'], { stdin: body, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({code,stderr}).toEqual({code:0,stderr:''});
    expect(Buffer.from(stdout, 'base64')).toEqual(body);
    expect(seen).toMatchObject({runRef:'run-stdin',bindingId:'binding-1',argv:['doc','+create','--content','-']});
  } finally { server.close(); removeBuiltinFixture(root); }
});


test('stdin schemas accept exact bounds and reject malformed or oversized base64 before execution', () => {
  const max = Buffer.alloc(NATIVE_CLI_MAX_STDIN_BYTES, 0xff).toString('base64');
  for (const stdinBase64 of ['', Buffer.from('中文\0\xff').toString('base64'), max]) {
    expect(validNativeCliStdin(stdinBase64)).toBe(true);
    expect(pluginCommandRequestSchema.safeParse({runRef:'run',bindingId:'binding',argv:[],stdinBase64}).success).toBe(true);
    expect(linkSchemas.nativeCliParams.safeParse({runRef:'run',cli:'dws',argv:[],stdinBase64}).success).toBe(true);
    expect(parseNativeCliRouteRequest(JSON.stringify({runRef:'run',cli:'dws',argv:[],stdinBase64}))).not.toBeNull();
  }
  for (const stdinBase64 of ['abc', 'ab==', 'abcd\n', '____', '☃', Buffer.alloc(NATIVE_CLI_MAX_STDIN_BYTES + 1).toString('base64')]) {
    expect(validNativeCliStdin(stdinBase64)).toBe(false);
    expect(pluginCommandRequestSchema.safeParse({runRef:'run',bindingId:'binding',argv:[],stdinBase64}).success).toBe(false);
    expect(linkSchemas.nativeCliParams.safeParse({runRef:'run',cli:'dws',argv:[],stdinBase64}).success).toBe(false);
    expect(parseNativeCliRouteRequest(JSON.stringify({runRef:'run',cli:'dws',argv:[],stdinBase64}))).toBeNull();
  }
});

test('oversized stdin fails before any plugin execution and cancellation never dispatches a partial body', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-stdin-limit-')));
  let calls = 0;
  const socketPath=join(root,'cli.sock');
  const server=startNativeCliSocketServer({socketPath,hasRun:()=>true,route:async()=>{throw Error('legacy');},pluginRoute:async()=>{calls++;return {status:'completed',stdout:'',stderr:'',returncode:0,truncated:false,reason:null};}});
  try {
    const bin=materializePluginCliBin({executorRoot:root,socketPath,bun:process.execPath,runRef:'run-limit',bindings:[{id:'binding',alias:'dws'}]});
    const args=[join(bin.prependPath[0],'dws'),'doc','+create','--content','-'];
    const big=Bun.spawn(args,{stdin:Buffer.alloc(NATIVE_CLI_MAX_STDIN_BYTES+1),stdout:'pipe',stderr:'pipe'});
    const [code,out,err]=await Promise.all([big.exited,new Response(big.stdout).text(),new Response(big.stderr).text()]);
    expect(code).not.toBe(0);expect(out).toBe('');expect(err).toContain('native_cli_stdin_too_large');expect(calls).toBe(0);
    const held=Bun.spawn(args,{stdin:'pipe',stdout:'pipe',stderr:'pipe'});
    held.stdin.write('partial body');await held.stdin.flush();await Bun.sleep(150);held.kill('SIGTERM');await held.exited;
    expect(calls).toBe(0);
  } finally {server.close();removeBuiltinFixture(root);}
});
