import {expect,test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {chmodSync,mkdtempSync,realpathSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PersonalControlStore} from '../src/accounts/personal-tools/control-store.ts';
import {bootstrapBuiltinPlugins} from '../src/plugins/builtin-packages.ts';
import {createPersonalCredentialDirs} from '../src/accounts/personal-tools/credential-dirs.ts';
import {createManagedDwsContractHost} from '../src/accounts/personal-tools/digital-twin/managed-contract.ts';
import {TwinHost} from '../src/accounts/personal-tools/digital-twin/composition.ts';
import {removeAccountTestRoot} from './helpers/plugin-account.ts';

const owner='11111111-1111-4111-8111-111111111111';
const fields={type:{type:'string'},conversation_id:{type:'string',format:'open_conversation_id'},message_id:{type:'string',format:'open_message_id'},sender_open_dingtalk_id:{type:'string',format:'open_dingtalk_id'},content:{type:'string'}};
const event=(key:string,rule:string,required:string[])=>JSON.stringify({event_key:key,rule_type:rule,required_params:required,schema:{type:'object',properties:fields}});
const search=JSON.stringify({cli_path:'chat +chat-search',availability:'available',effect:'read',parameters:{query:{type:'string'},'page-all':{type:'boolean'},'page-limit':{type:'integer'}}});
const reply=JSON.stringify({cli_path:'chat +messages-reply',canonical_path:'chat.shortcut_messages_reply',availability:'available',effect:'write',confirmation:'user_required',parameters:{group:{type:'string'},'message-id':{type:'string'},content:{type:'string'},'idempotency-key':{type:'string'}}});
const chats=(conversationId:string,name:string)=>`{"chats":[{"openConversationId":"${conversationId}","name":"${name}"}],"count":1,"complete":true,"hasMore":false,"partial":false,"failedCount":0,"failures":[]}`;
const script=`#!/bin/sh
case "$*" in
*' version') printf 'Version: v1.0.62\\nCommit: 70323e1\\n' ;;
*' event schema user_im_message_receive_group --flatten') echo '${event('user_im_message_receive_group','group',['group'])}' ;;
*' event schema user_im_message_receive_at --flatten') echo '${event('user_im_message_receive_at','at',[])}' ;;
*' schema --cli-path chat +chat-search --compact') echo '${search}' ;;
*' schema --cli-path chat +messages-reply --compact') echo '${reply}' ;;
*' schema --cli-path contact user search --compact') echo '{"cli_path":"contact user search","canonical_path":"contact.search_contact_by_key_word","availability":"available","effect":"read","parameters":{"query":{"type":"string","property":"keyword"}}}' ;;
*' event consume --help') echo 'Usage: dws event consume --flatten --group' ;;
*' event stop --help') echo 'Usage: dws event stop [subscribe_id] --yes' ;;
*' chat +chat-search --query Other --page-all --page-limit 10 -f json') echo '${chats('other-room','Other')}' ;;
*' chat +chat-search --query Room --page-all --page-limit 10 -f json') echo '${chats('room','Room')}' ;;
*) exit 8 ;;
esac
`;

test('the instance page can still search and add a group while the listener holds the DWS stream slots', async () => {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'twin-instance-shared-contract-'))),binary=join(root,'dws');
  writeFileSync(binary,script);chmodSync(binary,0o700);
  const control=PersonalControlStore.open(root,{isUserEnabled:()=>true});
  const host=new TwinHost(control,{twinAdmissionPort:()=>{throw Error('unused');}},{list:()=>[{ownerAccountId:owner,agentId:'agent',revision:1,kind:'local'}]});
  try {
    bootstrapBuiltinPlugins(control,{VOXLOOM_DWS_BINARY:binary,VOXLOOM_DWS_SHA256:createHash('sha256').update(script).digest('hex')});
    control.installations().setInstalled(owner,'dws',{installed:true,expectedRevision:0,idempotencyKey:randomUUID()});
    const auth=control.claimProvider(owner,'dws','auth'),{generation}=control.beginCandidate(auth,'login');
    control.activateCandidate(auth,'login',generation,{subjectId:'person',organizationId:'org',displayName:'Owner'},[{id:'dws',ready:true,reason:null}]);
    control.releaseClaim(auth);
    createPersonalCredentialDirs(root).ensureGenerationDir(owner,'dws',generation);
    await host.saveConfig(owner,{agentId:'agent',enabled:false,expectedRevision:0});
    const identity=control.digitalTwins().getConfig(owner)!.identity;
    // The twin listener verifies the pinned contract on the composition's contract host when it binds its stream.
    expect((await host.search(owner,'Room')).candidates).toHaveLength(1);
    const twin=await host.instanceHttp.create(owner,{name:'甲',agentId:'agent',defaultAliases:['a']});
    const db=new Database(join(root,'control/personal-tools.sqlite'));
    db.query('UPDATE twin_instances SET enabled=1 WHERE id=?').run(twin.id);
    db.query(`INSERT INTO twin_groups(id,owner,identity_json,organization_id,subject_id,generation,conversation_id,name,enabled,reply_mode,scope_json,revision,twin_id) VALUES('gb',?,?,?,?,?,?,?,1,'approval','{}',1,?)`).run(owner,JSON.stringify(identity),identity.organizationId,identity.subjectId,generation,'room','Room',twin.id);
    db.close();
    // Exactly what the running listener owns: one exclusive claim per selected group plus the at-me slot.
    const slots=control.claimTwinStream(owner,generation);
    try {
      const added=await host.instanceHttp.selectGroups(owner,twin.id,[(await host.instanceHttp.search(owner,twin.id,'Other')).candidates[0]!.id]);
      expect(added.map(group=>group.name)).toEqual(['Other']);
      const separate=createManagedDwsContractHost(control);
      // A one-shot health probe still shares DWS with the resident stream; only a second stream
      // or an operation claim stays exclusive.
      try {expect(await separate.probe(identity,new AbortController().signal)).toBe(true);}
      finally {await separate.host.shutdown();}
    } finally {control.releaseTwinStream(slots);}
  } finally {await host.stop();host.close();control.close();removeAccountTestRoot(root);}
});
