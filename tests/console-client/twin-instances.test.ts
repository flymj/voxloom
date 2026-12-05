import {test,expect} from 'bun:test';
import {ApiError,responseError} from '../../src/admin/console/client/core/errors.ts';
import {featureHarness,deferred,flush} from './support/feature-harness.ts';
import {emptyAgentDraft} from '../../src/admin/console/client/features/agents/model.ts';

test('knowledge sharing preserves separate self and explicit platform bindings with the same KB id',async()=>{
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{
  if(path==='/api/auth/v1/agents'||path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];
  if(path.endsWith('/config'))return instance();if(path.endsWith('/groups'))return[group()];
  if(path.endsWith('/status'))return{state:'ready',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};
  if(path.endsWith('/resources'))return{skills:[],plugins:[],mcp:[],knowledge:{agentRevision:1,agentRefs:['manual','p:platform/manual'],selection:{mode:'inherit'},selectedRefs:['manual','p:platform/manual'],catalog:{status:'ready',kbs:[{ref:'manual',source:'self',sourceId:'self',label:'self',kbId:'manual',name:'个人手册',queryable:true,docs:1},{ref:'p:platform/manual',source:'provisioned',sourceId:'p:platform',label:'平台',kbId:'manual',name:'平台手册',queryable:true,docs:0}]}}};
  throw Error(path);
 },false,[{twinId:id,tab:'sharing'}]);
 await h.page.refresh();h.byId('twin-select-'+other).click();await flush();h.button('配置共享资源').click();await flush();
 expect(h.page.node.textContent).toContain('个人手册');expect(h.page.node.textContent).toContain('平台手册');h.dispose();
});
const base='/api/auth/v1/personal-digital-twins';
const id='aaaaaaaa-1111-4111-8111-111111111111',other='bbbbbbbb-2222-4222-8222-222222222222';
const instance=(extra:Record<string,unknown>={})=>({id,name:'工作助手',agentId:'agent-a',enabled:false,revision:7,defaultAliases:['work'],archivedAt:null,bindingCount:2,state:null,observer:{organizationId:'org',subjectId:'self',generation:1},...extra});
test('an empty instance exposes group search beside a separate settings card',async()=>{
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{
  if(path.endsWith('/config'))return instance({bindingCount:0});
  if(path.endsWith('/status'))return{state:'stopped',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};
  if(path.endsWith('/group-search'))return{candidates:[{id:other,name:'Kafe',hint:'group',expiresAt:9999999999999}],complete:true};
  return[];
 },false,[{twinId:id}]);
 await h.page.refresh();
 expect(h.page.node.querySelector('.twin-detail-settings')?.querySelector('#twin-instance-name')).toBeTruthy();
 expect(h.page.node.querySelector('.twin-toolbar')?.querySelector('input')).toBeNull();
 expect(h.page.node.querySelector('#twin-group-filter')).toBeNull();
 expect(h.page.node.querySelector('.twin-add-group')?.open).toBe(true);
 h.input('twin-search','Kafe');h.button('搜索群').click();await flush();
 expect(h.byId('twin-candidate-'+other).checked).toBe(false);
 expect(h.calls.filter(c=>c.options?.method).map(c=>c.path)).toEqual([base+'/'+id+'/group-search']);
 h.dispose();
});
test('instance list reads real scoped API and legacy entry resolves persisted default instead of first item',async()=>{
 const handler=async(path:string)=>{if(path===base)return{instances:[instance({id:other,name:'另一个分身'}),instance()],legacyDefaultId:id};if(path==='/api/auth/v1/agents')return[];throw Error(path);};
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',handler);await h.page.refresh();await flush();expect(h.page.node.textContent).toContain('工作助手');expect(h.page.node.textContent).toContain('共享监听 · 未读取');expect(h.calls.every(c=>!c.path.startsWith('/api/auth/v1/personal-digital-twin/'))).toBe(true);h.dispose();
 const legacy=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',handler,false,[{legacy:true}]);await legacy.page.refresh();expect(legacy.navigations).toEqual(['#digital-twins/'+id]);legacy.dispose();
});
test('legacy missing default does not select an arbitrary instance',async()=>{const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>path===base?{instances:[instance()],legacyDefaultId:null}:[],false,[{legacy:true}]);await h.page.refresh();expect(h.navigations).toEqual([]);expect(h.page.node.textContent).toContain('尚无默认分身');h.dispose();});

