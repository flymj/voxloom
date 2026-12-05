import { expect, test } from "bun:test";
import { createAgentClient, supportsDingTalkDuties, type DutyAction, type DutyGroup, type DutyResult, type DutyTwin } from "../src/index.ts";

const agent = { ownerAccountId: "owner/one", agentId: "engineer +", revision: 1 };
const twinId = "01234567-1234-4123-a123-000000000001";
const groupId = "01234567-1234-4123-a123-000000000002";
const binding: DutyGroup = {
  id: groupId, name: "验证群", enabled: false, revision: 8, instructions: "留意回归\n记录决定", aliasOverride: null,
  triggerAliases: ["追踪员"], defaultReceiver: false, replyMode: "approval", monitorEnabled: false,
  monitorAction: "owner", selfTriggerEnabled: false, hostExecutionAuthorized: false,
};
const twin: DutyTwin = { id: twinId, name: "工程助理", enabled: true, revision: 3, state: "ready", groups: [binding] };
const candidate = { id: groupId, name: "验证群", hint: "尾号123", expiresAt: 100 };
function backend(reply: unknown, requests: Request[] = []) {
  return createAgentClient({ origin: "http://localhost:8123", token: "test-only", fetch: (async (input: string, init: RequestInit) => {
    requests.push(new Request(input, init));
    return Response.json(reply);
  }) as unknown as typeof fetch });
}

test("management SDK scopes every duty operation to one Agent and posts the exact action", async () => {
  const actions: DutyAction[] = [
    { kind: "list" }, { kind: "create" }, { kind: "search", twinId, query: "验证" },
    { kind: "bind", twinId, candidateId: groupId }, { kind: "toggleTwin", twinId, expectedRevision: 3, enabled: true },
    { kind: "configure", twinId, groupId, expectedRevision: 8, patch: { enabled: false } },
  ];
  for (const action of actions) {
    const requests: Request[] = [];
    const result: DutyResult = action.kind === "list" ? { kind: "list", twins: [twin] }
      : action.kind === "search" ? { kind: "search", complete: true, candidates: [candidate] } : { kind: "changed" };
    expect(await backend(result, requests).dingTalkDuties!(agent, action)).toEqual(result);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.url).toBe("http://localhost:8123/api/agent/v1/agents/owner%2Fone/engineer%20%2B/dingtalk-duties");
    expect(request.method).toBe("POST");
    expect(request.headers.get("authorization")).toBe("Bearer test-only");
    expect(await request.json()).toEqual(action);
  }
});

test("unknown response properties and DWS identity details stay out of duty results", async () => {
  const reply = { kind: "list", observer: { subjectId: "S" }, twins: [{ ...twin, privateFields: {}, groups: [{ ...binding, datadir: "/private" }] }] };
  expect(await backend(reply).dingTalkDuties!(agent, { kind: "list" })).toEqual({ kind: "list", twins: [twin] });
  const search = { kind: "search", complete: false, candidates: [{ ...candidate, conversationId: "provider-ref" }] };
  expect(await backend(search).dingTalkDuties!(agent, { kind: "search", twinId, query: "验证" })).toEqual({ kind: "search", complete: false, candidates: [candidate] });
  expect(await backend({ kind: "changed", privateKey: "hidden" }).dingTalkDuties!(agent, { kind: "create" })).toEqual({ kind: "changed" });
});

test("malformed, ambiguous and oversized duty results are rejected", async () => {
  const errors = [
    { kind: "changed" },
    { kind: "list", twins: [twin, twin] },
    { kind: "list", twins: [{ ...twin, groups: [binding, binding] }] },
    { kind: "list", twins: [{ ...twin, groups: [{ ...binding, hostExecutionAuthorized: 1 }] }] },
    { kind: "list", twins: [{ ...twin, groups: [{ ...binding, aliasOverride: ["bad alias"] }] }] },
    { kind: "list", twins: [{ ...twin, groups: [{ ...binding, revision: 0 }] }] },
    { kind: "list", twins: [{ ...twin, groups: [{ ...binding, monitorAction: "unknown" }] }] },
    { kind: "list", twins: [{ ...twin, groups: [{ ...binding, instructions: "x".repeat(4001) }] }] },
  ];
  for (const reply of errors) {
    await expect(backend(reply).dingTalkDuties!(agent, { kind: "list" })).rejects.toMatchObject({ code: "internal_error" });
  }
  await expect(backend({ kind: "list", twins: [] }).dingTalkDuties!(agent, { kind: "create" })).rejects.toMatchObject({ code: "internal_error" });
  await expect(backend({ kind: "search", complete: true, candidates: [{ ...candidate, id: "../other" }] })
    .dingTalkDuties!(agent, { kind: "search", twinId, query: "D" })).rejects.toMatchObject({ code: "internal_error" });
});

test("only an engine advertising the boolean capability qualifies", () => {
  for (const flag of [undefined, false, "true", 1, true]) {
    expect(supportsDingTalkDuties({ product: "voxloom", version: "1", api: {}, capabilities: { dingTalkDuties: flag } })).toBe(flag === true);
  }
});

test("profiles are paired with each binding and secrets or unknown identities never reach the caller", async () => {
  const id = "dws-"+twinId, label = "平芯钉 · 测试";
  const profile = {id,label,aliases:["平芯钉"]}, bound = {...twin,profileId:id,profileLabel:label};
  const call = (reply:unknown) => backend(reply).dingTalkDuties!(agent, {kind:"list"});
  expect(await call({kind:"list",profiles:[{...profile,selector:"private"}],twins:[bound]})).toEqual({kind:"list",profiles:[profile],twins:[bound]});
  for (const reply of [
    {profiles:[],twins:[bound]}, {profiles:[profile,profile],twins:[]}, {twins:[bound]},
    {profiles:[profile],twins:[twin]}, {profiles:[profile],twins:[{...bound,profileLabel:"another profile"}]},
    {profiles:[{id:"personal:uid",label}],twins:[]},
  ]) await expect(call({kind:"list",...reply})).rejects.toMatchObject({code:"internal_error"});
});

test("an incomplete organizational directory is distinct from a complete empty directory", async () => {
  const list: DutyResult = {kind:"list", profiles:[], twins:[], organizationCatalogIncomplete:true};
  expect(await backend(list).dingTalkDuties!(agent, {kind:"list"})).toEqual(list);
  await expect(backend({...list,organizationCatalogIncomplete:"true"}).dingTalkDuties!(agent,{kind:"list"})).rejects.toMatchObject({code:"internal_error"});
});

test("unavailable duty organizations are display-only and never expose personal or CLI fields", async () => {
  const list={kind:"list" as const,profiles:[],twins:[],organizationCatalogIncomplete:true as const};
  const safe={label:"阿里巴巴",reason:"session_expired" as const};
  const input={...list,unavailableOrganizations:[{...safe,selector:"private",userName:"private",credential:"private"}]};
  expect(await backend(input).dingTalkDuties!(agent,{kind:"list"})).toEqual({...list,unavailableOrganizations:[safe]});
  for (const invalid of [{...input,organizationCatalogIncomplete:false}, {...list,unavailableOrganizations:[{...safe,reason:"unfiltered CLI output"}]}]) {
    await expect(backend(invalid).dingTalkDuties!(agent,{kind:"list"})).rejects.toMatchObject({code:"internal_error"});
  }
});
