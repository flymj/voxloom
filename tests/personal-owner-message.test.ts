import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selfInvocationSchema } from '../src/accounts/personal-tools/self-protocol.ts';
import { selfOperationStatuses } from '../src/accounts/personal-tools/self-context.ts';

test('owner message is native and accepts no recipient or account override', () => {
  const good={operation:'send_owner_message',args:{text:'hello',idempotency_key:'one'}};
  expect(selfInvocationSchema.safeParse(good).success).toBe(true);
  for(const key of ['user_id','owner','profile','account_id','recipient']) expect(selfInvocationSchema.safeParse({...good,args:{...good.args,[key]:'other'}}).success).toBe(false);
});
test('owner message is available to owner web, routine and twin runs independently of group plugins',()=>{
  for(const sourceProvider of ['web','routine','digital_twin'] as const) expect(selfOperationStatuses({owned:true,sourceProvider,implemented:new Set(['describe','send_owner_message'])}).find(s=>s.op==='send_owner_message')?.available).toBe(true);
  expect(selfOperationStatuses({owned:false,sourceProvider:'web',implemented:new Set(['send_owner_message'])}).find(s=>s.op==='send_owner_message')?.available).toBe(false);
});

test('persistent owner message audit deduplicates unknown sends across restarts and rejects changed payloads', async()=>{
 const {OwnerMessageLedger}=await import('../src/accounts/personal-tools/owner-message.ts');
 const root=mkdtempSync(join(tmpdir(),'owner-message-'));
 try {
  const path=join(root,'owner.sqlite'); let ledger=new OwnerMessageLedger(path);
  expect(ledger.reserve('owner','task','key','digest')).toBe(null);
  ledger.close(); ledger=new OwnerMessageLedger(path);
  expect(ledger.reserve('owner','task','key','digest')).toEqual({status:'unknown',reason:'delivery_unconfirmed'});
  expect(()=>ledger.reserve('owner','task','key','other')).toThrow();
  ledger.complete('owner','task','key',{status:'accepted'});
  expect(ledger.reserve('owner','task','key','digest')).toEqual({status:'accepted'});
  expect(ledger.reserve('other-owner','task','key','digest')).toBe(null);
  ledger.close();
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('managed owner sender fixes profile and owner target, accepts audited receipt, and never resends',async()=>{
 const {OwnerMessageHost}=await import('../src/accounts/personal-tools/owner-message.ts');
 const {PersonalControlStore}=await import('../src/accounts/personal-tools/control-store.ts');
 const {bootstrapBuiltinPlugins}=await import('../src/plugins/builtin-packages.ts');
 const {createPersonalCredentialDirs}=await import('../src/accounts/personal-tools/credential-dirs.ts');
 const {removeAccountTestRoot}=await import('./helpers/plugin-account.ts');
 const {createHash,randomUUID}=await import('node:crypto');
 const {writeFileSync,readFileSync,realpathSync}=await import('node:fs');
 const root=realpathSync(mkdtempSync(join(tmpdir(),'owner-send-'))),user='11111111-1111-4111-8111-111111111111';
 const binary=join(root,'fake-dws');
 const script=`#!/bin/sh\nif [ "$1" = version ]; then printf 'Version: v1.0.62\\nCommit: 70323e14\\n'; exit 0; fi\nprintf '%s\\n' "$@" >> "$HOME/argv"\nif [ -f "$HOME/unknown" ]; then echo '{}'; exit 0; fi\necho '{"ok":true,"identity":"user","tool":"send_personal_message","sendReceipt":{"contractVersion":"im.message-send-receipt.v1","openTaskId":"task-accepted"}}'\n`;
 writeFileSync(binary,script,{mode:0o700});
 const store=PersonalControlStore.open(root,{isUserEnabled:()=>true});let host:InstanceType<typeof OwnerMessageHost>|undefined;
 try {
  bootstrapBuiltinPlugins(store,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash('sha256').update(script).digest('hex')});
  store.installations().setInstalled(user,'dws',{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
  const auth=store.claimProvider(user,'dws','auth'),candidate=store.beginCandidate(auth,'login');
  store.activateCandidate(auth,'login',candidate.generation,{subjectId:'authenticated-owner',organizationId:'org',displayName:'Owner'},[{id:'dws',ready:true,reason:null}]);store.releaseClaim(auth);
  const dirs=createPersonalCredentialDirs(root).ensureGenerationDir(user,'dws',candidate.generation);
  const request=store.admitRequest(user,{source:{provider:'routine',connectionScope:'test',conversationId:'test',messageId:randomUUID()},agent:{ownerAccountId:user,agentId:'test',revision:1},input:'test',policy:{revision:1,catalogRevision:1,actionIds:['a1.workitem.get']},idempotencyKey:randomUUID()});
  const runtimeClaim=store.reserveRuntimeStart(user,request.requestId,request.revision),connection={};store.startReservedRuntime(runtimeClaim,randomUUID);store.bindReservedRuntime(runtimeClaim,connection,{runtimeRunId:randomUUID(),executionRunId:randomUUID()});
  host=new OwnerMessageHost(store);let authorized=true;
  const input={userId:user,requestId:request.requestId,scope:{runtimeClaim,connection},args:{text:'private hello',idempotency_key:'one'},signal:new AbortController().signal,deadlineAt:Date.now()+10000,authorize:()=>authorized};
  expect(await host.send(input)).toEqual({status:'accepted'});
  const argv=readFileSync(join(dirs.home,'argv'),'utf8');expect(argv).toContain('--profile\norg:authenticated-owner\nchat\n+messages-send\n--user\nauthenticated-owner\n');expect(argv).toContain('--yes');
  expect(await host.send(input)).toEqual({status:'accepted'});expect(readFileSync(join(dirs.home,'argv'),'utf8')).toBe(argv);
  writeFileSync(join(dirs.home,'unknown'),'yes');
  const unconfirmed={...input,args:{text:'unknown send',idempotency_key:'unknown'}};
  expect(await host.send(unconfirmed)).toEqual({status:'unknown',reason:'delivery_unconfirmed'});
  const afterUnknown=readFileSync(join(dirs.home,'argv'),'utf8');
  expect(await host.send(unconfirmed)).toEqual({status:'unknown',reason:'delivery_unconfirmed'});
  expect(readFileSync(join(dirs.home,'argv'),'utf8')).toBe(afterUnknown);
  authorized=false;await expect(host.send({...input,args:{text:'no send',idempotency_key:'two'}})).rejects.toMatchObject({code:'self_unavailable'});
  expect(readFileSync(join(dirs.home,'argv'),'utf8')).toBe(afterUnknown);
 }finally{await host?.shutdown();host?.close();store.close();removeAccountTestRoot(root);}
});