test('instance detail reads only its own endpoints and rejects a mismatched config id',async()=>{const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{if(path==='/api/auth/v1/agents'||path==='/api/auth/v1/plugins')return[];if(path===base+'/'+id+'/config')return instance({id:other});if(path.endsWith('/groups')||path.endsWith('/drafts'))return[];if(path.endsWith('/status'))return{state:'stopped',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:id}]);await h.page.refresh();expect(h.calls.filter(c=>c.path.includes('personal-digital-twin')).every(c=>c.path.startsWith(base+'/'+id+'/'))).toBe(true);expect(h.page.node.textContent).toContain('操作未确认');h.dispose();});
test('create separates display name from aliases and rejects invalid characters and sends disabled-only creation contract',async()=>{
 const writes:any[]=[];const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method){writes.push({path,...options});return instance({revision:1,bindingCount:0});}if(path===base)return{instances:[],legacyDefaultId:null};if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];throw Error(path);});await h.page.refresh();h.button('新建分身').click();h.input('twin-create-name','中文分身');h.input('twin-create-agent','agent-a','change');h.input('twin-create-aliases','bad!');h.input('twin-create-additional-instructions','关注发布');h.button('创建分身').click();await flush();expect(writes).toHaveLength(0);expect(h.page.isDirty()).toBe(true);h.input('twin-create-aliases','work');h.button('创建分身').click();await flush();expect(writes).toEqual([{path:base,method:'POST',body:{name:'中文分身',agentId:'agent-a',defaultAliases:['work'],additionalInstructions:'关注发布'}}]);expect(h.navigations).toEqual(['#digital-twins/'+id]);h.dispose();
});
test('archive requires confirmation and sends the selected instance revision',async()=>{const writes:any[]=[];const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method){writes.push({path,...options});return instance({archivedAt:123,enabled:false,revision:8});}if(path===base)return{instances:[instance()],legacyDefaultId:id};return[];});await h.page.refresh();h.button('归档').click();await flush();expect(writes).toHaveLength(0);h.button('确认归档').click();await flush();expect(writes).toEqual([{path:base+'/'+id+'/archive',method:'POST',body:{expectedRevision:7}}]);h.dispose();});
test('create allows an empty default alias',async()=>{const writes:any[]=[];const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method){writes.push({path,...options});return instance({revision:1,bindingCount:0,defaultAliases:[]});}if(path===base)return{instances:[],legacyDefaultId:null};if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];throw Error(path);});await h.page.refresh();h.button('新建分身').click();h.input('twin-create-name','无触发名分身');h.input('twin-create-agent','agent-a','change');h.button('创建分身').click();await flush();expect(writes).toEqual([{path:base,method:'POST',body:{name:'无触发名分身',agentId:'agent-a',defaultAliases:[]}}]);h.dispose();});
test('delete requires confirmation and sends the selected instance revision',async()=>{const writes:any[]=[];const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method){writes.push({path,...options});return null;}if(path===base)return{instances:[instance()],legacyDefaultId:id};return[];});await h.page.refresh();h.button('删除').click();await flush();expect(writes).toHaveLength(0);h.button('确认删除').click();await flush();expect(writes).toEqual([{path:base+'/'+id+'/delete',method:'POST',body:{expectedRevision:7}}]);expect(h.page.node.textContent).not.toContain('工作助手');expect(h.page.node.textContent).toContain('已提交删除，请刷新确认');h.dispose();});
const group=(extra:Record<string,unknown>={})=>({id:other,twinId:id,name:'团队',enabled:true,replyMode:'approval',hostExecutionAuthorized:false,selfTriggerEnabled:false,triggerAliases:['work'],aliasOverride:null,defaultReceiver:false,revision:3,instructions:'关注事故和发布',monitorEnabled:true,monitorAction:'prompt',share:{skills:[],plugins:[],mcp:[]},...extra});
test('detail keeps instance name aliases and group inheritance drafts scoped with original CAS through refresh',async()=>{let rev=7;const writes:any[]=[];const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method){writes.push({path,...options});return{};}if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance({revision:rev});if(path.endsWith('/groups'))return[group()];if(path.endsWith('/status'))return{state:'ready',reason:null,coverage:'uncertain',history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:id}]);await h.page.refresh();h.input('twin-instance-name','研发分身');h.input('twin-instance-aliases','dev');rev=8;await h.page.refresh();h.button('保存全部修改').click();await flush();expect(writes[0]).toEqual({path:base+'/'+id+'/configuration',method:'PUT',body:{expectedRevision:7,name:'研发分身',agentId:'agent-a',enabled:false,defaultAliases:['dev'],additionalInstructions:'',groups:[]}});const inherit=h.byId('twin-alias-inherit-'+other);expect(inherit.checked).toBe(true);inherit.checked=false;inherit.dispatch('change');h.input('twin-aliases-'+other,'team');const receiver=h.byId('twin-role-'+other);expect(receiver.value).toBe('keyword');h.button('共享能力').click();h.button('运行配置').click();h.button('保存全部修改').click();await flush();expect(writes[1].path).toBe(base+'/'+id+'/configuration');expect(writes[1].body.groups[0]).toMatchObject({expectedRevision:3,aliasOverride:['team'],defaultReceiver:true});expect(writes[1].body.groups[0]).not.toHaveProperty('triggerAliases');h.dispose();});
test('empty or disconnected list can open DWS and Agent setup without creating an instance',async()=>{const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{if(path===base)return{instances:[],legacyDefaultId:null};if(path==='/api/auth/v1/agents'||path==='/api/auth/v1/plugins'||path==='/agents')return[];throw Error(path);});await h.page.refresh();h.button('钉钉连接').click();await flush();expect(h.page.node.textContent).toContain('重新读取连接');expect(h.calls.some(c=>c.path==='/api/auth/v1/plugins')).toBe(true);h.button('完成').click();await flush();h.button('创建 Agent').click();await flush();expect(h.navigations).toContain('#agents/new');expect(h.calls.some(c=>c.path==='/agents')).toBe(false);expect(h.calls.filter(c=>c.options?.method)).toHaveLength(0);h.dispose();});
test('archived instance retains diagnostics but disables configuration writes',async()=>{const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance({archivedAt:100});if(path.endsWith('/groups'))return[group()];if(path.endsWith('/status'))return{state:'stopped',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:id}]);await h.page.refresh();expect(h.button('保存全部修改').disabled).toBe(true);expect(h.byId('twin-host-access-'+other).disabled).toBe(true);expect(h.button('日志与诊断').disabled).toBe(false);h.button('日志与诊断').click();expect(h.page.node.textContent).toContain('当前分身诊断');expect(h.calls.filter(c=>c.options?.method)).toHaveLength(0);h.dispose();});
test('B detail rejects a legacy A group response and does not expose its name',async()=>{const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path===base+'/'+other+'/config')return instance({id:other,name:'B'});if(path===base+'/'+other+'/groups')return[group({name:'A的私人群'})];if(path===base+'/'+other+'/status')return{state:'stopped',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:other}]);await h.page.refresh();expect(h.page.node.textContent).not.toContain('A的私人群');expect(h.page.node.textContent).toContain('操作未确认');expect(h.calls.filter(c=>c.path.includes('personal-digital-twin')).every(c=>c.path.startsWith(base+'/'+other+'/'))).toBe(true);h.dispose();});
test('archived instance retains diagnostics but disables configuration writes',async()=>{const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{if(path==='/api/auth/v1/agents'||path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance({archivedAt:100});if(path.endsWith('/groups'))return[group()];if(path.endsWith('/status'))return{state:'stopped',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:id}]);await h.page.refresh();expect(h.button('保存分身').disabled).toBe(true);expect(h.byId('twin-host-access-'+other).disabled).toBe(true);expect(h.button('日志与诊断').disabled).toBe(false);h.button('日志与诊断').click();expect(h.page.node.textContent).toContain('当前分身诊断');expect(h.calls.filter(c=>c.options?.method)).toHaveLength(0);h.dispose();});
test('B detail rejects a legacy A group response and does not expose its name',async()=>{const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{if(path==='/api/auth/v1/agents'||path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path===base+'/'+other+'/config')return instance({id:other,name:'B'});if(path===base+'/'+other+'/groups')return[group({name:'A的私人群'})];if(path===base+'/'+other+'/status')return{state:'stopped',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:other}]);await h.page.refresh();expect(h.page.node.textContent).not.toContain('A的私人群');expect(h.page.node.textContent).toContain('操作未确认');expect(h.calls.filter(c=>c.path.includes('personal-digital-twin')).every(c=>c.path.startsWith(base+'/'+other+'/'))).toBe(true);h.dispose();});
test('late creation response after owner scope disposal cannot navigate or resurrect a draft',async()=>{let complete!:(value:unknown)=>void;const result=new Promise(resolve=>complete=resolve);const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method)return result;if(path===base)return{instances:[],legacyDefaultId:null};return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'A'}];});await h.page.refresh();h.button('新建分身').click();h.input('twin-create-name','测试');h.input('twin-create-agent','agent-a','change');h.input('twin-create-aliases','test');h.button('创建分身').click();await flush();expect(h.page.isBusy()).toBe(true);expect(await h.page.beforeLeave()).toBe(false);h.dispose();complete(instance());await flush();expect(h.navigations).toEqual([]);});

