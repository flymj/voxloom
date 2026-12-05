import { expect, test } from "bun:test";
import { AgentApiHttp, type AgentApiOptions } from "../src/agents/api/http.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";

test("only the owning management key can access a local Agent's DingTalk duty host", async () => {
  let calls = 0;
  const base: AgentApiOptions = {
    authenticate: request => {
      const key = request.headers.get("authorization");
      return key === null ? null : {userId:key === "bob"?"bob":"alice",preset:key === "usage"?"usage":"management",displayName:"Owner"};
    },
    service: {} as AgentApiOptions["service"],
    context: () => ({ownedAgents:()=>[{agentId:"helper",displayName:"SLA",kind:"local"},{agentId:"external",kind:"a2a"}]} as ReturnType<AgentApiOptions["context"]>),
  };
  const noHost=new AgentApiHttp(base);
  const host=new AgentApiHttp({...base,dingTalkDuties:async(owner,agentId,action,check)=>{
    calls++;expect(owner).toBe("alice");expect(agentId).toBe("helper");expect(check()).toBe("SLA");
    if(action.kind==="create")throw new PersonalControlError("twin_dws_not_connected");return {kind:"list",profiles:[],twins:[]};
  }});
  const api = async (key: string|null, body: unknown, agent="helper", api=host) => {
    const res=await api.handle(new Request(`http://localhost/api/agent/v1/agents/alice/${agent}/dingtalk-duties`,{
      method:"POST",headers:{"content-type":"application/json",...(key?{authorization:key}:{})},body:JSON.stringify(body)}));
    return {status:res!.status,body:await res!.json()};
  };
  for(const [service,capability] of [[host,true],[noHost,undefined]] as const){
    const res=await service.handle(new Request("http://localhost/api/agent/v1/meta"));
    const caps = (await res!.json() as {capabilities:Record<string,unknown>}).capabilities;
    for (const key of ["dingTalkDuties", "dingTalkDutyProfiles", "dingTalkDutyOrganizations"]) expect(caps[key]).toBe(capability);
  }
  expect((await api(null,{kind:"list"})).status).toBe(401);
  expect((await api("usage",{kind:"create"})).status).toBe(403);
  expect((await api("bob",{kind:"create"})).status).toBe(404);
  expect((await api("owner",{kind:"list"},"external")).status).toBe(404);
  expect((await api("owner",{kind:"list"},"helper",noHost)).status).toBe(503);
  expect((await api("owner",{kind:"create",agentId:"other"})).status).toBe(400);
  const invalid={kind:"configure",twinId:crypto.randomUUID(),groupId:crypto.randomUUID(),expectedRevision:1};
  for(const patch of [{},{instructions:"a",unexpected:true},{aliasOverride:["@bad"]},{expectedRevision:2,enabled:true}]){
    expect((await api("owner",{...invalid,patch})).status).toBe(400);
  }
  expect(calls).toBe(0);
  expect(await api("owner",{kind:"list"})).toEqual({status:200,body:{kind:"list",profiles:[],twins:[]}});
  expect((await api("owner",{kind:"create"})).body).toMatchObject({code:"unavailable",details:{toolCode:"twin_dws_not_connected"}});
  const selected = "dws-"+crypto.randomUUID();
  expect((await api("owner",{kind:"create",profileId:selected})).body).toMatchObject({details:{toolCode:"twin_dws_not_connected"}});
  expect((await api("owner",{kind:"create",profileId:"unvalidated:principal"})).status).toBe(400);
  expect((await api("owner",{kind:"list",profileId:selected})).status).toBe(400);
  expect(calls).toBe(3);
});
