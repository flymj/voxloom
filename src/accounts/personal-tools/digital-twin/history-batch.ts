import type {TwinCatchupWindow} from './catchup-store.ts';
import type {TwinIdentity} from './model.ts';
export interface TwinHistoryBatch {identity:TwinIdentity;conversationId:string;from:number;to:number;members:TwinCatchupWindow[]}
const MAX_RANGE=300_000;
const natural=(v:number)=>Number.isSafeInteger(v)&&v>=0;
const name=(v:string)=>typeof v==='string'&&v.length>0;
function valid(w:TwinCatchupWindow):boolean{
 return !!w&&!!w.identity&&[w.identity.ownerAccountId,w.identity.organizationId,w.identity.subjectId,w.groupId,w.conversationId,w.epoch].every(name)
  &&[w.identity.generation,w.configRevision,w.groupRevision,w.cursorRevision].every(n=>natural(n)&&n>0)
  &&[w.from,w.to,w.through].every(natural)&&w.to>w.from
  &&(w.kind==='baseline'||w.kind==='messages'&&w.from<=w.through&&w.through<w.to);
}
function range(from:number,to:number):boolean{return natural(from)&&natural(to)&&to>from&&to-from<=MAX_RANGE;}
function sameIdentity(a:TwinIdentity,b:TwinIdentity):boolean{return a.ownerAccountId===b.ownerAccountId&&a.organizationId===b.organizationId&&a.subjectId===b.subjectId&&a.generation===b.generation;}
/** A complete response is still required by the caller. This function does not
 * grant authority, validate page completeness or perform a cursor CAS. */
export function memberCoveredThrough(window:TwinCatchupWindow,batchFrom:number,batchTo:number):number|null{
 if(!valid(window)||window.kind!=='messages'||!range(batchFrom,batchTo))return null;
 const from=Math.max(window.from,batchFrom),to=Math.min(window.to,batchTo);
 return from<=window.through&&to>window.through?to:null;
}
/** Baseline commits must use their own IDs/epoch CAS; a partial query must never
 * mark initialization complete, even if it overlaps the baseline second. */
export function baselineFullyCovered(window:TwinCatchupWindow,batchFrom:number,batchTo:number):boolean{
 return valid(window)&&window.kind==='baseline'&&range(batchFrom,batchTo)&&batchFrom<=window.from&&batchTo>=window.to;
}
/** Pure range planning only. The account runner owns round-robin fairness across
 * physical groups and must recheck each member's authorization/CAS separately.
 * Equal earliest-from priorities preserve caller input order for that scheduler.
 */
export function planHistoryBatch(windows:readonly TwinCatchupWindow[]):TwinHistoryBatch|null{
 if(!windows.length||windows.some(w=>!valid(w)))return null;
 let anchor=windows[0]!;for(const w of windows)if(w.from<anchor.from)anchor=w;
 let from=anchor.from;const initialTo=from+Math.min(MAX_RANGE,anchor.to-from);
 const candidates=windows.filter(w=>sameIdentity(w.identity,anchor.identity)&&w.conversationId===anchor.conversationId&&w.from<initialTo&&w.to>from);
 let to=initialTo;for(const w of candidates)to=Math.min(to,w.to);
 const members=candidates.filter(w=>w.from<to&&(w.kind!=='baseline'||baselineFullyCovered(w,from,to)));
 // A partial baseline may have been the anchor. Its excluded prefix cannot
 // authorize a read: re-anchor at the earliest retained member instead.
 if(!members.length)return null;from=members.reduce((start,w)=>Math.min(start,w.from),members[0]!.from);
 if(!range(from,to)||!members.some(w=>memberCoveredThrough(w,from,to)!==null||baselineFullyCovered(w,from,to)))return null;
 return {identity:anchor.identity,conversationId:anchor.conversationId,from,to,members};
}
