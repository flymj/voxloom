import type { TwinCandidateInput, TwinIdentity } from "./model.ts";

export type TwinGroupCandidate = TwinCandidateInput;
export type TwinTransportRecord = { type: "ready"; eventKey?: string; subscriptionId?: string } | { type: "error"; reason: string; retryable?: boolean; retryAfterMs?: number } | {
  type: "message" | "mention"; conversationId: string; messageId: string; senderId: string; text: string;
  senderName?: string; replyToMessageId?: string;
  /** Host-written prior answer; context only, never a trigger. */
  assistant?: boolean;
};
export type TwinSendReceipt = { status: "sent"; messageId?: string; via?: "card" } | { status: "accepted"; messageId?: string } | { status: "failed" | "unknown"; reason: string } | { status: "not_started_busy" };
/** expectedSenderId comes from the verified triggering message, never from a client-supplied alias. */
export interface TwinSendInput { conversationId:string; replyToMessageId:string; expectedSenderId:string; text:string; idempotencyKey:string }
export interface TwinDwsPort {
  searchGroups(identity: TwinIdentity, query: string, signal: AbortSignal, twinId?:string): Promise<{ candidates: TwinGroupCandidate[]; complete: boolean }>;
  listen(identity: TwinIdentity, groupIds: string[], signal: AbortSignal): AsyncIterable<TwinTransportRecord>;
  send(identity: TwinIdentity, input: TwinSendInput, signal: AbortSignal): Promise<TwinSendReceipt>;
}
/** Each child may deliver only its own group or the selected groups' at-me records. */
export function matchesDwsEventSlot(record:Extract<TwinTransportRecord,{type:"message"|"mention"}>,group:string|null,selected:readonly string[]):boolean {
  return group===null ? record.type==="mention" && selected.includes(record.conversationId) : record.type==="message" && record.conversationId===group && selected.includes(group);
}

