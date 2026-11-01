import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { resolvePaths } from '../src/config/paths.ts';
import { Registry } from '../src/storage/registry.ts';
import { prepareAccountTenant } from '../src/accounts/tenant-layout.ts';
import { CredentialStore } from '../src/secrets/credential-store.ts';
import { ensureWorkbenchConnection } from '../src/channels/workbench/ensure.ts';
import { workbenchConversationId } from '../src/channels/workbench/model.ts';
import { AppHost } from '../src/app.ts';
import { startAdminConsole } from '../src/admin/console-server.ts';
import { removeBuiltinFixture } from './helpers/plugin-builtins.ts';
import { LoopScheduler } from '../src/loops/scheduler.ts';

test('real Workbench HTTP and Console coordinate loop lifecycle and recheck shared membership', async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'workbench-loop-http-'))),paths=resolvePaths(root),registry=Registry.open(paths.registryDb),accounts=registry.accounts();
  // This exercises HTTP controls and their exact CAS revisions, not cycle
  // execution. A background tick may legitimately revise a waiting loop.
  const schedulerStart=spyOn(LoopScheduler.prototype,'start').mockImplementation(()=>{});
  let app:AppHost|null=null,consoleHost:Awaited<ReturnType<typeof startAdminConsole>>|null=null;
  try {
    const owner=await accounts.register({username:'owner',password:'Password-123456'}),member=await accounts.register({username:'member',password:'Password-123456'}),other=await accounts.register({username:'other',password:'Password-123456'});
    const layout=prepareAccountTenant(paths,owner.user.userId),tenant=Registry.open(layout.paths.registryDb),credentials=CredentialStore.open(layout.paths.credentialsFile);
    const agent=tenant.createAgent({displayName:'Loop agent',modelId:'fixture:model',continuousTask:{enabled:true}}),connection=ensureWorkbenchConnection(tenant,credentials),conversation=workbenchConversationId(agent.agentId);
    tenant.discover({provider:'workbench',connectionId:connection.connectionId,conversationId:conversation,conversationKind:'direct',displayName:'Loop agent',seenAt:Date.now()});
    const installed=tenant.bindGroup(connection.connectionId,conversation,agent.agentId,null);tenant.setInstallationTaskMode(installed.installationId,'private_task',installed.revision);tenant.close();
    const group=accounts.createGroup({name:'Engineering'});accounts.setGroupMembers(group.groupId,[owner.user.userId,member.user.userId]);accounts.setWorkbenchAgentShare(owner.user.userId,agent.agentId,[group.groupId],[]);
    consoleHost=await startAdminConsole({paths,port:0,token:'console-e2e-token'});
    app=await AppHost.start(paths,{workbench:{hostname:'127.0.0.1',port:0}});
    const origin=new URL(app.workbenchOpenUrl!).origin;
    const call=async(session:typeof owner,path:string,method='GET',body?:unknown,accountId=session.user.userId)=>{
      const response=await fetch(origin+path,{method,headers:{cookie:`voxloom_session=${session.sessionToken}`,'x-voxloom-account-id':accountId,origin,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});
      return {status:response.status,body:await response.json() as any};
    };
    const path='/api/workbench/v1/conversations/'+encodeURIComponent(conversation)+'/loops';
    const created=await call(owner,path,'POST',{goal:'Track this issue'});expect(created.status).toBe(200);expect(created.body.loop).toMatchObject({goal:'Track this issue',status:'waiting',revision:1});
    const id=created.body.loop.loopId;
    expect((await call(other,path)).status).toBe(404);
    expect((await call(owner,path,'POST',{goal:'x'},other.user.userId)).status).toBe(409);
    expect((await call(owner,`${path}/${id}/pause`,'POST',{expectedRevision:2})).status).toBe(409);
    const paused=await call(owner,`${path}/${id}/pause`,'POST',{expectedRevision:1});expect(paused.status).toBe(200);expect(paused.body.loop.status).toBe('paused');
    const resumed=await call(owner,`${path}/${id}/resume`,'POST',{expectedRevision:paused.body.loop.revision});expect(resumed.status).toBe(200);expect(resumed.body.loop.status).toBe('waiting');
    const stopped=await call(owner,`${path}/${id}/stop`,'POST',{expectedRevision:resumed.body.loop.revision});expect(stopped.status).toBe(200);expect(stopped.body.loop.status).toBe('stopped');
    expect((await call(owner,path)).body.loops.find((row:any)=>row.loopId===id)?.status).toBe('stopped');
    const shared=`shared:${member.user.userId}:${owner.user.userId}:${encodeURIComponent(agent.agentId)}`,sharedPath='/api/workbench/v1/conversations/'+encodeURIComponent(shared)+'/loops';
    const sharedCreated=await call(member,sharedPath,'POST',{goal:'Follow shared issue'});expect(sharedCreated.status).toBe(200);
    accounts.setGroupMembers(group.groupId,[owner.user.userId]);
    expect((await call(member,sharedPath)).status).toBe(404);
    expect((await call(member,`${sharedPath}/${sharedCreated.body.loop.loopId}/stop`,'POST',{expectedRevision:sharedCreated.body.loop.revision})).status).toBe(404);
    accounts.logout(owner.sessionToken);expect((await call(owner,path)).status).toBe(401);
  } finally {try {await app?.close();await consoleHost?.stop();registry.close();removeBuiltinFixture(root);} finally {schedulerStart.mockRestore();}}
}, 30000);
