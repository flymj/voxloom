import { expect, test } from "bun:test";
import { PersonalHttp } from "../src/accounts/personal-tools/http.ts";
import { PersonalControlError } from "../src/accounts/personal-tools/control-validation.ts";

const origin = "https://console.example";
const owner = "11111111-1111-4111-8111-111111111111";
const path = "/api/auth/v1/personal-digital-twin";

test("group limit is a clear conflict on the selection and read routes", async () => {
  const twin={groups:async()=>{throw new PersonalControlError("twin_group_limit");},selectGroups:async()=>{throw new PersonalControlError("twin_group_limit");}};
  const http=new PersonalHttp({origin,auth:{user:()=>({userId:owner} as never)},service:{} as never,twin} as never);
  for(const request of [new Request(origin+path+"/groups"),new Request(origin+path+"/groups",{method:"POST",headers:{origin,"x-voxloom-account-id":owner,"content-type":"application/json"},body:JSON.stringify({candidateIds:["aaaaaaaa-1111-4111-8111-111111111111"]})})]) {
    const response=await http.handle(request);expect(response?.status).toBe(409);expect(await response?.json()).toMatchObject({code:"twin_group_limit"});
  }
});

test("an unsatisfied twin contract is distinguishable from a generic outage and cannot be forged", async () => {
  const send = async (twin: unknown) => {
    const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin } as never);
    const response = await http.handle(new Request(origin + path + "/group-search", { method: "POST", headers: { origin, "x-voxloom-account-id": owner, "content-type": "application/json" }, body: JSON.stringify({ query: "Team" }) }));
    return { status: response?.status, body: await response?.json() } as { status?: number; body?: unknown };
  };
  const typed = await send({ search: async () => { throw new PersonalControlError("twin_contract_unavailable"); } });
  expect(typed.status).toBe(503); expect(typed.body).toMatchObject({ code: "twin_contract_unavailable" });
  const forged = await send({ search: async () => { throw Error("twin_contract_unavailable"); } });
  expect(forged.status).toBe(503); expect(forged.body).toMatchObject({ code: "unavailable" });
});
test("twin routes inherit owner session and CSRF protection and reject invented identity", async () => {
  const calls: unknown[] = [];
  const twin = {
    config: async (user: string) => { calls.push(user); return null; },
    saveConfig: async (user: string, input: unknown) => { calls.push([user, input]); return { agentId: "own", enabled: false, revision: 1 }; },
  };
  const http = new PersonalHttp({ origin, auth: { user: (req: Request) => req.headers.has("cookie") ? { userId: owner } as never : null }, service: {} as never, twin } as never);
  const request = (method: string, body?: unknown, extra: Record<string,string> = {}) => new Request(origin + path + "/config", {
    method, headers: { cookie: "session=x", origin, "x-voxloom-account-id": owner, "content-type": "application/json", ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect((await http.handle(request("GET")))?.status).toBe(200);
  expect((await http.handle(request("PATCH", { agentId: "own", enabled: false, expectedRevision: 0, identity: { subjectId: "forged" } })))?.status).toBe(400);
  expect((await http.handle(request("PATCH", { agentId: "own", enabled: false, expectedRevision: 0 }, { origin: "https://evil.example" })))?.status).toBe(403);
  expect((await http.handle(request("PATCH", { agentId: "own", enabled: false, expectedRevision: 0 }, { "x-voxloom-account-id": "other" })))?.status).toBe(409);
  expect((await http.handle(request("PATCH", { agentId: "own", enabled: false, expectedRevision: 0 })))?.status).toBe(200);
  expect(calls).toEqual([owner, [owner, { agentId: "own", enabled: false, expectedRevision: 0 }]]);
});

test("candidate references require explicit choice, with strict search and selection bodies", async () => {
  const selected: string[][] = [];
  const twin = { search: async () => ({ candidates: [{ id: "aaaaaaaa-1111-4111-8111-111111111111", name: "Team", hint: "room1", expiresAt: 500 }], complete: false }),
    selectGroups: async (_owner: string, ids: string[]) => { selected.push(ids); return []; } };
  const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin } as never);
  const post = (suffix: string, body: unknown) => http.handle(new Request(origin + path + suffix, { method: "POST", headers: { origin, "x-voxloom-account-id": owner, "content-type": "application/json" }, body: JSON.stringify(body) }));
  expect((await post("/group-search", { query: "Team" }))?.status).toBe(200);
  expect(selected).toEqual([]);
  expect((await post("/groups", { candidateIds: ["aaaaaaaa-1111-4111-8111-111111111111"], conversationId: "forged" }))?.status).toBe(400);
  expect((await post("/groups", { candidateIds: ["aaaaaaaa-1111-4111-8111-111111111111"] }))?.status).toBe(200);
  expect(selected).toEqual([["aaaaaaaa-1111-4111-8111-111111111111"]]);
});
test("draft decisions bind the owner, revision and digest, and reject extra fields", async () => {
  const calls: unknown[] = [];
  const id = "aaaaaaaa-1111-4111-8111-111111111111", digest = "a".repeat(64);
  const draft = { id, kind: "task", taskId: id, groupName: "Team", text: "answer", digest, revision: 1, status: "accepted", createdAt: 1, updatedAt: 2, expiresAt: 3 };
  const twin = { drafts: async () => [draft], decide: async (user: string, target: string, input: unknown) => { calls.push([user, target, input]); return draft; } };
  const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin } as never);
  const post = (body: unknown) => http.handle(new Request(origin + path + "/drafts/" + id + "/decision", { method: "POST", headers: { origin, "x-voxloom-account-id": owner, "content-type": "application/json" }, body: JSON.stringify(body) }));
  expect((await post({ revision: 1, digest, decision: "approve", confirmedLevel: "high" }))?.status).toBe(400);
  expect((await post({ revision: 1, digest, decision: "approve" }))?.status).toBe(200);
  expect(calls).toEqual([[owner, id, { revision: 1, digest, decision: "approve" }]]);
});
test("group updates accept only revisioned mode and explicit enabled state", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111";
  const group = { id, name: "Team", enabled: true, replyMode: "automatic", hostExecutionAuthorized: false, selfTriggerEnabled: false, triggerAliases: [], revision: 2, instructions: "", monitorEnabled: false, monitorAction: "prompt", share: { skills: [], plugins: [], mcp: [] } };
  const calls: unknown[] = [];
  const twin = { updateGroup: async (user: string, groupId: string, data: unknown) => { calls.push([user, groupId, data]); return group; } };
  const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin } as never);
  const patch = (body: unknown) => http.handle(new Request(origin + path + "/groups/" + id, { method: "PATCH", headers: { origin, "x-voxloom-account-id": owner, "content-type": "application/json" }, body: JSON.stringify(body) }));
  expect((await patch({ expectedRevision: 1, enabled: true, replyMode: "automatic", identity: "forged" }))?.status).toBe(400);
  expect((await patch({ expectedRevision: 1, enabled: true, replyMode: "automatic" }))?.status).toBe(200);
  expect(calls).toEqual([[owner, id, { expectedRevision: 1, enabled: true, replyMode: "automatic" }]]);
});

