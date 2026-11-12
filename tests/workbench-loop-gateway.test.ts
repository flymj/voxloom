import { test, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { LoopStore } from '../src/loops/store.ts';
import { createWorkbenchLoopGateway } from '../src/loops/workbench-gateway.ts';

test('gateway scopes real loop rows to the live authenticated source and enforces revision', async () => {
  const db=new Database(':memory:'),store=new LoopStore(db);
  try {
    const source:any={intake:{sender:{subjectId:'alice'},conversationId:'conv',connectionId:'c',agentOwnerId:'alice',agentId:'agent'}};
    const row=store.createQueued({conversationKey:'key',agentId:'agent',goal:'goal',source,sessionKey:'s',now:1});
    let allowed=true;
    const gateway=createWorkbenchLoopGateway({store,resolve:async()=>({key:'key',enabled:true,allowed:()=>allowed}),reserve:async()=>{throw Error('unexpected')},cancel:async()=>{}});
    const common={accountId:'alice',sessionDigest:'a'.repeat(64),connectionId:'c',conversationId:'conv'};
    expect((await gateway({...common,action:'list'},()=>true)).loops).toHaveLength(1);
    await expect(gateway({...common,action:'pause',loopId:row.loopId,expectedRevision:2},()=>true)).rejects.toThrow();
    allowed=false; await expect(gateway({...common,action:'stop',loopId:row.loopId,expectedRevision:1},()=>true)).rejects.toThrow();
    expect(store.get(row.loopId)?.status).toBe('waiting');
  } finally {db.close();}
});

test('real shared-source resolution rejects a foreign session and revoked membership', async () => {
  const {mkdtempSync,realpathSync,rmSync} = await import('node:fs'); const {tmpdir}=await import('node:os'); const {join}=await import('node:path'); const {createHash}=await import('node:crypto');
  const {resolvePaths}=await import('../src/config/paths.ts'); const {Registry}=await import('../src/storage/registry.ts'); const {prepareAccountTenant}=await import('../src/accounts/tenant-layout.ts'); const {AgentCatalog}=await import('../src/accounts/agent-catalog.ts');
  const {WorkbenchGroupSharing}=await import('../src/channels/workbench/group-sharing.ts'); const {resolveWorkbenchLoopSource}=await import('../src/loops/workbench-source.ts');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'loop-share-'))), paths=resolvePaths(root), registry=Registry.open(paths.registryDb), accounts=registry.accounts();
  try {
    const owner=(await accounts.register({username:'owner',password:'Password-123456'})).user;
    const member=await accounts.register({username:'member',password:'Password-123456'}), other=await accounts.register({username:'other',password:'Password-123456'});
    const tenant=Registry.open(prepareAccountTenant(paths,owner.userId).paths.registryDb);
    const agent=tenant.createAgent({displayName:'agent',modelId:'fixture:model',continuousTask:{enabled:true}}); tenant.close();
    const group=accounts.createGroup({name:'group'});accounts.setGroupMembers(group.groupId,[owner.userId,member.user.userId]);accounts.setWorkbenchAgentShare(owner.userId,agent.agentId,[group.groupId],[]);
    const sharing=new WorkbenchGroupSharing({registry,catalog:new AgentCatalog(paths,accounts),ledger:()=>null,accountChoices:()=>[]});
    const entry=sharing.entries(member.user.userId,'root-connection')[0]!;
    const digest=(token:string)=>createHash('sha256').update(token).digest('hex');
    const cmd:any={accountId:member.user.userId,sessionDigest:digest(member.sessionToken),connectionId:'root-connection',conversationId:entry.conversationId,action:'list'};
    const source=resolveWorkbenchLoopSource(paths,registry,sharing,cmd); expect(source.enabled).toBe(true);expect(source.allowed()).toBe(true);
    expect(()=>resolveWorkbenchLoopSource(paths,registry,sharing,{...cmd,sessionDigest:digest(other.sessionToken)})).toThrow();
    accounts.setGroupMembers(group.groupId,[owner.userId]);expect(source.allowed()).toBe(false);
  } finally {registry.close();rmSync(root,{recursive:true,force:true});}
});

