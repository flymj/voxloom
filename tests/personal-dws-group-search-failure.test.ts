import {expect,test} from "bun:test";
import {classifyDwsSearchFailure} from "../src/accounts/personal-tools/digital-twin/group-search-failure.ts";
import {ManagedTwinDwsPort} from "../src/accounts/personal-tools/digital-twin/managed-port.ts";
import type {createManagedDwsContractHost} from "../src/accounts/personal-tools/digital-twin/managed-contract.ts";
import {PersonalControlError} from "../src/accounts/personal-tools/control-validation.ts";
import type {PersonalControlStore} from "../src/accounts/personal-tools/control-store.ts";
import type {PersonalProcessOutcome} from "../src/accounts/personal-tools/process-host.ts";
import {AgentApiHttp,type AgentApiOptions} from "../src/agents/api/http.ts";

const auth="twin_dws_search_auth_rejected",net="twin_dws_search_network_unavailable",other="twin_dws_command_failed";
const privateDetail="confidential-canary-organization-query-and-token";
const exchange=`resolve access token: ${privateDetail} MCP token exchange failed: invalidParameter.authCode.notFound - 不合法的临时授权码 [${privateDetail}]`;
const err=(body:Record<string,unknown>)=>JSON.stringify({error:body});
test("only fixed error codes or an actual DWS token rejection classify an authorization or transport error",()=>{
  for(const value of [
    err({message:exchange,code:5,category:"internal"}),err({server_error_code:"invalidParameter.authCode.notFound"}),
    err({reason:"AUTH_TOKEN_EXPIRED"}),err({code:"AUTH_NOT_CONFIGURED"}),err({cause:"[AUTH_TOKEN_EXPIRED] "+privateDetail}),exchange
  ]){expect(classifyDwsSearchFailure("",value,true)).toBe(auth);expect(classifyDwsSearchFailure(value,"",true)).toBe(auth);}
  for(const value of [err({reason:"NETWORK_TIMEOUT"}),err({code:"NETWORK_UNREACHABLE"}),err({message:"[NETWORK_TIMEOUT] "+privateDetail}),
    err({message:"resolve access token: dial tcp: lookup example.invalid: no such host"}),
    "context deadline exceeded",err({message:"MCP token exchange failed: dial tcp 127.0.0.1:443: connect: connection refused"})])
    expect(classifyDwsSearchFailure("",value,true)).toBe(net);
  for(const value of [err({message:"MCP token exchange failed"}),err({message:"expired",category:"auth",code:2}),
    err({reason:"AUTH_PERMISSION_DENIED"}),err({reason:"LOCK_TIMEOUT"}),err({message:exchange.replace("authCode.notFound","authCode.notFoundOther")}),
    err({details:{query:exchange}}), JSON.stringify({chats:[{name:exchange}]}), "a".repeat(65_537)+exchange])
    expect(classifyDwsSearchFailure("",value,true)).toBe(other);
  expect(classifyDwsSearchFailure(JSON.stringify({chats:[{name:exchange}]}),err({code:"AUTH_TOKEN_EXPIRED"}),false)).toBeNull();
});

