import type {FeatureContext,FeaturePage} from '../types.ts';
import type {ContextualEditorActions} from '../../ui/contextual-editor.ts';
import {button,el,note,status} from '../../ui/dom.ts';
import {createEditor} from '../../core/editor.ts';
import {createAgentEditor} from '../agents/view.ts';
import {agentDraft,emptyAgentDraft,loadAgents,loadModels,saveAgent,toggleAgent,validateAgentDraft,validateAgentSelection,type AgentDraft,type AgentRecord,type ModelChoices} from '../agents/model.ts';
import {createPluginAuthPanel,type PluginAuthPanel} from './plugin-auth-panel.ts';
import {parsePluginCatalog} from './plugin-contract.ts';
import {newCommandId} from '../../core/command-id.ts';
import {scrub} from './metadata.ts';

/** Reuse the full owner Agent editor and its revisioned save/permission confirmations. */
export function createTwinAgentSetup(ctx:FeatureContext,id:string|null,actions:ContextualEditorActions):FeaturePage {
 const node=el('section','twin-agent-setup'),content=el('div'),message=status(),done=button('完成配置',()=>{if(current()&&!loading&&editor.view().status!=='saving'&&!editor.view().dirty&&original)actions.complete({resourceId:original.agentId,revision:original.revision});else message.textContent='请先保存当前修改。';});node.append(note('编辑此 Agent 会影响所有引用它的分身；配置和工作目录沿用 Agent 规则。'),message,content,done);
 let disposed=false,loading=false,loaded=false,loadEpoch=0,original:AgentRecord|null=null,view:ReturnType<typeof createAgentEditor>|null=null,models:ModelChoices={options:[],efforts:{},qca:null};
 const current=()=>!disposed&&ctx.isCurrent();
 const guard=()=>{ctx.guard();if(!current())throw Error('stale editor');};
 const request:FeatureContext['request']=(path,options)=>{guard();return ctx.request(path,options);};
 const confirm=async(title:string,description:string)=>{guard();const answer=await ctx.dialogs.ask(title,description,[['cancel','取消'],['confirm','确认']] as const,'cancel');guard();return answer==='confirm';};
 const editor=createEditor<AgentDraft>({validate:draft=>validateAgentDraft(draft,original===null)||validateAgentSelection(draft,models,original?agentDraft(original):null),save:async input=>{
  guard();const saved=await saveAgent(request,original,input.value,{guard,confirmReplacement:names=>confirm('替换已安装技能？',names.join('、')),confirmMcp:names=>confirm('添加MCP服务？',names.join('、'))});guard();original=saved;message.textContent='已保存 Agent 配置。';return{objectId:saved.agentId,revision:saved.revision,value:agentDraft(saved)};
 }});
 const off=editor.subscribe(state=>{view?.update(state,loading);done.disabled=loading||state.status==='saving';});
 function mount(){view?.dispose();view=createAgentEditor(editor.view(),models,models.modelMessage??'',{
  operator:false,workspaceStatus:()=>original?.workspaceStatus,skills:{request,isCurrent:current,guard},mcp:{request,isCurrent:current,guard},kbs:{request,isCurrent:current,guard},
  change:(draft,options)=>{if(current()&&!loading)editor.change(draft,options?.preserveFeedback===true);},save:()=>{if(current()&&!loading)void editor.save();},back:()=>{void actions.cancel();},reload:()=>{void reload();},reloadModels:()=>{void reload();},
  enabled:()=>original?.enabled??null,toggle:()=>{void (async()=>{if(!current()||loading||!original)return;if(editor.view().dirty){message.textContent='请先保存当前修改，再更改启用状态。';return;}if(!await confirm(original.enabled?'停用Agent？':'启用Agent？','这会更改此 Agent 的启用状态。'))return;loading=true;view?.update(editor.view(),true);try{const saved=await toggleAgent(request,original,!original.enabled);guard();original=saved;editor.open({objectId:saved.agentId,revision:saved.revision,value:agentDraft(saved)},true);}catch{if(current())message.textContent='更改未确认，请重新读取。';}finally{loading=false;if(current()){view?.update(editor.view());done.disabled=editor.view().status==='saving';}}})();},
  confirmInstructionReset:()=>confirm('恢复内置指令？','替换当前指令草稿，不会自动保存或运行。'),
 });content.replaceChildren(view.node);view.update(editor.view(),loading);void view.load();}
 async function reload(){if(!current()||loading)return;if(editor.view().dirty&&!await confirm('重新读取配置？','这会放弃当前未保存的 Agent 修改。'))return;await refresh(true);}
 async function refresh(force=false){if(!current()||loading||(loaded&&!force))return;loading=true;done.disabled=true;view?.update(editor.view(),true);const epoch=++loadEpoch;try{const [agents,catalog,owned]=await Promise.all([loadAgents(request),loadModels(request),ctx.request('/api/auth/v1/agents')]);if(!current()||epoch!==loadEpoch)return;const target=original?.agentId??id;const nextOriginal=target?agents.find(a=>a.agentId===target&&a.kind==='local')??null:null;if(target&&(!nextOriginal||!Array.isArray(owned)||!owned.some(a=>a&&a.agentId===target&&a.ownerAccountId===ctx.session.user?.userId&&a.kind==='local')))throw Error('missing owner agent');models=catalog;original=nextOriginal;editor.open({objectId:original?.agentId??null,revision:original?.revision??null,value:original?agentDraft(original):emptyAgentDraft()},true);loaded=true;mount();}catch{if(current())message.textContent='无法读取此 Agent，请关闭后重试。';}finally{loading=false;if(current()){view?.update(editor.view());done.disabled=editor.view().status==='saving';}}}
 return{node,refresh:()=>refresh(),isDirty:()=>editor.view().dirty,isBusy:()=>loading||editor.view().status==='saving',beforeLeave:async()=>!current()||!loading&&editor.leave(async()=>await confirm('放弃Agent修改？','尚未保存的修改将丢失。')?'discard':'stay'),dispose(){disposed=true;loadEpoch++;off();view?.dispose();editor.reset();scrub(node);}};
}