test('default receiver conflicts block direct retry until a real edit rebases the preserved draft',async()=>{const writes:any[]=[];let revision=3;const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method){writes.push({path,...options});throw responseError(409,{code:'conflict'});}if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance();if(path.endsWith('/groups'))return[group({revision})];if(path.endsWith('/status'))return{state:'ready',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:id}]);await h.page.refresh();expect(h.byId('twin-role-'+other).value).toBe('keyword');h.input('twin-role-'+other,'observe','change');h.button('保存全部修改').click();await flush();expect(h.page.isDirty()).toBe(true);expect(h.byId('twin-role-'+other).value).toBe('observe');expect(writes).toHaveLength(1);revision=4;await h.page.refresh();expect(h.byId('twin-role-'+other).value).toBe('observe');h.button('保存全部修改').click();await flush();expect(writes).toHaveLength(1);expect(h.page.node.textContent).toContain('不要直接重发');h.input('twin-mode-'+other,'automatic','change');h.button('保存全部修改').click();await flush();expect(writes).toHaveLength(2);expect(writes[1].body.groups[0].expectedRevision).toBe(4);expect(writes.every(x=>x.path===base+'/'+id+'/configuration')).toBe(true);h.dispose();});
test('list refresh disables an existing creation form until the read finishes without losing its draft',async()=>{let reads=0,finish!:(value:unknown)=>void;const pending=new Promise(resolve=>finish=resolve);const data={instances:[],legacyDefaultId:null};const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>path===base?(++reads===1?data:pending):[]);await h.page.refresh();h.button('新建分身').click();h.input('twin-create-name','保留草稿');h.button('刷新').click();await flush();expect(h.byId('twin-create-name').disabled).toBe(true);finish(data);await flush();expect(h.byId('twin-create-name').value).toBe('保留草稿');expect(h.byId('twin-create-name').disabled).toBe(false);h.dispose();});
test('legacy and create navigation happen after the page releases the real shell busy guard',async()=>{const data={instances:[instance()],legacyDefaultId:id};const open=async(legacy:boolean)=>{const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>options?.method?instance():path===base?data:[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'A'}],false,[legacy?{legacy:true}:{}]);const busy:boolean[]=[];h.context.navigate=()=>busy.push(h.page.isBusy());await h.page.refresh();return{h,busy};};const a=await open(true);expect(a.busy).toEqual([false]);a.h.dispose();const b=await open(false);b.h.button('新建分身').click();b.h.input('twin-create-name','新分身');b.h.input('twin-create-agent','agent-a','change');b.h.input('twin-create-aliases','new');b.h.button('创建分身').click();await flush();expect(b.busy).toEqual([false]);b.h.dispose();});
test('A dirty default-true form cannot reclaim default after B switches the channel and bumps both revisions',async()=>{let switched=false;const writes:any[]=[];const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method){writes.push(options.body);throw responseError(409,{code:'conflict'});}if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance();if(path.endsWith('/groups'))return[group({revision:switched?4:3,defaultReceiver:!switched})];if(path.endsWith('/status'))return{state:'ready',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:id}]);await h.page.refresh();expect(h.byId('twin-role-'+other).value).toBe('keyword');h.input('twin-mode-'+other,'automatic','change');switched=true;await h.page.refresh();h.button('保存全部修改').click();await flush();expect(writes).toHaveLength(1);expect(writes[0].groups[0]).toMatchObject({expectedRevision:3,defaultReceiver:true,replyMode:'automatic'});expect(h.page.isDirty()).toBe(true);expect(h.page.node.textContent).toContain('群“团队”的配置已被其他页面更新，未保存任何修改');h.dispose();});
test('instance view allows an empty default alias and keeps the observer identity',async()=>{const modulePath='../../src/admin/console/client/features/personal-account/twin-instance-contract.ts';const {instanceView,instanceAliases}=await import(modulePath);expect(instanceView(instance({defaultAliases:[]})).defaultAliases).toEqual([]);expect(instanceAliases([])).toEqual([]);expect(instanceView(instance({defaultAliases:['twin-1234abcd']})).defaultAliases).toEqual(['twin-1234abcd']);expect(instanceView(instance()).observer).toEqual({organizationId:'org',subjectId:'self',generation:1});});
test('group roles map observe mention and keyword onto alias override and default receiver',async()=>{
 let current=group({triggerAliases:['work'],defaultReceiver:true,aliasOverride:null});const writes:any[]=[];
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method){writes.push({path,...options});const body=options.body as any;current={...current,...body,triggerAliases:body.aliasOverride??body.triggerAliases??[]};return{};}if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance();if(path.endsWith('/groups'))return[current];if(path.endsWith('/status'))return{state:'ready',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:id}]);
 await h.page.refresh();expect(h.byId('twin-role-'+other).value).toBe('keyword');
 h.input('twin-role-'+other,'observe','change');expect(h.page.isDirty()).toBe(true);h.button('保存全部修改').click();await flush();
 expect(writes[0].body.groups[0]).toMatchObject({expectedRevision:3,aliasOverride:[],defaultReceiver:false});expect(h.byId('twin-role-'+other).value).toBe('observe');
 h.input('twin-role-'+other,'mention','change');h.button('保存全部修改').click();await flush();
 expect(writes[1].body.groups[0]).toMatchObject({aliasOverride:[],defaultReceiver:true});expect(h.byId('twin-role-'+other).value).toBe('mention');
 h.input('twin-role-'+other,'keyword','change');h.input('twin-aliases-'+other,'team');h.button('保存全部修改').click();await flush();
 expect(writes[2].body.groups[0]).toMatchObject({aliasOverride:['team'],defaultReceiver:true});h.dispose();
});
test('monitor controls persist independently of observer role',async()=>{
 const writes:any[]=[];const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{writes.push({path,options});if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance();if(path.endsWith('/groups'))return[group({defaultReceiver:false})];if(path.endsWith('/status'))return{state:'ready',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:id}]);
 await h.page.refresh();expect(h.byId('twin-monitor-enabled-'+other).checked).toBe(true);
 h.input('twin-monitor-action-'+other,'owner','change');h.input('twin-monitor-instructions-'+other,'关注事故、发布和回归','input');
 h.button('保存全部修改').click();await flush();
 const update=writes.filter(call=>call.options?.method==='PUT').at(-1)!;
 expect(update.options.body.groups[0]).toMatchObject({monitorEnabled:true,monitorAction:'owner',instructions:'关注事故、发布和回归',expectedRevision:3});
 expect(h.page.node.textContent).toContain('主动判断与回复');expect(h.page.node.textContent).toContain('观察者（不响应 @ 或关键词）');h.dispose();
});

