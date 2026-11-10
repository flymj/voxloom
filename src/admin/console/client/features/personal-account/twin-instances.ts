import type {FeatureContext,FeaturePage} from '../types.ts';
import {button,el,field,input,note,select,status} from '../../ui/dom.ts';
import {record,scrub,text} from './metadata.ts';
import {ApiError} from '../../core/errors.ts';
import {createContextualEditorHost} from '../../ui/contextual-editor.ts';
import {createTwinAgentSetup,createTwinDwsSetup} from './twin-setup.ts';
import {createDigitalTwin} from './digital-twin.ts';
import {twinCopy} from './twin-copy.ts';
import {instanceAliases,instanceList,instanceView,twinInstancesBase as base,twinStateLabels,type TwinInstanceView} from './twin-instance-contract.ts';
export function createDigitalTwinsPage(ctx:FeatureContext,options:{twinId?:string;tab?:"runtime"|"telemetry"|"sharing"|"history";legacy?:true}={}):FeaturePage{
 if(options.twinId)return createDigitalTwin(ctx,options.twinId,options.tab);
 const node=el('section','page twin-instance-page'),message=status(),body=el('div');node.append(message,body);
 let disposed=false,busy=false,rows:TwinInstanceView[]=[],agents:Array<{id:string;name:string}>=[],draft:{name:string;agentId:string;aliases:string;additionalInstructions:string}|null=null;
 const current=()=>!disposed&&ctx.isCurrent();const setupNode=el('div');node.append(setupNode);const setup=createContextualEditorHost({...ctx,isCurrent:current},setupNode);const dirty=()=>!!draft&&(!!draft.name||!!draft.agentId||!!draft.aliases||!!draft.additionalInstructions)||setup.isDirty();
 async function openDws(){if(!current()||busy||setup.isOpen())return;await setup.open({purpose:'twin-list-dws',title:'钉钉连接',create:(context,actions)=>createTwinDwsSetup(context,actions)});if(!current())return;await refresh();}
 async function openAgent(agentId:string){if(!current()||busy||setup.isOpen())return;await setup.open({purpose:'twin-list-agent',title:'配置 Agent',create:(context,actions)=>createTwinAgentSetup(context,agentId,actions)});if(!current())return;await refresh();}
 function failure(error:unknown){return error instanceof ApiError?error.message:'操作未确认，请重新读取后检查结果。';}
 function createFailure(error:unknown){const code=typeof (error as {code?:unknown}).code==='string'?String((error as {code?:unknown}).code).toLowerCase():'',rawStatus=(error as {status?:unknown}).status,status=typeof rawStatus==='number'?rawStatus:null;if(status===0)return twinCopy.saveUnknown;if(status===null)return twinCopy.genericFailure;if(status===401)return twinCopy.identityChanged;if(code==='not_found')return twinCopy.agentUnavailable;if(code==='conflict')return twinCopy.createValidation;return error instanceof ApiError?error.message:twinCopy.genericFailure;}
 async function refresh(){if(!current()||busy||setup.isOpen())return;let nextRoute:string|null=null;busy=true;render();try{const [raw,rawAgents]=await Promise.all([ctx.request(base),ctx.request('/api/auth/v1/agents')]);if(!current())return;const result=instanceList(raw);if(!Array.isArray(rawAgents)||rawAgents.length>200)throw Error('invalid agents');const next=rawAgents.flatMap(value=>{const r=record(value);return r.ownerAccountId===ctx.session.user?.userId&&r.kind==='local'?[{id:text(r.agentId,128),name:text(r.name,120)}]:[];});rows=result.instances;agents=next;if(options.legacy){if(result.legacyDefaultId){nextRoute='#digital-twins/'+result.legacyDefaultId;return;}message.textContent='尚无默认分身，请创建数字分身。';}else message.textContent='';}catch(error){if(current())message.textContent=failure(error);}finally{busy=false;if(current()){render();if(nextRoute)ctx.navigate(nextRoute);}}}
 async function create(){if(!current()||busy||setup.isOpen()||!draft)return;let aliases:string[],name:string;try{name=text(draft.name.trim(),120);aliases=instanceAliases(draft.aliases.split(/[,\s]+/u).filter(Boolean));if(!name||!agents.some(a=>a.id===draft!.agentId))throw Error('invalid');if(draft.additionalInstructions.length>4000)throw Error('invalid');}catch{message.textContent=twinCopy.createValidation;return;}const body={name,agentId:draft.agentId,defaultAliases:aliases,...(draft.additionalInstructions===''?{}:{additionalInstructions:draft.additionalInstructions})};let nextRoute:string|null=null;busy=true;render();try{const saved=instanceView(await ctx.request(base,{method:'POST',body}));if(!current())return;draft=null;nextRoute='#digital-twins/'+saved.id;}catch(error){if(current())message.textContent=createFailure(error);}finally{busy=false;if(current()){render();if(nextRoute)ctx.navigate(nextRoute);}}}
 async function archive(item:TwinInstanceView){if(!current()||busy||setup.isOpen()||draft)return;const answer=await ctx.dialogs.ask('归档“'+item.name+'”？','停止接收新任务并保留任务、回复和授权记录；不会删除已发送消息。',[['stay','取消'],['archive','确认归档']] as const,'stay');if(!current()||busy||answer!=='archive')return;busy=true;render();try{const saved=instanceView(await ctx.request(base+'/'+item.id+'/archive',{method:'POST',body:{expectedRevision:item.revision}}),item.id);if(!current())return;rows=rows.map(row=>row.id===saved.id?saved:row);message.textContent='已归档分身。';}catch(error){if(current())message.textContent=failure(error);}finally{busy=false;if(current())render();}}
 async function remove(item:TwinInstanceView){if(!current()||busy||setup.isOpen()||draft)return;const answer=await ctx.dialogs.ask('删除“'+item.name+'”？','删除分身配置、绑定群和未发送的回复；已发送消息与任务记录保留。此操作不可撤销。',[['stay','取消'],['remove','确认删除']] as const,'stay');if(!current()||busy||answer!=='remove')return;busy=true;render();try{await ctx.request(base+'/'+item.id+'/delete',{method:'POST',body:{expectedRevision:item.revision}});if(!current())return;rows=rows.filter(row=>row.id!==item.id);message.textContent='已提交删除，请刷新确认。';}catch(error){if(current())message.textContent=failure(error);}finally{busy=false;if(current())render();}}
 async function discard(){if(!current()||busy)return;if(dirty()&&await ctx.dialogs.ask(twinCopy.discardCreateTitle,twinCopy.discardCreateMessage,[['stay',twinCopy.discardCreateStay],['discard',twinCopy.discardCreateConfirm]] as const,'stay')!=='discard')return;if(current()){draft=null;render();}}
 function render(){
  body.replaceChildren();
  const header=el('header','twin-list-header'),heading=el('div','twin-list-heading'),actions=el('div','twin-list-actions');
  heading.append(el('h1','','数字分身'),note('每个分身绑定一个 Agent 和若干会话群：观察者只收不回，仅 @ 只响应真实提及，关键词或 @ 兼顾两者。每个分身可跟随 Agent 或独立自定义知识库；同一 Agent 的配置与工作目录仍由所有引用者共享，编辑 Agent 会影响所有引用它的分身。','twin-list-subtitle'));
  const createButton=button('新建分身',()=>{if(current()&&!busy&&!draft){draft={name:'',agentId:'',aliases:'',additionalInstructions:''};render();}},'button primary');
  actions.append(createButton,button('刷新',()=>void refresh()),button('创建 Agent',()=>{if(current()&&!busy)ctx.navigate('#agents/new');}),button('钉钉连接',()=>void openDws()));
  header.append(heading,actions);body.append(header);
  if(rows.length){const live=rows.filter(row=>row.archivedAt===null),enabled=live.filter(row=>row.enabled).length,bindings=live.reduce((sum,row)=>sum+(row.bindingCount??0),0);const summary=el('div','twin-list-summary');summary.append(el('span','twin-chip','共 '+rows.length+' 个分身'),el('span','twin-chip is-on',enabled+' 个已启用'),el('span','twin-chip',bindings+' 个群绑定'));body.append(summary);}
  if(draft){const form=el('section','twin-create-form');const name=input('twin-create-name',draft.name),agent=select('twin-create-agent',[['',twinCopy.agentRequired],...agents.map(a=>[a.id,a.name] as const)],draft.agentId),aliases=input('twin-create-aliases',draft.aliases),additional=el('textarea') as HTMLTextAreaElement;additional.id='twin-create-additional-instructions';additional.maxLength=4000;additional.value=draft.additionalInstructions;additional.placeholder=twinCopy.additionalPlaceholder;name.addEventListener('input',()=>{if(draft&&!busy)draft.name=name.value;});agent.addEventListener('change',()=>{if(draft&&!busy)draft.agentId=agent.value;});aliases.addEventListener('input',()=>{if(draft&&!busy)draft.aliases=aliases.value;});additional.addEventListener('input',()=>{if(draft&&!busy)draft.additionalInstructions=additional.value;});const formActions=el('div','twin-form-actions');formActions.append(button(twinCopy.createTwin,()=>void create(),'button primary'),button('取消创建',()=>void discard()));form.append(el('h2','','新建分身'),field(twinCopy.twinName,name),field(twinCopy.agent,agent),field(twinCopy.aliases,aliases),field(twinCopy.additionalInstructions,additional),note(twinCopy.additionalHelp),note(twinCopy.createNote),formActions);body.append(form);}
  if(!rows.length){const empty=el('section','twin-empty');empty.append(el('h2','','还没有数字分身'),note('创建分身并完成钉钉连接后，即可选择会话群、设置群角色并查看遥测。'),button('创建第一个分身',()=>{if(current()&&!busy&&!draft){draft={name:'',agentId:'',aliases:'',additionalInstructions:''};render();}},'button primary'));body.append(empty);}
  else {const grid=el('div','twin-card-grid');for(const item of rows){
    const card=el('article','twin-card'+(item.archivedAt!==null?' is-archived':'')),head=el('header','twin-card-head'),title=el('div','twin-card-title'),badges=el('div','twin-card-badges');
    title.append(el('h2','',item.name),note('Agent · '+(agents.find(a=>a.id===item.agentId)?.name??item.agentId)));
    badges.append(el('span','twin-chip '+(item.archivedAt!==null?'is-muted':item.enabled?'is-on':'is-off'),item.archivedAt!==null?'已归档':item.enabled?'已启用':'未启用'));
    badges.append(el('span','twin-chip '+(item.state==='ready'?'is-on':item.state===null?'is-muted':item.state==='degraded'||item.state==='held'?'is-warn':''),'共享监听 · '+(item.state===null?'未读取':twinStateLabels[item.state])));
    head.append(title,badges);card.append(head);
    const facts=el('dl','twin-card-facts'),fact=(label:string,value:string)=>{const row=el('div','twin-card-fact');row.append(el('dt','',label),el('dd','',value));facts.append(row);};
    fact('观察身份',item.observer.organizationId+' / '+item.observer.subjectId);
    fact('绑定会话',item.bindingCount===null?'未读取':String(item.bindingCount));
    fact('分身版本','v'+item.revision);
    card.append(facts);
    const footer=el('footer','twin-card-actions'),open=button('打开配置',()=>{if(current()&&!busy)ctx.navigate('#digital-twins/'+item.id);},'button primary');
    open.id='twin-open-'+item.id;
    const telemetry=button('遥测',()=>{if(current()&&!busy)ctx.navigate('#digital-twins/'+item.id+'/telemetry');},'button');
    const edit=button('编辑 Agent',()=>{if(current()&&!busy)void openAgent(item.agentId);},'button');
    footer.append(open,telemetry,edit);
    if(item.archivedAt===null){const control=button('归档',()=>void archive(item),'button');control.disabled=!!draft;footer.append(control);}
    const removeControl=button('删除',()=>void remove(item),'button danger');removeControl.disabled=!!draft;footer.append(removeControl);
    card.append(footer);grid.append(card);
  }body.append(grid);}
  if(busy)for(const control of body.querySelectorAll('button,input,select'))(control as HTMLInputElement).disabled=true;
 }
 render();return{node,refresh,isBusy:()=>busy||setup.isBusy(),isDirty:dirty,beforeLeave:async()=>{if(!current())return true;if(busy||!await setup.beforeLeave())return false;if(!dirty())return true;return await ctx.dialogs.ask('离开数字分身列表？','尚未创建的分身内容将丢失。',[['stay','继续填写'],['leave','放弃修改']] as const,'stay')==='leave';},dispose(){disposed=true;setup.dispose();scrub(node);}};
}