test('transport consumer scopes shared rows and rejects a revoked member and stale revision', async () => {
  const {mkdtempSync,realpathSync,rmSync}=await import('node:fs'); const {tmpdir}=await import('node:os'); const {join}=await import('node:path'); const {createHash}=await import('node:crypto');
  const {resolvePaths}=await import('../src/config/paths.ts'); const {Registry}=await import('../src/storage/registry.ts'); const {prepareAccountTenant}=await import('../src/accounts/tenant-layout.ts'); const {AgentCatalog}=await import('../src/accounts/agent-catalog.ts');
  const {WorkbenchGroupSharing}=await import('../src/channels/workbench/group-sharing.ts'); const {WorkbenchRooms}=await import('../src/channels/workbench/rooms.ts'); const {ChannelTaskLedger}=await import('../src/accounts/personal-tools/channel-ledger.ts');
  const {WorkbenchLoopTransport,requestWorkbenchLoop}=await import('../src/loops/workbench-transport.ts'); const {startWorkbenchLoopConsumer}=await import('../src/loops/workbench-gateway.ts'); const {loopConversationKey}=await import('../src/loops/channel-steering.ts'); const {loopView}=await import('../src/loops/execution-port.ts');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'loop-bridge-'))),paths=resolvePaths(root),registry=Registry.open(paths.registryDb),accounts=registry.accounts(), db=new Database(':memory:'),store=new LoopStore(db),ledger=ChannelTaskLedger.open(root);
  const sender=new WorkbenchLoopTransport(root),receiver=new WorkbenchLoopTransport(root); let consumer:ReturnType<typeof startWorkbenchLoopConsumer>|null=null;
  try {
    const owner=(await accounts.register({username:'owner',password:'Password-123456'})).user, member=await accounts.register({username:'member',password:'Password-123456'}), other=await accounts.register({username:'other',password:'Password-123456'});
    const tenant=Registry.open(prepareAccountTenant(paths,owner.userId).paths.registryDb),agent=tenant.createAgent({displayName:'agent',modelId:'fixture:model',continuousTask:{enabled:true}});tenant.close();
    const group=accounts.createGroup({name:'group'});accounts.setGroupMembers(group.groupId,[owner.userId,member.user.userId]);accounts.setWorkbenchAgentShare(owner.userId,agent.agentId,[group.groupId],[]);
    const catalog=new AgentCatalog(paths,accounts),sharing=new WorkbenchGroupSharing({registry,catalog,ledger:()=>ledger,accountChoices:()=>[]}),rooms=new WorkbenchRooms({registry,catalog,ledger:()=>ledger,shareInGroup:(id,ref)=>accounts.workbenchShareInGroup(id,ref)});
    const entry=sharing.entries(member.user.userId,'c')[0]!, digest=(s:string)=>createHash('sha256').update(s).digest('hex');
    const common={accountId:member.user.userId,sessionDigest:digest(member.sessionToken),connectionId:'c',conversationId:entry.conversationId};
    const service:any={loops:()=>store,cancelTask:async()=>{}};
    const coordinator:any={reserveWorkbenchLoop:async(anchor:any,_id:string,goal:string,resources:string[]|undefined,current:()=>boolean)=>{
      if(!current())throw Error('revoked'); const key=loopConversationKey({principal:owner.userId,provider:'workbench',connectionScope:anchor.connectionScope,conversationId:anchor.conversationId,ownerAccountId:anchor.agentOwnerId,agentId:anchor.agentId});
      return loopView(store.createQueued({conversationKey:key,agentId:anchor.agentId,goal,resources:resources??[],source:{intake:anchor,request:{userId:owner.userId}},sessionKey:'s',now:Date.now()}));}};
    consumer=startWorkbenchLoopConsumer({transport:receiver,ledger,coordinator,service,rooms,sharing,catalog,registry,paths});
    const created:any=await requestWorkbenchLoop(sender,{...common,action:'create',goal:'follow'},()=>true);expect(created.loop.status).toBe('waiting');
    const list:any=await requestWorkbenchLoop(sender,{...common,action:'list'},()=>true);expect(list.loops).toHaveLength(1);
    await expect(requestWorkbenchLoop(sender,{...common,action:'pause',loopId:created.loop.loopId,expectedRevision:2},()=>true)).rejects.toMatchObject({status:409});
    await expect(requestWorkbenchLoop(sender,{...common,accountId:other.user.userId,sessionDigest:digest(other.sessionToken),action:'list'},()=>true)).rejects.toMatchObject({status:404});
    const response=await rooms.handle(new Request('http://localhost/api/workbench/v1/rooms',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({groupId:group.groupId,title:'Room',memberIds:[member.user.userId],agentRefs:[{ownerAccountId:owner.userId,agentId:agent.agentId}]})}),owner,'c');
    const room=(await response!.json() as any).room, roomCommon={...common,conversationId:room.conversationId};
    const roomCreated:any=await requestWorkbenchLoop(sender,{...roomCommon,action:'create',goal:'follow room issues'},()=>true);
    expect(roomCreated.loop.status).toBe('waiting');
    expect((await requestWorkbenchLoop(sender,{...roomCommon,action:'list'},()=>true) as any).loops.map((x:any)=>x.loopId)).toContain(roomCreated.loop.loopId);
    await expect(requestWorkbenchLoop(sender,{...roomCommon,accountId:other.user.userId,sessionDigest:digest(other.sessionToken),action:'stop',loopId:roomCreated.loop.loopId,expectedRevision:1},()=>true)).rejects.toMatchObject({status:404});
    accounts.setWorkbenchAgentShare(owner.userId,agent.agentId,[group.groupId],['gitlab']);
    expect((await requestWorkbenchLoop(sender,{...common,action:'list'},()=>true) as any).loops).toEqual([]);
    await expect(requestWorkbenchLoop(sender,{...common,action:'stop',loopId:created.loop.loopId,expectedRevision:1},()=>true)).rejects.toMatchObject({status:404});
    accounts.setGroupMembers(group.groupId,[owner.userId]);
    await expect(requestWorkbenchLoop(sender,{...common,action:'stop',loopId:created.loop.loopId,expectedRevision:1},()=>true)).rejects.toMatchObject({status:404});
    expect(store.get(created.loop.loopId)?.status).toBe('waiting');
  } finally {await consumer?.stop();sender.close();receiver.close();ledger.close();registry.close();db.close();rmSync(root,{recursive:true,force:true});}
});

