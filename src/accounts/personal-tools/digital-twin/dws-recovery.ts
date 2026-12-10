import { createHash, randomUUID } from "node:crypto";
import type { PersonalControlStore } from "../control-store.ts";
import { ownerNativeDwsHost } from "../native-dws-host.ts";
import type { NativeDwsProfileFact } from "../native-dws-profiles.ts";
import type { RecoveryAction } from "./agent-duties.ts";

export function createDwsRecovery(control: PersonalControlStore) {
  type State = "pending" | "verified" | "failed" | "identity_mismatch" | "cancelled" | "expired";
  let session: {id:string; owner:string; agent:string; abort:AbortController; state:State; expiresAt:number} | undefined;
  const status = (state:Exclude<State,"pending"> | "unavailable" | "busy" | "selection_changed") => ({kind:"login" as const,state});
  const close = () => session?.abort.abort();
  const key = (owner:string, agent:string, p:NativeDwsProfileFact) => {
    const h = createHash("sha256").update(JSON.stringify([owner,agent,p.corpId,p.userId])).digest("hex");
    return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20,32)}`;
  };
  return {close,async run(owner:string, agent:string, action:RecoveryAction, assertOwner:()=>string) {
    assertOwner();
    const cli=ownerNativeDwsHost(control,owner);
    if(action.kind==="loginStatus" || action.kind==="cancelLogin") {
      if(!session || session.owner!==owner || session.agent!==agent || session.id!==action.sessionId)return status("expired");
      if(action.kind==="cancelLogin" && session.state==="pending") {session.state="cancelled";close();}
      return session.state==="pending" ? {kind:"login" as const,state:"waiting" as const} : status(session.state);
    }
    if(action.kind==="diagnose") {
      const info=cli ? await cli.diagnose() : {path:null,version:null,canLogin:false,state:control.nativeDwsOwner()===owner?"binary_changed" as const:"not_configured" as const};
      const inventory=cli && info.state==="ready" ? await cli.listProfiles().catch(()=>null) : null;
      assertOwner();
      const profiles=inventory ? [...inventory.verified,...inventory.unverified] : [];
      return {kind:"diagnose" as const,...info,canLogin:info.canLogin && !!inventory,
        state:info.state==="ready" && !inventory ? "catalog_unavailable" as const : info.state,
        organizations:profiles.map(p=>({id:key(owner,agent,p),label:p.organizationName??"组织名待确认",
          reason:("reason" in p && p.reason) || "ready" as const,
          canLogin:!!p.organizationName && !profiles.some(other=>other!==p && (other.corpId===p.corpId || other.organizationName===p.organizationName))}))};
    }
    if(!cli)return status("unavailable");
    if(session?.state==="pending")return status("busy");
    const current={id:randomUUID(),owner,agent,abort:new AbortController(),state:"pending" as State,expiresAt:Date.now()+30_000};
    session=current;
    try {
      const before=await cli.listProfiles();
      const all=[...before.verified,...before.unverified];
      const chosen=all.find(p=>key(owner,agent,p)===action.targetId);
      if(action.targetId===undefined ? all.length>0 : !chosen?.organizationName || all.some(p=>p!==chosen && (p.corpId===chosen.corpId || p.organizationName===chosen.organizationName))) {
        current.state="failed";
        return status("selection_changed");
      }
      assertOwner();
      const {challenge,completed}=await cli.login(chosen?.corpId??null,current.abort.signal);
      current.expiresAt=Date.now()+Math.min(900,challenge.expiresInSeconds)*1000;
      void completed.then(async ok=>{
        if(current.state!=="pending")return;
        if(!ok) {current.state=Date.now()>=current.expiresAt?"expired":"failed";return;}
        const after=await cli.listProfiles();
        const matches=(a:NativeDwsProfileFact,b:NativeDwsProfileFact)=>a.corpId===b.corpId && a.userId===b.userId;
        const exact=chosen ? after.verified.filter(p=>matches(p,chosen)) : after.verified.filter(p=>!all.some(old=>matches(p,old)));
        if(exact.length!==1 || after.unverified.some(p=>p.corpId===exact[0]!.corpId) || after.verified.some(p=>p!==exact[0] && p.corpId===exact[0]!.corpId)) {
          const mismatch=exact.length>1 || (chosen ?
            after.verified.some(p=>p.corpId===chosen.corpId && !matches(p,chosen)) ||
            after.unverified.some(p=>p.corpId===chosen.corpId && p.reason==="identity_mismatch") :
            exact.length===1 && after.verified.some(p=>p!==exact[0] && p.corpId===exact[0]!.corpId));
          if(current.state==="pending")current.state=mismatch?"identity_mismatch":"failed";
          return;
        }
        await control.refreshNativeDwsProfiles(owner,0);
        if(current.state==="pending")current.state="verified";
      }).catch(()=>{if(current.state==="pending")current.state="failed";});
      assertOwner();
      return {kind:"login" as const,state:"pending" as const,sessionId:current.id,url:challenge.verificationCompleteUrl,expiresAt:current.expiresAt};
    } catch {
      current.state="failed";current.abort.abort();
      assertOwner();
      return status("failed");
    }
  }};
}
