import {expect,test} from 'bun:test';
import fixture from './fixtures/twin-history-replies.json';
import {acceptsHistorySchema,historyArgv,parseTwinHistory} from '../src/accounts/personal-tools/digital-twin/history-parser.ts';
const window={conversationId:'room',from:Date.parse('2026-10-31T04:44:00Z'),to:Date.parse('2026-10-31T04:48:00Z')};
const sample=()=>structuredClone(fixture) as any;
const parse=(value:unknown,code=0)=>parseTwinHistory(JSON.stringify(value),code,window,'self');
test('history preserves original human ID and excludes real DWS reply shapes, including missing quote',()=>{
 const value=sample();delete value.messages[2].quotedMessage;
 expect(parse(value)).toEqual({records:[{type:'message',conversationId:'room',messageId:'human',senderId:'self',text:'@kafe test'}],messageIds:['human','reply','second-reply']});
});
test('all members top-level plain text are eligible; valid manual quote survives',()=>{
 const value=sample(),base=value.messages[0];value.messages=[{...base,messageId:'other',senderId:'other',sender:'self'}, {...base,messageId:'forward',forwarded:[{text:'@kafe nested'}]}, {...base,messageId:'resource',resourceRefs:[{}]}, {...base,messageId:'card',messageType:'card'}, {...base,messageId:'manual',quotedMessage:{conversationId:'room',messageId:'original',text:'ignored @kafe'}}];value.count=value.messages.length;
 expect(parse(value).records).toEqual([{type:'message',conversationId:'room',messageId:'other',senderId:'other',text:'@kafe test'},{type:'message',conversationId:'room',messageId:'manual',senderId:'self',text:'@kafe test',replyToMessageId:'original'}]);
 expect(parse(value).messageIds).toEqual(['other','forward','resource','card','manual']);
});
test('unverifiable reply references and unsupported structured content never become commands',()=>{
 for(const extra of [{quotedMessage:{}},{quotedMessage:{messageId:'x',conversationId:'elsewhere'}},{quotedMessage:'x'},{messageType:2},{text:null},{forwarded:{}},{card:{}},{resources:[{}]}]){const value=sample();value.messages=[{...value.messages[0],...extra}];value.count=1;expect(parse(value).records).toEqual([]);}
});
test('incomplete pagination, wrong ranges and oversized pages reject the whole window',()=>{
 for(const patch of [{paginationKnown:false},{failedCount:1,failures:[{}]},{pagesFetched:4},{count:4},{contractVersion:'other'},{queryRange:{...fixture.queryRange,order:'desc'}},{queryRange:{...fixture.queryRange,startTime:'2026-10-31T04:44:00.001Z'}}])expect(()=>parse({...sample(),...patch})).toThrow('dws_history_unsupported');
 expect(()=>parse(sample(),1)).toThrow();expect(()=>parseTwinHistory(' '.repeat(1048577),0,window,'self')).toThrow();
 const value=sample();value.messages=Array.from({length:301},(_,i)=>({...value.messages[0],messageId:String(i)}));value.count=301;expect(()=>parse(value)).toThrow();
});
test('bad identity or duplicate IDs cannot be silently skipped while advancing',()=>{
 for(const patch of [{conversationId:'other'},{senderId:''},{messageId:''}]){const value=sample();Object.assign(value.messages[0],patch);expect(()=>parse(value)).toThrow();}
 const value=sample();value.messages[1].messageId='human';expect(()=>parse(value)).toThrow();
});
test('range metadata determines intake, never timezone-less display times',()=>{
 const value=sample();value.messages[0].createTime='invalid';value.queryRange.startTime='2026-10-31T04:44:00.000Z';value.queryRange.endTime='2026-10-31T04:48:00.000Z';expect(parse(value).records).toHaveLength(1);
});
test('history argv freezes one exact bounded read without sender search or downloads',()=>{
 expect(historyArgv(window)).toEqual(['chat','+chat-messages','--group','room','--start','2026-10-31T04:44:00.000Z','--end','2026-10-31T04:48:00.000Z','--order','asc','--page-all','--page-limit','3','--max-items','300','--format','json']);
 for(const patch of [{conversationId:''},{from:NaN},{to:window.from},{to:window.from+300001}])expect(()=>historyArgv({...window,...patch})).toThrow();
});
test('complete empty pages advance safely while missing integrity metadata cannot',()=>{
 const value=sample();value.messages=[];value.count=0;expect(parse(value)).toEqual({records:[],messageIds:[]});
 for(const field of ['complete','paginationKnown','truncatedByResultLimit','pagesFetched','queryRange']){const bad=sample();delete bad[field];expect(()=>parse(bad)).toThrow();}
 expect(()=>parseTwinHistory('{',0,window,'self')).toThrow();expect(()=>parseTwinHistory('null',0,window,'self')).toThrow();
});
test('same-second messages keep independent IDs and query bounds retain milliseconds',()=>{
 const value=sample();value.messages=[value.messages[0],{...value.messages[0],messageId:'human-two'}];value.count=2;
 expect(parse(value).records.map(m=>m.messageId)).toEqual(['human','human-two']);
 const narrow={...window,from:window.from+123,to:window.from+789};
 expect(historyArgv(narrow).slice(4,8)).toEqual(['--start','2026-10-31T04:44:00.123Z','--end','2026-10-31T04:44:00.789Z']);
});

test('only typed valid partial ledgers classify as shrinkable; they never return records',()=>{
 for(const patch of [{complete:false},{hasMore:true},{partial:true},{truncated:true},{truncatedByPageLimit:true},{truncatedByResultLimit:true}]){
  const value={...sample(),...patch};expect(()=>parse(value)).toThrow('dws_history_incomplete');
  value.queryRange.order='desc';expect(()=>parse(value)).toThrow('dws_history_unsupported');
 }
 for(const patch of [{complete:'false'},{hasMore:1},{partial:null},{truncated:undefined}])expect(()=>parse({...sample(),...patch})).toThrow('dws_history_unsupported');
 const bad=sample();bad.complete=false;bad.messages[0].senderId='';expect(()=>parse(bad)).toThrow('dws_history_unsupported');
});
const historySchema={cli_path:'chat +chat-messages',availability:'available',effect:'read',parameters:{group:{type:'string'},start:{type:'string'},end:{type:'string'},order:{type:'string',enum:['asc','desc']},'page-all':{type:'boolean'},'page-limit':{type:'integer'},'max-items':{type:'integer'}}};
test('schema probe accepts only the exact available read command and all used parameter types',()=>{
 expect(acceptsHistorySchema(JSON.stringify(historySchema))).toBe(true);
 for(const patch of [{cli_path:'chat +search-msg'},{availability:'unavailable'},{effect:'write'}])expect(acceptsHistorySchema(JSON.stringify({...historySchema,...patch}))).toBe(false);
 for(const field of Object.keys(historySchema.parameters)){const value:any=structuredClone(historySchema);value.parameters[field].type='wrong';expect(acceptsHistorySchema(JSON.stringify(value))).toBe(false);delete value.parameters[field];expect(acceptsHistorySchema(JSON.stringify(value))).toBe(false);}
 expect(acceptsHistorySchema(JSON.stringify({...historySchema,parameters:{...historySchema.parameters,order:{type:'string',enum:['desc']}}}))).toBe(false);
 expect(acceptsHistorySchema('{')).toBe(false);expect(acceptsHistorySchema(' '.repeat(1048577))).toBe(false);
});