test('monitor history retries only failed or overflow evaluations',async()=>{
 const eid='a'.repeat(32),otherEid='b'.repeat(32),calls:any[]=[];
 const telemetry={generatedAt:1700000000000,retention:{perGroup:500,recent:50},totals:{messages:2,senders:1,messages24h:2,triggers:0,pending:0,active:0,lastMessageAt:1700000000000},groups:[],messages:[{id:'failed',groupId:other,groupName:'团队',senderId:'u1',senderName:null,text:'失败消息',at:1700000000000,triggered:false,evaluationId:eid,monitorState:'failed',monitorReason:'transport failed'},{id:'pending',groupId:other,groupName:'团队',senderId:'u1',senderName:null,text:'等待消息',at:1700000000000,triggered:false,evaluationId:otherEid,monitorState:'pending',monitorReason:null}]};
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{calls.push({path,options});if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance();if(path.endsWith('/groups'))return[group()];if(path.endsWith('/status'))return{state:'ready',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};if(path===base+'/'+id+'/telemetry')return telemetry;if(path===base+'/'+id+'/monitor-evaluations/'+eid+'/retry')return{evaluationId:eid,twinId:id,groupId:other,messageId:'failed',state:'pending',reason:null,attempts:0,nextAttemptAt:1,taskId:null,groupRevision:3,monitorAction:'prompt',createdAt:1,updatedAt:1};throw Error(path);},false,[{twinId:id,tab:'telemetry'}]);
 await h.page.refresh();expect(h.page.node.textContent).toContain('transport failed');
 const buttons=h.page.node.querySelectorAll('button');expect(buttons.some((button:{textContent:string|null})=>button.textContent==='重试监测')).toBe(true);
 const retry=buttons.find((button:{textContent:string|null})=>button.textContent==='重试监测')!;retry.click();await flush();
 expect(calls.some(call=>call.path===base+'/'+id+'/monitor-evaluations/'+eid+'/retry'&&call.options?.method==='POST')).toBe(true);
 expect(calls.filter(call=>call.path===base+'/'+id+'/telemetry').length).toBeGreaterThanOrEqual(2);
 expect(calls.some(call=>call.path.includes(otherEid))).toBe(false);h.dispose();
});