const person={organizationId:"test-org",subjectId:"test-user",displayName:"test-name"};
const identity={organizationId:person.organizationId,subjectId:person.subjectId,generation:1,ownerAccountId:"11111111-1111-4111-8111-111111111111"};
const page=(entries:Array<{openConversationId:string;name:string}>,more=false)=>JSON.stringify({result:{groups:entries,hasMore:more,nextCursor:more?"next":""}});
const projection=(entries:Array<{openConversationId:string;name:string}>,partial=false)=>JSON.stringify({chats:entries,count:entries.length,pagesFetched:1,complete:!partial,hasMore:partial,partial:partial&&!!entries.length,failedCount:partial?1:0,failures:partial?[{}]:[]});
const success={returncode:0,cleanup:"confirmed",authority:"valid",truncated:false,processStatus:"completed",stdout:"",stderr:"",publicError:null,externalOutcome:"unverified"} as const;
type Result=Partial<PersonalProcessOutcome>;
function search(mode:"search"|"+chat-search",results:Result[],invalidate=false) {
  const scope=new AbortController();let reads=0;
  const store={accounts:()=>[{provider:"dws",state:"connected",generation:1,identity:person}],currentBinding:()=>({identity:person}),
    claimTwinSearch:(owner:string,generation:number,query:string)=>{expect([owner,generation,query]).toEqual([identity.ownerAccountId,1,"query"]);return {};},
    claimPluginResources:()=>({commandsReady:true,selection:{},config:{}}),releaseClaim:()=>{}};
  const managed={probeDetailed:async()=>({ok:true}),captureGroupSearch:()=>({command:mode,assertCurrent:()=>{if(invalidate&&reads)throw Error("source_changed");}}),
    host:{prepare:async()=>({}),runPrepared:async()=>{if(!results[reads])throw Error("unexpected query");return {...success,...results[reads++]};}}};
  return new ManagedTwinDwsPort(store as unknown as PersonalControlStore,managed as unknown as ReturnType<typeof createManagedDwsContractHost>).searchGroups(identity,"query",scope.signal);
}
test("selected organization errors, a true empty result, and partial results stay distinct for both actual search operations",async()=>{
  const selected={openConversationId:"group",name:exchange};
  for(const command of ["search","+chat-search"] as const){
    const payload=command==="search"?page([]):projection([]);
    expect(await search(command,[{stdout:payload,stderr:err({message:exchange})}])).toEqual({candidates:[],complete:true});
    for(const diagnostic of [auth,net,other] as const){
      const stderr=err(diagnostic===auth?{category:"internal",code:5,message:exchange}:diagnostic===net?{reason:"NETWORK_UNREACHABLE",message:privateDetail}:{message:privateDetail});
      const e=await search(command,[{stderr,returncode:5,processStatus:"failed"}]).catch(x=>x);
      expect(e).toBeInstanceOf(PersonalControlError);expect(e.code).toBe(diagnostic);expect(e.message).not.toContain(privateDetail);
    }
    await expect(search(command,[{stdout:'{"error":{"message":"'+exchange+'"}}'}])).rejects.toMatchObject({code:auth});
    await expect(search(command,[{processStatus:"timeout",returncode:null}])).rejects.toMatchObject({code:net});
    for(const outcome of [{authority:"revoked"},{cleanup:"pending"},{truncated:true},{processStatus:"cancelled"}] as const){
      const e=await search(command,[{...outcome,returncode:1,stderr:err({message:exchange})}]).catch(x=>x);
      expect(e).not.toBeInstanceOf(PersonalControlError);expect(e.message).not.toContain(privateDetail);
    }
    await expect(search(command,[{stderr:err({message:exchange}),returncode:1}],true)).rejects.toThrow("source_changed");
  }
  const lateFailure={returncode:1,processStatus:"failed",stderr:err({message:exchange})} as const;
  const expected={candidates:[{conversationId:"group",name:exchange}],complete:false};
  expect(await search("search",[{stdout:page([selected],true)},lateFailure])).toEqual(expected);
  expect(await search("+chat-search",[{...lateFailure,stdout:projection([selected],true)}])).toEqual(expected);
  await expect(search("+chat-search",[{...lateFailure,stdout:projection([],true)}])).rejects.toMatchObject({code:auth});
  await expect(search("search",[{stdout:page([selected],true)},{...lateFailure,authority:"revoked"}])).rejects.toThrow();
});
test("Agent API emits scoped, fixed errors even if an internal exception carries private diagnostic text",async()=>{
  for(const toolCode of [auth,net,other] as const){
    const host=new AgentApiHttp({authenticate:()=>({userId:"owner",preset:"management",displayName:"Owner"}),service:{} as AgentApiOptions["service"],
      context:()=>({ownedAgents:()=>[{agentId:"agent",displayName:"Agent",kind:"local"}]} as ReturnType<AgentApiOptions["context"]>),
      dingTalkDuties:async()=>{throw new PersonalControlError(toolCode,privateDetail);}});
    const response=(await host.handle(new Request("http://localhost/api/agent/v1/agents/owner/agent/dingtalk-duties",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({kind:"search",twinId:crypto.randomUUID(),query:"query"})})))!;
    expect(response.status).toBe(503);const text=await response.text();
    expect(JSON.parse(text)).toMatchObject({code:"unavailable",details:{toolCode}});expect(text).not.toContain(privateDetail);
  }
});
