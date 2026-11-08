import {expect,test} from 'bun:test';
import {mkdtempSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runCli} from '../src/cli.ts';

test('offline additive upgrade is an explicit host-only boolean option',async()=>{
 expect((await runCli(['help'])).stdout).toContain('personal twin-upgrade [--preserve-runtime-fences]');
 const root=mkdtempSync(join(tmpdir(),'twin-upgrade-cli-'));
 try {
  const result=await runCli(['--data-dir',root,'personal','twin-upgrade','--preserve-runtime-fences=true']);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain('--preserve-runtime-fences does not accept a value');
  expect(readdirSync(root)).toEqual([]);
 }finally{rmSync(root,{recursive:true,force:true});}
});