test('telemetry tab reads its scoped endpoint and renders totals groups and recent messages',async()=>{
 const status={state:'ready',reason:null,coverage:null,history:[],resourceIssues:[],transportScope:'account'};
 const telemetry={generatedAt:1700000000000,retention:{perGroup:500,recent:50},totals:{messages:1234,senders:12,messages24h:34,triggers:5,pending:1,active:1,lastMessageAt:1700000000000},groups:[{id:other,name:'团队',enabled:true,messages:1000,senders:10,messages24h:20,triggers:4,pending:1,lastMessageAt:1700000000000}],messages:[{id:'m-1',groupId:other,groupName:'团队',senderId:'u1',senderName:'小明',text:'今天进度如何',at:1700000000000,triggered:true}]};
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance();if(path.endsWith('/groups'))return[group()];if(path.endsWith('/status'))return status;if(path===base+'/'+id+'/telemetry')return telemetry;throw Error(path);},false,[{twinId:id,tab:'telemetry'}]);
 await h.page.refresh();expect(h.calls.some(c=>c.path===base+'/'+id+'/telemetry')).toBe(true);const text=h.page.node.textContent??"";
 expect(text).toContain('每群最多 500 条');expect(text).toContain('1234');expect(text).toContain('小明');expect(text).toContain('今天进度如何');expect(text).toContain('已触发');expect(text).toContain('仅显示最近 50 条');h.dispose();
});
test('instance list cards open telemetry deep links without reading the detail contract',async()=>{
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{if(path===base)return{instances:[instance()],legacyDefaultId:id};if(path==='/api/auth/v1/agents')return[];throw Error(path);});
 await h.page.refresh();h.button('遥测').click();await flush();
 expect(h.navigations).toEqual(['#digital-twins/'+id+'/telemetry']);expect(h.calls.every(c=>!c.path.includes('personal-digital-twin/'))).toBe(true);h.dispose();
});
test('creating with an Agent removed before submit keeps the form and names the replacement',async()=>{
 let agentGone=false;
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{
  if(path===base&&options?.method==='POST'){agentGone=true;throw new ApiError(404,'NOT_FOUND','agent missing');}
  if(path===base)return{instances:[],legacyDefaultId:null};
  if(path==='/api/auth/v1/agents')return agentGone?[]:[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];
  throw Error(path);
 });
 await h.page.refresh();h.button('新建分身').click();h.input('twin-create-name','发布助手');h.input('twin-create-agent','agent-a','change');
 h.button('创建分身').click();await flush();
 expect(h.page.node.textContent).toContain('所选 Agent 已不可用，未保存任何修改。请重新选择后重试；你的草稿已保留。');
 expect(h.byId('twin-create-name').value).toBe('发布助手');h.dispose();
});