/** Keeps the existing authorization panel alive throughout callback input and polling. */
export function createTwinDwsSetup(ctx:FeatureContext,actions:ContextualEditorActions):FeaturePage {
 const node=el('section','twin-dws-setup'),body=el('div'),message=status();node.append(message,body);let disposed=false,busy=false,child:PluginAuthPanel|null=null;
 const current=()=>!disposed&&ctx.isCurrent();
 async function refresh(){if(!current()||busy||child)return;busy=true;try{const catalog=parsePluginCatalog(await ctx.request('/api/auth/v1/plugins'));if(!current())return;const item=catalog.find(x=>x.id==='dws');if(!item)throw Error('dws unavailable');if(!item.installation.installed){body.replaceChildren(note('先为当前账号安装钉钉 DWS，再完成授权。'),button('安装钉钉 DWS',()=>{void install(item.installation.revision);}));return;}child=createPluginAuthPanel({...ctx,isCurrent:current},item);body.replaceChildren(child.node);await child.refresh();}catch{if(current())message.textContent='无法读取钉钉 DWS，请重试。';}finally{busy=false;}}
 async function install(revision:number){if(!current()||busy)return;busy=true;try{await ctx.request('/api/auth/v1/plugins/dws/installation',{method:'PUT',body:{installed:true,expectedRevision:revision,idempotencyKey:newCommandId()}});}catch{if(current())message.textContent='安装结果未确认，请重新读取。';}finally{busy=false;if(current())await refresh();}}
 const reload=button('重新读取连接',()=>{if(child){if((node.querySelector("#plugin-auth-input") as HTMLInputElement|null)?.value){message.textContent="请先提交或清空授权内容，再重新读取连接。";return;}if(!child.isBusy()&&!child.isDirty())void child.refresh();}else void refresh();});node.append(reload,button('完成',()=>{void actions.cancel();}));
 return{node,refresh,isBusy:()=>busy||!!child?.isBusy(),isDirty:()=>!!child?.isDirty()||!!(node.querySelector('#plugin-auth-input') as HTMLInputElement|null)?.value,beforeLeave:async()=>{if(!current())return true;if(busy||child?.isBusy())return false;if(child&&!await child.beforeLeave())return false;if((node.querySelector('#plugin-auth-input') as HTMLInputElement|null)?.value){const a=await ctx.dialogs.ask('关闭连接设置？','尚未提交的授权内容将清除。',[['stay','继续填写'],['leave','关闭']] as const,'stay');return a==='leave';}return true;},dispose(){disposed=true;child?.dispose();child=null;scrub(node);}};
}
