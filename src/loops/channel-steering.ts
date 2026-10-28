import type { LoopRecord, LoopStore } from "./store.ts";
/** Scope is constructed from authenticated channel metadata, never from external issue text. */
export function loopConversationKey(input:{principal:string;provider:string;connectionScope:string;conversationId:string;ownerAccountId:string;agentId:string}):string {
  return JSON.stringify([input.principal,input.provider,input.connectionScope,input.conversationId,input.ownerAccountId,input.agentId]);
}
export function queueChannelSteering(store:LoopStore,conversationKey:string,messageId:string,text:string,now:number):LoopRecord|null {
  return store.steerAndWake(conversationKey,messageId,text,now);
}