test('cancelling creation uses the approved discard copy and keeps the form on stay',async()=>{
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async path=>{if(path===base)return{instances:[],legacyDefaultId:null};if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];throw Error(path);});
 await h.page.refresh();h.button('新建分身').click();h.input('twin-create-name','发布助手');
 h.button('取消创建').click();await flush();
 expect(h.document.body.textContent).toContain('放弃新建分身？名称、Agent 选择、默认触发名和分身追加指令将丢失。');
 h.button('继续填写').click();await flush();
 expect(h.byId('twin-create-name').value).toBe('发布助手');
 h.button('取消创建').click();await flush();h.button('放弃新建').click();await flush();
 expect(h.page.node.querySelector('#twin-create-name')).toBeNull();h.dispose();
});

test('group instructions can be filled from the template and saved with the unified configuration',async()=>{
 const writes:any[]=[];const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{if(options?.method){writes.push({path,...options});return{};}if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];if(path==='/api/auth/v1/plugins'||path.endsWith('/drafts'))return[];if(path.endsWith('/config'))return instance();if(path.endsWith('/groups'))return[group({instructions:'自定义指令'})];if(path.endsWith('/status'))return{state:'ready',reason:null,coverage:'uncertain',history:[],resourceIssues:[],transportScope:'account'};throw Error(path);},false,[{twinId:id}]);
 await h.page.refresh();await flush();
 expect(h.byId('twin-monitor-instructions-'+other).value).toBe('自定义指令');
 h.button('插入提醒模板').click();
 expect(h.byId('twin-monitor-instructions-'+other).value).toContain('[待审批]');
 h.button('保存全部修改').click();await flush();
 expect(writes).toHaveLength(1);
 expect(writes[0].path).toBe(base+'/'+id+'/configuration');
 expect(writes[0].body.groups[0]).toMatchObject({expectedRevision:3});
 expect(writes[0].body.groups[0].instructions).toContain('[待审批]');
 h.dispose();
});