test("group host-workspace consent is an explicit owner-scoped revisioned change", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111", calls: unknown[] = [];
  const group = { id, name: "Team", enabled: true, replyMode: "approval", hostExecutionAuthorized: true, selfTriggerEnabled: false, triggerAliases: [], revision: 2, instructions: "", monitorEnabled: false, monitorAction: "prompt", share: { skills: [], plugins: [], mcp: [] } };
  const twin = { updateGroup: async (user: string, groupId: string, data: unknown) => { calls.push([user, groupId, data]); return group; } };
  const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin } as never);
  const response = await http.handle(new Request(origin + path + "/groups/" + id, { method: "PATCH", headers: { origin, "x-voxloom-account-id": owner, "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: 1, hostExecutionAuthorized: true }) }));
  expect(response?.status).toBe(200);
  expect(calls).toEqual([[owner, id, { expectedRevision: 1, hostExecutionAuthorized: true }]]);
});
test("group trigger names are accepted only as bounded names, not regular expressions", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111", calls: unknown[] = [];
  const group = { id, name: "Team", enabled: true, replyMode: "approval", hostExecutionAuthorized: false, selfTriggerEnabled: false, triggerAliases: ["kafe"], revision: 2, instructions: "", monitorEnabled: false, monitorAction: "prompt", share: { skills: [], plugins: [], mcp: [] } };
  const twin = { updateGroup: async (_user: string, _groupId: string, data: unknown) => { calls.push(data); return group; } };
  const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin } as never);
  const patch = (triggerAliases: unknown) => http.handle(new Request(origin + path + "/groups/" + id, { method: "PATCH", headers: { origin, "x-voxloom-account-id": owner, "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: 1, triggerAliases }) }));
  expect((await patch(["Kafe"]))?.status).toBe(200);
  expect((await patch([".*"]))?.status).toBe(400);
  expect(calls).toEqual([{ expectedRevision: 1, triggerAliases: ["kafe"] }]);
});
test("listener state and coverage come from the host for the current owner", async () => {
  const twin = { status: async (user: string) => ({ state: "degraded", reason: user === owner ? "cleanup_pending" : "other", coverage: "uncertain", history: [], resourceIssues: [] }) };
  const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin } as never);
  const response = await http.handle(new Request(origin + path + "/status"));
  expect(response?.status).toBe(200); expect(await response?.json()).toMatchObject({ state: "degraded", reason: "cleanup_pending", coverage: "uncertain" });
});
test("sharing plans never accept client confirmations or fingerprints", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111";
  const twin = { sharePlan: async () => ({ token: id, preview: ["插件 DWS · write"], expiresAt: 123 }) };
  const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin } as never);
  const post = (body: unknown) => http.handle(new Request(origin + path + "/groups/" + id + "/share-plan", { method: "POST", headers: { origin, "x-voxloom-account-id": owner, "content-type": "application/json" }, body: JSON.stringify(body) }));
  expect((await post({ expectedRevision: 1, skills: [], plugins: [{ id: "dws", level: "write", confirmedLevel: "high" }], mcp: [] }))?.status).toBe(400);
  expect((await post({ expectedRevision: 1, skills: [], plugins: [{ id: "dws", level: "write" }], mcp: [] }))?.status).toBe(200);
});
test("self trigger opt-in travels through the group patch and view contracts", async () => {
  const id = "aaaaaaaa-1111-4111-8111-111111111111", calls: unknown[] = [];
  const group = { id, name: "Team", enabled: true, replyMode: "approval", hostExecutionAuthorized: false, selfTriggerEnabled: true, triggerAliases: [], revision: 3, instructions: "", monitorEnabled: false, monitorAction: "prompt", share: { skills: [], plugins: [], mcp: [] } };
  const twin = { updateGroup: async (user: string, groupId: string, data: unknown) => { calls.push([user, groupId, data]); return group; } };
  const http = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin } as never);
  const patch = (body: unknown) => http.handle(new Request(origin + path + "/groups/" + id, { method: "PATCH", headers: { origin, "x-voxloom-account-id": owner, "content-type": "application/json" }, body: JSON.stringify(body) }));
  expect((await patch({ expectedRevision: 2, selfTriggerEnabled: "yes" }))?.status).toBe(400);
  expect((await patch({ expectedRevision: 2, selfTriggerEnabled: true }))?.status).toBe(200);
  expect(calls).toEqual([[owner, id, { expectedRevision: 2, selfTriggerEnabled: true }]]);
  const view = new PersonalHttp({ origin, auth: { user: () => ({ userId: owner } as never) }, service: {} as never, twin: { groups: async () => [group] } } as never);
  const listed = await view.handle(new Request(origin + path + "/groups", { headers: { origin, "x-voxloom-account-id": owner } }));
  expect(await listed?.json()).toMatchObject([{ selfTriggerEnabled: true }]);
});

