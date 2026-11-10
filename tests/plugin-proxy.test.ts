import { expect, test } from 'bun:test';
import * as host from '../src/plugins/command-host.ts';

test('deployment proxy is scoped to its plugin and always bypasses local callbacks', () => {
  const env = { VOXLOOM_A1_HTTP_PROXY: 'http://proxy.example:3128', VOXLOOM_DWS_HTTP_PROXY: 'http://dws.example:3128', HTTPS_PROXY: 'http://ambient.example:1' };
  expect(host.pluginProxyEnvironment('a1', env)).toEqual({ HTTP_PROXY: env.VOXLOOM_A1_HTTP_PROXY, HTTPS_PROXY: env.VOXLOOM_A1_HTTP_PROXY, NO_PROXY: 'localhost,127.0.0.1,::1' });
  expect(host.pluginProxyEnvironment('dws', env).HTTPS_PROXY).toBe(env.VOXLOOM_DWS_HTTP_PROXY);
  expect(host.pluginProxyEnvironment('github', env)).toEqual({});
  expect(host.pluginProxyEnvironment('github', { ...env, VOXLOOM_GITHUB_HTTP_PROXY: 'http://github-proxy.example:3128' }).HTTPS_PROXY).toBe('http://github-proxy.example:3128');
  expect(host.pluginProxyEnvironment('a1', {})).toEqual({});
});

test('invalid deployment proxy fails without revealing its value', () => {
  for (const value of ['file:///private', 'http://user:secret@proxy.example:3128', 'http://proxy.example/path', 'http://proxy.example\n']) {
    expect(() => host.pluginProxyEnvironment('a1', { VOXLOOM_A1_HTTP_PROXY: value })).toThrow('plugin_proxy_invalid');
  }
});