test.each([false,true])('twin Agent setup blocks conflict retry after the catalog arrives (retained=%s)',async retainNew=>{
 const visible=deferred<unknown>(),writes:any[]=[];let catalogReads=0;
 const agent={...emptyAgentDraft(),agentId:'agent-a',revision:3,enabled:true,displayName:'Agent A',instructions:'Use manuals',modelId:'fixture:model',knowloomKbs:[]};
 const h=await featureHarness('./features/personal-account/twin-instances.ts','createDigitalTwinsPage',async(path,options)=>{
  if(options?.method==='PATCH'&&path==='/agents/agent-a'){writes.push({path,...options});throw new h.window.testApiError(409,'revision_conflict','版本冲突');}
  if(path===base)return{instances:[instance()],legacyDefaultId:id};
  if(path==='/api/auth/v1/agents')return[{ownerAccountId:'user_test',kind:'local',agentId:'agent-a',name:'Agent A'}];
  if(path==='/agents'&&!options?.method)return[agent];
  if(path==='/models')return{catalog:{}};
  if(path==='/knowledge/visible'){
   catalogReads++;if(catalogReads>1)return visible.promise;
   return{sources:[{sourceId:'self',kind:'self',label:'本账号',available:true}],kbs:[{ref:'kb_new',source:'self',sourceId:'self',label:'本账号',kbId:'kb_new',name:'New KB',queryable:true,docs:1}]};
  }
  if(path==='/mcp/available'||path==='/mcp/servers'||path==='/skills/available'||path==='/skills/enabled')return[];
  return[];
 });
 await h.page.refresh();h.button('编辑 Agent').click();await flush();
 h.section('capabilities');h.tab('knowledge');
 const added=h.page.node.querySelectorAll('input').find((node:any)=>node.name==='kb-ref'&&node.value==='kb_new');expect(added).not.toBeUndefined();added.checked=true;added.dispatch('change');
 h.button('刷新知识库').click();await flush();h.button('保存配置').click();await flush();
 expect(writes).toHaveLength(1);expect(writes[0].body.expectedRevision).toBe(3);
 visible.resolve({sources:[{sourceId:'self',kind:'self',label:'本账号',available:true}],kbs:retainNew?[{ref:'kb_new',source:'self',sourceId:'self',label:'本账号',kbId:'kb_new',name:'New KB',queryable:true,docs:1}]:[]});await flush();
 expect(h.page.node.textContent).toContain('查看差异');expect(h.page.node.textContent).toContain('载入最新');expect(h.button('保存配置').disabled).toBe(true);
 h.button('保存配置').click();await flush();expect(writes).toHaveLength(1);
 h.dispose();
});