/** Fixed-source PrintJSON output can follow status lines and span multiple lines. */
export function parseDwsSubscriptionError(stderr:string,now:number):Extract<TwinTransportRecord,{type:"error"}>|null {
  if(typeof stderr!=="string" || Buffer.byteLength(stderr)>1_048_576 || !Number.isFinite(now)) return null;
  const objects:unknown[]=[];let start=-1,depth=0,quoted=false,escaped=false;
  for(let i=0;i<stderr.length;i++) {
    const char=stderr[i]!;
    if(start<0) {if(char==="{"){start=i;depth=1;quoted=false;escaped=false;}continue;}
    if(quoted){if(escaped)escaped=false;else if(char==="\\")escaped=true;else if(char==='"')quoted=false;continue;}
    if(char==='"'){quoted=true;continue;}if(char==="{")depth++;else if(char==="}" && --depth===0) {
      try {objects.push(JSON.parse(stderr.slice(start,i+1)));} catch {return null;}start=-1;
    }
  }
  if(start>=0) return null;
  const errors=objects.map(value=>(value as {error?:unknown})?.error).filter(value=>value && typeof value==="object" && !Array.isArray(value)) as Array<Record<string,unknown>>;
  if(errors.length!==1 || errors[0]!.operation!=="event.consume.personal.subscribe") return null;
  const value=errors[0]!,reason=typeof value.reason==="string" && /^personal_subscription_[a-z_]{1,80}$/.test(value.reason)?value.reason:"subscription_error";
  let delay:number|undefined;
  if(value.retry_after_seconds!==undefined) {
    if(typeof value.retry_after_seconds!=="number" || !Number.isSafeInteger(value.retry_after_seconds) || value.retry_after_seconds<0 || value.retry_after_seconds>2_147_483_647) return null;
    delay=value.retry_after_seconds*1000;
  }
  if(value.next_retry_at!==undefined) {
    if(typeof value.next_retry_at!=="string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value.next_retry_at)) return null;
    const timestamp=Date.parse(value.next_retry_at);if(!Number.isFinite(timestamp)) return null;
    delay=Math.max(delay??0,timestamp-now,0);
  }
  if(value.retryable!==undefined && typeof value.retryable!=="boolean")return null;
  const hold=reason==="personal_subscription_in_flight" || reason==="personal_subscription_terminal_hold" || (reason==="personal_subscription_cooldown" && delay===undefined);
  return {type:"error",reason,...(hold?{retryable:false}:typeof value.retryable==="boolean"?{retryable:value.retryable}:{}),...(delay===undefined?{}:{retryAfterMs:delay})};
}

/** Public shortcut projection; callers must first verify the managed contract. */
export function parseDwsGroupSearch(stdout: string, returncode: number): {candidates:TwinGroupCandidate[];complete:boolean} {
  if(typeof stdout!=="string" || Buffer.byteLength(stdout)>1_048_576 || !Number.isSafeInteger(returncode)) throw Error("dws_search_unsupported");
  let value: unknown; try { value=JSON.parse(stdout); } catch { throw Error("dws_search_unsupported"); }
  if(!value || typeof value!=="object" || Array.isArray(value)) throw Error("dws_search_unsupported");
  const result=value as Record<string,unknown>;
  if(!Array.isArray(result.chats) || result.chats.length>500 || !Number.isSafeInteger(result.count) || result.count!==result.chats.length
    || typeof result.complete!=="boolean" || typeof result.hasMore!=="boolean" || typeof result.partial!=="boolean"
    || !Number.isSafeInteger(result.failedCount) || !Array.isArray(result.failures) || result.failedCount!==result.failures.length
    || (result.complete && (result.hasMore || result.partial || result.failures.length!==0))
    // The public shortcut marks partial only when at least one row was returned. A later
    // page can still fail following a successful empty page; that search is incomplete.
    || (returncode!==0 && (result.complete || result.failures.length===0 || (!result.partial &&
      (result.count!==0 || !Number.isSafeInteger(result.pagesFetched) || Number(result.pagesFetched)<1 || Number(result.pagesFetched)>10))))) throw Error("dws_search_unsupported");
  const seen=new Set<string>(); const candidates:TwinGroupCandidate[]=[];
  for(const item of result.chats) {
    if(!item || typeof item!=="object" || Array.isArray(item)) throw Error("dws_search_unsupported");
    const group=item as Record<string,unknown>, id=group.openConversationId, name=group.name;
    if(typeof id!=="string" || !id.trim() || id.length>512 || typeof name!=="string" || !name.trim() || name.length>512 || seen.has(id)) throw Error("dws_search_unsupported");
    seen.add(id); candidates.push({conversationId:id,name});
  }
  return {candidates,complete:result.complete};
}

/** Decoder for the documented flattened consume contract. A bad or oversized line is discarded in isolation. */
export class DwsEventDecoder {
  private out = "";
  private err = "";
  private dropping = false;
  private static readonly limit = 256 * 1024;
  stdout(chunk: string): TwinTransportRecord[] {
    const result: TwinTransportRecord[] = [];
    for (const part of chunk.split(/(?<=\n)/)) {
      if (this.dropping) { if (part.endsWith("\n")) this.dropping = false; continue; }
      this.out += part;
      if (this.out.length > DwsEventDecoder.limit) { this.out = ""; this.dropping = !part.endsWith("\n"); continue; }
      if (!part.endsWith("\n")) continue;
      const line = this.out; this.out = "";
      try {
        const value = JSON.parse(line);
        const kind = value?.type === "user_im_message_receive_group" ? "message" : value?.type === "user_im_message_receive_at" ? "mention" : null;
        if (!kind || ![value.conversation_id, value.message_id, value.sender_open_dingtalk_id].every(v => typeof v === "string" && v.length > 0 && v.length <= 4096)) continue;
        const record: TwinTransportRecord = { type: kind, conversationId: value.conversation_id, messageId: value.message_id, senderId: value.sender_open_dingtalk_id, text: typeof value.content === "string" ? value.content : kind === "mention" ? "" : "[无法读取的附件或不支持的消息内容]" };
        if (typeof value.sender === "string") record.senderName = value.sender;
        if (typeof value.quoted_message?.message_id === "string" && value.quoted_message.message_id && value.quoted_message.conversation_id === value.conversation_id) record.replyToMessageId = value.quoted_message.message_id;
        result.push(record);
      } catch { /* Malformed input must not poison subsequent lines. */ }
    }
    return result;
  }
  stderr(chunk: string): TwinTransportRecord[] {
    this.err += chunk;
    if (this.err.length > DwsEventDecoder.limit) this.err = this.err.slice(-DwsEventDecoder.limit);
    const lines = this.err.split("\n"); this.err = lines.pop()!;
    return lines.flatMap(line => {
      const match = /^\[event\] ready event_key=([A-Za-z0-9_]+) bus_pid=\d+ subscribe_id=([A-Za-z0-9_-]{1,256})(?:\s|$)/.exec(line);
      return match ? [{ type: "ready" as const, eventKey: match[1]!, subscriptionId: match[2]! }] : [];
    });
  }
}

/** Preserve provider retry guidance; an unclassified transport failure is unknown, not a terminal refusal. */
export function classifyDwsStreamFailure(outcome: {stderr: string; authority: string; processStatus: string; returncode: number | null}): Extract<TwinTransportRecord,{type:'error'}> {
  const subscription = parseDwsSubscriptionError(outcome.stderr, Date.now());
  if (subscription) return subscription;
  if (outcome.authority === 'revoked') return {type:'error',reason:'stream_authority_revoked',retryable:false};
  if (outcome.authority !== 'valid') return {type:'error',reason:'stream_authority_unavailable'};
  if (outcome.stderr.includes('consume: discover bus:')) return {type:'error',reason:'stream_bus_unavailable'};
  return {type:'error',reason:'stream_error_unrecognized'};
}