test('plural routes use the same authenticated CSRF and session checks',async()=>{
 const calls:string[]=[],id='aaaaaaaa-1111-4111-8111-111111111111';let live=true;
 const observer={organizationId:'fixture-org',subjectId:'fixture-subject',generation:0};
 const instances={list:async(user:string)=>{calls.push(user);return {instances:[],legacyDefaultId:null}},create:async(user:string,data:any)=>{calls.push(user);return {id,name:data.name,agentId:data.agentId,enabled:false,revision:1,defaultAliases:data.defaultAliases,archivedAt:null,bindingCount:0,state:null,observer,additionalInstructions:''}}};
 const http=new PersonalHttp({origin,auth:{user:(request:Request)=>request.headers.has('cookie')&&live?{userId:owner} as never:null},service:{} as never,twinInstances:instances} as never);
 expect((await http.handle(new Request(origin+'/api/auth/v1/personal-digital-twins')))?.status).toBe(401);
 const make=(requestOrigin:string)=>new Request(origin+'/api/auth/v1/personal-digital-twins',{method:'POST',headers:{cookie:'s=1',origin:requestOrigin,'x-voxloom-account-id':owner,'content-type':'application/json'},body:JSON.stringify({name:'助手',agentId:'a',defaultAliases:['A']})});
 expect((await http.handle(make('https://evil.example')))?.status).toBe(403);const created=await http.handle(make(origin));expect(created?.status).toBe(201);expect(await created?.json()).toMatchObject({id,observer});expect(calls).toEqual([owner]);
});
test('plural reads recheck session before returning instance data',async()=>{let live=true;const twinInstances={list:async()=>{live=false;return {instances:[],legacyDefaultId:null}}};const http=new PersonalHttp({origin,auth:{user:()=>live?{userId:owner} as never:null},service:{} as never,twinInstances} as never);const response=await http.handle(new Request(origin+'/api/auth/v1/personal-digital-twins'));expect(response?.status).toBe(401);});
