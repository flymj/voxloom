import type {TwinTransportRecord} from './dws-port.ts';
export interface TwinHistoryRange {conversationId:string;from:number;to:number;}
type Message=Extract<TwinTransportRecord,{type:'message'|'mention'}>;
function unsupported():never {throw Error('dws_history_unsupported');}
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const id=(v:unknown):v is string=>typeof v==='string'&&v.trim().length>0&&v.length<=4096&&!/[\u0000-\u001f]/.test(v);
function validateRange(w:TwinHistoryRange):void {
 if(!w||!id(w.conversationId)||!Number.isSafeInteger(w.from)||!Number.isSafeInteger(w.to)||w.from<0||w.to<=w.from||w.to-w.from>300000||w.to>8.64e15)unsupported();
}
/** Host-frozen, exact group and time range. No sender resolver, downloads or thread expansion. */
export function historyArgv(w:TwinHistoryRange):string[]{
 validateRange(w);
 return ['chat','+chat-messages','--group',w.conversationId,'--start',new Date(w.from).toISOString(),'--end',new Date(w.to).toISOString(),'--order','asc','--page-all','--page-limit','3','--max-items','300','--format','json'];
}
function timeMatches(value:unknown,expected:number):boolean {
 return typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)&&Date.parse(value)===expected;
}
function nonempty(value:unknown):boolean {return value!==undefined&&value!==null&&(!Array.isArray(value)||value.length!==0);}
/** Accept only a complete fixed-CLI ledger. Display createTime has second precision and is never a cursor. */
export function parseTwinHistory(stdout:string,returncode:number,w:TwinHistoryRange,self:string):{records:Message[];selfMessageIds:string[]}{
 validateRange(w);
 if(!id(self)||typeof stdout!=='string'||Buffer.byteLength(stdout)>1048576||returncode!==0)unsupported();
 let result:unknown;try{result=JSON.parse(stdout);}catch{unsupported();}
 if(!object(result))unsupported();
 const r=result;
 if(r.contractVersion!=='im.message-list.v1'||['complete','hasMore','partial','truncated','truncatedByPageLimit','truncatedByResultLimit'].some(k=>typeof r[k]!=='boolean')||r.paginationKnown!==true||r.failedCount!==0||!Array.isArray(r.failures)||r.failures.length!==0||!Array.isArray(r.messages)||r.messages.length>300||r.count!==r.messages.length||!Number.isSafeInteger(r.pagesFetched)||(r.pagesFetched as number)<1||(r.pagesFetched as number)>3)unsupported();
 if(!object(r.queryRange)||r.queryRange.order!=='asc'||r.queryRange.semantics!=='[start,end)'||!timeMatches(r.queryRange.startTime,w.from)||!timeMatches(r.queryRange.endTime,w.to))unsupported();
 const seen=new Set<string>(),records:Message[]=[],selfMessageIds:string[]=[];
 for(const m of r.messages){
  if(!object(m)||m.conversationId!==w.conversationId||!id(m.messageId)||!id(m.senderId)||seen.has(m.messageId))unsupported();
  seen.add(m.messageId);
  if(m.senderId!==self)continue;
  selfMessageIds.push(m.messageId);
  // Keep all self IDs for activation baselines, but never turn rich projections or AI echoes into commands.
  if(m.messageAiSendFlag==='DWS'||typeof m.text!=='string'||m.text.length>262144||!m.text.trim()||(m.messageType!==undefined&&m.messageType!=='text')||['forwarded','resourceRefs','resources','card','cards'].some(k=>nonempty(m[k])))continue;
  const message:Message={type:'message',conversationId:w.conversationId,messageId:m.messageId,senderId:self,text:m.text};
  if(m.quotedMessage!==undefined){
   if(!object(m.quotedMessage)||m.quotedMessage.conversationId!==w.conversationId||!id(m.quotedMessage.messageId))continue;
   message.replyToMessageId=m.quotedMessage.messageId;
  }
  records.push(message);
 }
 if(r.complete!==true||r.hasMore||r.partial||r.truncated||r.truncatedByPageLimit||r.truncatedByResultLimit)throw Error('dws_history_incomplete');
 return {records,selfMessageIds};
}
/** Verify only the public surface this bounded read actually uses. */
export function acceptsHistorySchema(stdout:string):boolean {
 try {
  if(typeof stdout!=='string'||Buffer.byteLength(stdout)>1048576)return false;
  const r:unknown=JSON.parse(stdout);
  if(!object(r)||r.cli_path!=='chat +chat-messages'||r.availability!=='available'||r.effect!=='read'||!object(r.parameters))return false;
  const parameters=r.parameters;
  for(const [name,type] of [['group','string'],['start','string'],['end','string'],['order','string'],['page-all','boolean'],['page-limit','integer'],['max-items','integer']]) {
   const p=parameters[name!];if(!object(p)||p.type!==type)return false;
  }
  const order=parameters.order;
  return object(order)&&Array.isArray(order.enum)&&order.enum.includes('asc');
 }catch{return false;}
}