test('own-source resolves the tenant connection and refuses answer-only conversations', async () => {
  const {mkdtempSync,realpathSync,rmSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {createHash}=await import('node:crypto');
  const {resolvePaths}=await import('../src/config/paths.ts');const {Registry}=await import('../src/storage/registry.ts');const {prepareAccountTenant}=await import('../src/accounts/tenant-layout.ts');const {CredentialStore}=await import('../src/secrets/credential-store.ts');const {ensureWorkbenchConnection}=await import('../src/channels/workbench/ensure.ts');const {WorkbenchGroupSharing}=await import('../src/channels/workbench/group-sharing.ts');const {AgentCatalog}=await import('../src/accounts/agent-catalog.ts');const {resolveWorkbenchLoopSource}=await import('../src/loops/workbench-source.ts');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'loop-own-'))),paths=resolvePaths(root),registry=Registry.open(paths.registryDb),accounts=registry.accounts();
  try {
    const session=await accounts.register({username:'member',password:'Password-123456'}),layout=prepareAccountTenant(paths,session.user.userId),tenant=Registry.open(layout.paths.registryDb),credentials=CredentialStore.open(layout.paths.credentialsFile);
    const agent=tenant.createAgent({displayName:'agent',modelId:'fixture:model',continuousTask:{enabled:true}}),connection=ensureWorkbenchConnection(tenant,credentials),conversationId='agent:'+agent.agentId;
    tenant.discover({provider:'workbench',connectionId:connection.connectionId,conversationId,conversationKind:'direct',displayName:'agent',seenAt:Date.now()});const initial=tenant.bindGroup(connection.connectionId,conversationId,agent.agentId,null);const installation=tenant.setInstallationTaskMode(initial.installationId,'private_task',initial.revision);
    const sharing=new WorkbenchGroupSharing({registry,catalog:new AgentCatalog(paths,accounts),ledger:()=>null,accountChoices:()=>[]});const command:any={accountId:session.user.userId,sessionDigest:createHash('sha256').update(session.sessionToken).digest('hex'),connectionId:'root-connection',conversationId,action:'list'};
    const source=resolveWorkbenchLoopSource(paths,registry,sharing,command);expect((source.anchor as any).connectionId).toBe(connection.connectionId);expect(source.allowed()).toBe(true);
    tenant.setInstallationTaskMode(installation.installationId,'answer_only',installation.revision);expect(source.allowed()).toBe(false);tenant.close();
  } finally {registry.close();rmSync(root,{recursive:true,force:true});}
});
