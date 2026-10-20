import {test,expect} from 'bun:test';
import {makeDispatchFixture} from './helpers/dispatch-fixture.ts';
import {GroupMemoryBroker} from '../src/knowledge/group-memory-tool.ts';
import {withFeatures} from '../src/config/features.ts';
test('explicit recall with query still returns an active observation when automatic retrieval is off',()=>{
 const f=makeDispatchFixture();const i=f.bind('g1','Agent','协助群成员'); const s=f.workspaceManager.open(i);
 const row=s.memory().create({origin:'dream',sourceRuntimeRunId:'dream:m11review#1', title:'端口',content:'recallfalcon 部署端口为9443',learning:{sourceForgetEpoch:0},activate:{tier:'observation'},createdAt:Date.now()});
 if(row.outcome!=='created')throw Error(row.outcome);
 f.registry.recordHostCapabilityGrant({clientRequestId:'req',capability:'group_memory',agentId:i.agentId,installationId:i.installationId,bindingEpoch:i.bindingEpoch,sourceForgetEpoch:0,senderId:'alice',source:'conversation',sourceId:'inbox'});
 const b=new GroupMemoryBroker({registry:f.registry,workspaces:f.workspaceManager});const c={subject_id:i.agentId,session_id:'s',run_id:'r',client_request_id:'req',call_id:'c'};
 const result=withFeatures(['group-memory'],()=>({withoutQuery:b.recall(c,{}),withQuery:b.recall({...c,call_id:'c2'},{query:'recallfalcon'})}));
 expect((result.withoutQuery.entries as any[]).length).toBe(1);
 expect((result.withQuery.entries as any[]).length).toBe(1);
});
