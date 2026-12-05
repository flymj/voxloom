import { fail } from "../control-validation.ts";
import type { DwsSearchFailure } from "./group-search-failure.ts";

// Only the host's bound, read-only search claim can construct and launch these arguments.
export function validGroupSearchCursor(cursor: string): boolean {
  return typeof cursor==="string" && cursor.length>0 && cursor.length<=512 && !cursor.startsWith("-") && !/[\p{Cc}]/u.test(cursor);
}
export function groupSearchArgv(query: string, cursor?: string): string[] {
  if(cursor===undefined) return ["chat","+chat-search","--query",query,"--page-all","--page-limit","10","-f","json"];
  if(!validGroupSearchCursor(cursor)) throw Error("dws_search_unsupported");
  return ["chat","search","--query",query,"--limit","20","--cursor",cursor,"-f","json"];
}

type Candidate = {conversationId:string;name:string};
const object=(value:unknown):value is Record<string,unknown>=>value!==null && typeof value==="object" && !Array.isArray(value);
const unsupported=():never=>{throw Error("dws_search_unsupported");};
const boundedText=(value:unknown):value is string=>typeof value==="string" && value.trim().length>0 && value.length<=512 && !/[\p{Cc}]/u.test(value);

/** The atomic im/search_groups projection used by DWS. An unrecognized body is never an empty result. */
export function parseGroupSearchPage(stdout:string) {
  if(typeof stdout!=="string" || Buffer.byteLength(stdout)>1_048_576) unsupported();
  let raw:unknown;
  try{raw=JSON.parse(stdout);}catch{unsupported();}
  if(!object(raw) || raw.error!=null || raw.success===false || raw._mock===true) return unsupported();
  const scopes=[raw,raw.result,raw.data].filter(object);
  const lists=scopes.flatMap(scope=>["groups","chats","items","list","result"].map(key=>scope[key]).filter(Array.isArray));
  if(lists.length!==1 || scopes.some(s=>s.error!=null || s.success===false)) return unsupported();
  const rows=lists[0]!;
  if(rows.length>100) return unsupported();
  const candidates=rows.map((row:unknown)=>{
    if(!object(row)) return unsupported();
    const id=row.openConversationId??row.conversationId??row.chatId??row.id,name=row.name??row.title??row.conversationName;
    if(!boundedText(id)||!boundedText(name)) return unsupported();
    return {conversationId:id,name};
  });
  const pagination=[...scopes,...scopes.map(s=>s.pagination).filter(object)];
  const more=pagination.map(s=>s.hasMore).filter(v=>v!==undefined);
  if(more.some(v=>typeof v!=="boolean" || v!==more[0])) return unsupported();
  const cursors=pagination.map(s=>s.nextCursor).filter(v=>v!==undefined && v!==null).map(v=>{
    if(typeof v!=="string" && !(typeof v==="number" && Number.isSafeInteger(v) && v>=0)) return unsupported();
    const c=String(v);
    if(c==="" || c==="0")return null;
    if(!validGroupSearchCursor(c))return unsupported();
    return c;
  });
  if(cursors.some(v=>v!==cursors[0]))return unsupported();
  return {candidates,hasMore:more[0] as boolean|undefined,nextCursor:cursors[0]??null};
}

export async function readGroupSearchPages(read:(cursor:string)=>Promise<{stdout:string;returncode:number;failure?:DwsSearchFailure|null}>, signal:AbortSignal) {
  const seenCursors=new Set<string>(), found=new Map<string,Candidate>();
  let cursor="0";
  const result=(complete:boolean)=>({candidates:[...found.values()],complete});
  for(let page=0;page<10;page++) {
    if(signal.aborted) throw Error("twin_search_cancelled");
    seenCursors.add(cursor);
    const output=await read(cursor);
    if(signal.aborted) throw Error("twin_search_cancelled");
    if(output.returncode!==0 || output.failure) {
      if(page>0 && found.size) return result(false);
      if(output.failure) fail(output.failure);
      throw Error("twin_search_unavailable");
    }
    const {candidates,hasMore,nextCursor}=parseGroupSearchPage(output.stdout);
    for(const item of candidates) {
      if(!found.has(item.conversationId))found.set(item.conversationId,item);
      if(found.size>500)return unsupported();
    }
    // Some legacy first pages advertise hasMore=false at a full window despite more matches.
    if(!nextCursor) return result(hasMore!==true && (candidates.length<20 || (page>0 && hasMore===false)));
    if(hasMore===false || seenCursors.has(nextCursor))return result(false);
    cursor=nextCursor;
  }
  return result(false);
}
