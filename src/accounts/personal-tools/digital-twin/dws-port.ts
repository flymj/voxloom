import type { TwinCandidateInput, TwinIdentity } from "./model.ts";

export type TwinGroupCandidate = TwinCandidateInput;
export type TwinTransportRecord = { type: "ready" } | { type: "error"; reason: string; retryable?: boolean; retryAfterMs?: number } | {
  type: "message" | "mention"; conversationId: string; messageId: string; senderId: string; text: string;
  senderName?: string; replyToMessageId?: string;
};
export type TwinSendReceipt = { status: "sent"; messageId?: string } | { status: "failed" | "unknown"; reason: string };
export interface TwinDwsPort {
  searchGroups(identity: TwinIdentity, query: string, signal: AbortSignal): Promise<{ candidates: TwinGroupCandidate[]; complete: boolean }>;
  listen(identity: TwinIdentity, groupIds: string[], signal: AbortSignal): AsyncIterable<TwinTransportRecord>;
  send(identity: TwinIdentity, input: { conversationId: string; replyToMessageId: string; text: string; idempotencyKey: string }, signal: AbortSignal): Promise<TwinSendReceipt>;
}

/** Fixed 70323e1 public shortcut projection; callers must first verify the managed contract. */
export function parseDwsGroupSearch(stdout: string, returncode: number): {candidates:TwinGroupCandidate[];complete:boolean} {
  if(typeof stdout!=="string" || Buffer.byteLength(stdout)>1_048_576 || !Number.isSafeInteger(returncode)) throw Error("dws_search_unsupported");
  let value: unknown; try { value=JSON.parse(stdout); } catch { throw Error("dws_search_unsupported"); }
  if(!value || typeof value!=="object" || Array.isArray(value)) throw Error("dws_search_unsupported");
  const result=value as Record<string,unknown>;
  if(!Array.isArray(result.chats) || result.chats.length>500 || !Number.isSafeInteger(result.count) || result.count!==result.chats.length
    || typeof result.complete!=="boolean" || typeof result.hasMore!=="boolean" || typeof result.partial!=="boolean"
    || !Number.isSafeInteger(result.failedCount) || !Array.isArray(result.failures) || result.failedCount!==result.failures.length
    || (result.complete && (result.hasMore || result.partial || result.failures.length!==0))
    || (returncode!==0 && (result.complete || !result.partial || result.failures.length===0))) throw Error("dws_search_unsupported");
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
        const record: TwinTransportRecord = { type: kind, conversationId: value.conversation_id, messageId: value.message_id, senderId: value.sender_open_dingtalk_id, text: typeof value.content === "string" ? value.content : "" };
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
    return lines.filter(line => /^\[event\] ready (?:event_key=\S+ bus_pid=\d+ subscribe_id=\S+|event_count=\d+ bus_pid=\d+)(?:\s|$)/.test(line)).map(() => ({ type: "ready" as const }));
  }
}
