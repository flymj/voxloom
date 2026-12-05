import {expect,test} from 'bun:test';
import {mkdtempSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PersonalControlStore} from '../src/accounts/personal-tools/control-store.ts';
import {TwinHost} from '../src/accounts/personal-tools/digital-twin/composition.ts';

const owner='11111111-1111-4111-8111-111111111111';
function fixture(){
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-host-tick-')));
 const control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
 const group:any={id:'g1',identity:{ownerAccountId:owner,organizationId:'org',subjectId:'p',generation:1},conversationId:'room',name:'Room',enabled:true,replyMode:'approval',hostExecutionAuthorized:true,selfTriggerEnabled:false,triggerAliases:[],revision:1,
  shareScope:{plugins:[],mcp:[{id:'m'}],skills:{items:[]},confirmations:[],fingerprint:'fp-1'}};
 (control as any).digitalTwins=()=>({listGroups:()=>[group]});
 const calls={refresh:0,current:0,issue:0};
 const resources:any={issue:()=>{calls.issue++;return null;},current:()=>{calls.current++;return true;},refreshIssue:async()=>{calls.refresh++;return null;}};
 const host=new TwinHost(control,{twinAdmissionPort:()=>({})} as never,{list:()=>[]} as never,resources);
 return {host:host as any,group,calls,close:()=>{host.close();control.close();}};
}

test('allowRecent skips remote refresh within the window; admission paths stay fresh',async()=>{
 const {host,group,calls,close}=fixture();
 try{
  expect(await host.prepareGroup(owner,group,{allowRecent:true})).toBe(true);expect(calls.refresh).toBe(1);
  for(let i=0;i<5;i++)expect(await host.prepareGroup(owner,group,{allowRecent:true})).toBe(true);
  expect(calls.refresh).toBe(1);expect(calls.current).toBeGreaterThan(1);
  expect(await host.prepareForAdmission(owner,group)).toBe(true);expect(calls.refresh).toBe(2);
  // window expiry forces a fresh check
  host.freshScopes.set(host.proofKey(group),Date.now()-16_000);
  expect(await host.prepareGroup(owner,group,{allowRecent:true})).toBe(true);expect(calls.refresh).toBe(3);
  // markChanged clears the memo
  host.markChanged(owner,group);expect(host.freshScopes.has(host.proofKey(group))).toBe(false);
 }finally{close();}
});

test.each([true,false])('active instance recovery refreshes restart-empty proof before cancel or resume (current=%s)',async current=>{
 const path=realpathSync(mkdtempSync(join(tmpdir(),'twin-host-recovery-refresh-'))),control=PersonalControlStore.open(path,{isUserEnabled:()=>true});
 const calls:string[]=[];
 const service={twinAdmissionPort:()=>({
  refresh:async()=>{calls.push('refresh');return current;},
  cancel:async()=>{calls.push('cancel');},resume:async()=>{calls.push('resume');},
  result:async()=>{calls.push('result');return {status:'running',text:null};},
 })};
 const host=new TwinHost(control,service as never,{list:()=>[]} as never);
 try{
  (control as any).twinReceipts=()=>({refuseUnauthorized:()=>{},active:()=>[{taskId:'task',identity:{ownerAccountId:owner},conversationId:'room',messageId:'message',senderId:'member',groupId:'group',revoked:false}]});
  const state={slot:'dws',
   consumer:{reconcilePending:()=>{},reconcileActive:async()=>{},recoverActive:()=>[],consumeNext:async()=>null},
   delivery:{sweep:async()=>{},reconcileTask:async()=>{}},identity:{ownerAccountId:owner},instances:new Map(),
  };
  state.instances.set('twin',{consumeNext:async()=>null});
  (host as any).owners.set(owner,state);
  await (host as any).tick();
  expect(calls).toEqual(current?['refresh','resume','result']:['refresh','cancel','result']);
 }finally{host.close();control.close();}
});

test('recent path still fails closed when the local version changed',async()=>{
 const {host,group,calls,close}=fixture();
 try{
  expect(await host.prepareGroup(owner,group,{allowRecent:true})).toBe(true);
  (host.resources as any).issue=()=>'unavailable';
  expect(await host.prepareGroup(owner,group,{allowRecent:true})).toBe(false);
  expect(host.freshScopes.has(host.proofKey(group))).toBe(false);expect(calls.refresh).toBe(1);
 }finally{close();}
});
