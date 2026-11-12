import { randomUUID } from 'node:crypto';
import type { VoxLoomPaths } from '../config/paths.ts';
import type { Registry } from '../storage/registry.ts';
import { tenantRegistryFile } from '../chat/directory.ts';
import { Registry as TenantRegistry } from '../storage/registry.ts';
import type { WorkbenchGroupSharing } from '../channels/workbench/group-sharing.ts';
import type { SubmitIntakeInput } from '../accounts/personal-tools/channel-ledger.ts';
import { PLATFORM_OWNER_ACCOUNT_ID } from '../accounts/personal-tools/channel-ledger.ts';
import { loadTenantAgentDefinition } from '../accounts/personal-tools/agent-run.ts';
import { loopConversationKey } from './channel-steering.ts';
import type { LoopOnlyCommand as LoopCommand } from './workbench-transport.ts';
import { AccountHttpError } from '../accounts/http.ts';

/** Re-resolves tenant installation and live share; no caller-selected owner is trusted. */
export function resolveWorkbenchLoopSource(paths:VoxLoomPaths,registry:Registry,sharing:WorkbenchGroupSharing,command:LoopCommand) {
  const account=registry.accounts().getSessionByDigest(command.sessionDigest);
  if(!account || account.userId!==command.accountId) throw new AccountHttpError(404,'not_found','Not found.');
  const snapshot=():{input:SubmitIntakeInput;enabled:boolean;signature:string;key:string}|null => {
    const nowAccount=registry.accounts().getSessionByDigest(command.sessionDigest);
    if(!nowAccount || nowAccount.userId!==command.accountId)return null;
    const messageId=`loop-ui:${randomUUID()}`;
    let input:SubmitIntakeInput;
    if(command.conversationId.startsWith('shared:')) {
      const row=sharing.entries(command.accountId,command.connectionId).find(item=>item.conversationId===command.conversationId);
      if(!row)return null;
      const ref={ownerAccountId:row.ownerAccountId,agentId:row.sourceAgentId}, share=registry.accounts().workbenchShareFor(command.accountId,ref);
      if(!share)return null;
      input={provider:'workbench',hostAccountId:PLATFORM_OWNER_ACCOUNT_ID,connectionId:command.connectionId,installationId:row.installationId,
        conversationId:row.conversationId,conversationKind:'direct',messageId,
        sender:{clientId:command.connectionId,corpId:command.accountId,subjectKind:'account',subjectId:command.accountId,displayName:nowAccount.displayName},
        agentOwnerId:ref.ownerAccountId,agentId:ref.agentId,agentRevision:row.installationRevision,text:'Continuous task',
        capabilitySource:{accountId:ref.ownerAccountId,pluginIds:share.pluginIds,bindingEpoch:share.revision}};
    } else {
      const file=tenantRegistryFile(paths,command.accountId); if(!file)return null;
      const tenant=TenantRegistry.openReadOnly(file); if (!tenant) return null;
      try {
        const installation=tenant.listInstallations().find(i=>i.provider==='workbench' && i.conversationId===command.conversationId && i.enabled && i.state==='active' && i.taskMode==='private_task');
        if(!installation)return null;
        const connection=tenant.getConnection(installation.connectionId), agent=tenant.getAgent(installation.agentId);
        if(!connection?.enabled || connection.provider!=='workbench' || !agent?.enabled || agent.kind!=='local')return null;
        input={provider:'workbench',hostAccountId:command.accountId,connectionId:connection.connectionId,installationId:installation.installationId,conversationId:installation.conversationId,conversationKind:'direct',messageId,
          sender:{clientId:connection.connectionId,corpId:command.accountId,subjectKind:'account',subjectId:command.accountId,displayName:nowAccount.displayName},
          agentOwnerId:command.accountId,agentId:agent.agentId,agentRevision:agent.revision,text:'Continuous task'};
      } finally {tenant.close();}
    }
    const agent=loadTenantAgentDefinition(paths,{ownerAccountId:input.agentOwnerId,agentId:input.agentId,revision:0});
    if(!agent?.enabled || agent.kind!=='local')return null;
    const scope=`workbench:${input.connectionId}:${command.accountId}`;
    const principal=input.capabilitySource?.accountId ?? command.accountId;
    const key=loopConversationKey({principal,provider:'workbench',connectionScope:scope,conversationId:input.conversationId,ownerAccountId:input.agentOwnerId,agentId:input.agentId});
    const signature=JSON.stringify([key,input.installationId,input.capabilitySource ?? null,agent.continuousTask.enabled]);
    return {input,enabled:agent.continuousTask.enabled,signature,key};
  };
  const resolved=snapshot(); if(!resolved)throw new AccountHttpError(404,'not_found','Not found.');
  return {key:resolved.key,enabled:resolved.enabled,anchor:resolved.input,allowed:()=>snapshot()?.signature===resolved.signature};
}
