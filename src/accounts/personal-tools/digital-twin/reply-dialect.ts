import type {TwinSendInput} from "./dws-port.ts";

/** The CLI release determines the spellings of the destination and text flags. Both
 * variants resolve the referenced sender and use the im.message-reply.v1 receipt. */
export type TwinReplyDialect = "classic58" | "current";
const builds = [
  ["v1.0.58", "1b06d0105a27750a888a361abaa465f93b7f729d", "classic58"],
  ["v1.0.62", "70323e1486e64b1ca823fa2bd9c48b9b07f88519", "current"],
  ["v1.0.67", "63a7c4906c7dee10750011ea309b9eb78abb7eb0", "current"],
] as const;
export function pinnedTwinReplyDialect(versionText:string):TwinReplyDialect|null {
  const tag=/^Version:\s*(v\d+\.\d+\.\d+)\s*$/m.exec(versionText)?.[1];
  const commit=/^Commit:\s*([0-9a-f]{7,40})\s*$/m.exec(versionText)?.[1];
  return commit && builds.find(([version,revision])=>version===tag && revision.startsWith(commit))?.[2] || null;
}

function replyFlags(dialect:TwinReplyDialect):readonly [string,string] {
  switch(dialect) {
    case "classic58": return ["conversation-id","text"];
    case "current": return ["group","content"];
    default: throw Error("twin_contract_unavailable");
  }
}
export function acceptsTwinReplySchema(dialect:TwinReplyDialect,output:string):boolean {
  try {
    const r=JSON.parse(output),[destination,text]=replyFlags(dialect);
    if(r?.cli_path!=="chat +messages-reply" || r?.availability!=="available" || r?.effect!=="write" || r?.confirmation!=="user_required") return false;
    if(dialect==="classic58" && (r.canonical_path!=="chat.shortcut_messages_reply" || r.parameters?.[destination]?.required!==true || r.parameters?.[text]?.required!==true))return false;
    return [destination,text,"message-id","idempotency-key"].every(p=>r.parameters?.[p]?.type==="string");
  } catch {return false;}
}
export function twinReplyArgv(dialect:TwinReplyDialect,input:TwinSendInput):string[] {
  const [destination,text]=replyFlags(dialect);
  return ["chat","+messages-reply","--"+destination,input.conversationId,"--message-id",input.replyToMessageId,"--"+text,input.text,"--idempotency-key",input.idempotencyKey];
}