test('instance and two edited groups share one configuration write', async () => {
  const second = 'cccccccc-3333-4333-8333-333333333333';
  let config = instance();
  let groups = [group(), group({ id: second, name: '运营群', revision: 5 })];
  const h = await featureHarness('./features/personal-account/twin-instances.ts', 'createDigitalTwinsPage', async (path, options) => {
    if (path === '/api/auth/v1/agents') return [{ ownerAccountId: 'user_test', kind: 'local', agentId: 'agent-a', name: 'Agent A' }];
    if (path === '/api/auth/v1/plugins' || path.endsWith('/drafts')) return [];
    if (path.endsWith('/config')) return config;
    if (path.endsWith('/groups')) return groups;
    if (path.endsWith('/status')) return { state: 'ready', reason: null, coverage: null, history: [], resourceIssues: [], transportScope: 'account' };
    if (path === base + '/' + id + '/configuration' && options?.method === 'PUT') {
      config = instance({ name: options.body.name, revision: 8 });
      groups = [group({ revision: 4, replyMode: 'automatic' }), group({ id: second, name: '运营群', revision: 6, replyMode: 'automatic' })];
      return { instance: config, groups };
    }
    throw Error(path);
  }, false, [{ twinId: id }]);
  try {
    await h.page.refresh();
    h.input('twin-instance-name', '研发分身');
    h.input('twin-mode-' + other, 'automatic', 'change');
    h.byId('twin-select-' + second).click();
    h.input('twin-mode-' + second, 'automatic', 'change');
    expect(h.page.isDirty()).toBe(true);
    h.button('保存全部修改').click();
    await flush();

    const writes = h.calls.filter(call => call.options?.method);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      path: base + '/' + id + '/configuration',
      options: {
        method: 'PUT',
        body: {
          name: '研发分身',
          expectedRevision: 7,
          groups: [
            { id: other, expectedRevision: 3, replyMode: 'automatic' },
            { id: second, expectedRevision: 5, replyMode: 'automatic' },
          ],
        },
      },
    });
    expect(h.page.isDirty()).toBe(false);
    expect(h.page.node.textContent).toContain('已保存全部修改（共 3 项）。');
  } finally {
    h.dispose();
  }
});
