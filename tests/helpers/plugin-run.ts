import { randomUUID } from "node:crypto";
import type { PersonalControlStore, PersonalRunScope } from "../../src/accounts/personal-tools/control-store.ts";
/** Synthetic host admission + real opaque store scope; never wire/model-selected request IDs. */
export function pluginRunScope(store:PersonalControlStore,userId:string):PersonalRunScope {
 const request=store.admitRequest(userId,{source:{provider:"web",connectionScope:"test",conversationId:"test",messageId:randomUUID()},agent:{ownerAccountId:userId,agentId:"test",revision:1},input:"test",policy:{revision:1,catalogRevision:1,actionIds:["a1.workitem.get"]},idempotencyKey:randomUUID()});
 const runtimeClaim=store.reserveRuntimeStart(userId,request.requestId,request.revision),connection={};
 store.startReservedRuntime(runtimeClaim,randomUUID);store.bindReservedRuntime(runtimeClaim,connection,{runtimeRunId:randomUUID(),executionRunId:randomUUID()});
 return {runtimeClaim,connection};
}
