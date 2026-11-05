import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Registry } from "../src/storage/registry.ts";
import { KnowledgeOfferService, listOwnerKnowledge } from "../src/knowledge/knowledge-offers.ts";
import { KnowledgeSharesHttp } from "../src/knowledge/knowledge-shares-http.ts";
import { resolvePaths } from "../src/config/paths.ts";
import { prepareAccountTenant } from "../src/accounts/tenant-layout.ts";
import { KNOWLOOM_ENDPOINT_SCHEMA } from "../src/knowledge/endpoint.ts";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0)) fn(); });
async function fixture() {
 const root = realpathSync(mkdtempSync(join(tmpdir(), "offers-")));
 const registry = Registry.open(join(root,"registry.db"));
 cleanup.push(() => { registry.close(); rmSync(root,{recursive:true,force:true}); });
 const owner = (await registry.accounts().register({username:"owner",password:"Password-123456"})).user;
 const other = (await registry.accounts().register({username:"other",password:"Password-123456"})).user;
 let available = true;
 const service = new KnowledgeOfferService({registry, listOwnKbs: async () => { if (!available) throw new Error("offline"); return [{kbId:"own",name:"Owned"}]; }});
 return {root,registry,owner,other,service,offline:()=>{available=false;}};
}
test("offers default off, persist by owner and validate current ownership without granting reads", async () => {
 const f = await fixture();
 expect(await f.service.list(f.owner.userId)).toEqual([{kbId:"own",name:"Owned",discoverable:false}]);
 await f.service.set(f.owner.userId,"own",true);
 expect(await f.service.discover(f.owner.userId)).toEqual([{kbId:"own",name:"Owned"}]);
 expect(await f.service.discover(f.other.userId)).toEqual([]);
 expect(f.registry.knowledgeShares().listActive()).toEqual([]);
 await expect(f.service.set(f.owner.userId,"s:abc/own",true)).rejects.toMatchObject({code:"kb_not_owned"});
 await expect(f.service.set(f.owner.userId,"private",true)).rejects.toMatchObject({code:"kb_not_owned"});
 const reopened = Registry.open(join(f.root,"registry.db"));
 expect(reopened.knowledgeOffers().isDiscoverable(f.owner.userId,"own")).toBe(true);
 reopened.close();
 await f.service.set(f.owner.userId,"own",false);
 expect(await f.service.discover(f.owner.userId)).toEqual([]);
 await f.service.set(f.owner.userId,"own",true);
 f.offline();
 await expect(f.service.discover(f.owner.userId)).rejects.toMatchObject({code:"knowledge_unavailable"});
});
test("owner offers HTTP enforces session, origin, account identity and strict booleans", async () => {
 const f = await fixture();
 const http = new KnowledgeSharesHttp({auth:{user:()=>f.owner},origin:"https://console.test",service:{list:()=>[],create:async()=>{throw 0;},withdraw:async()=>null},offers:f.service});
 const request = (method:string, body?:unknown, headers:Record<string,string>={}) => http.handle(new Request("https://console.test/api/auth/v1/knowledge-shares/offers",{method,headers:{origin:"https://console.test","content-type":"application/json",...headers},...(body===undefined?{}:{body:JSON.stringify(body)})}));
 expect(await (await request("GET"))!.json()).toEqual({kbs:[{kbId:"own",name:"Owned",discoverable:false}]});
 expect((await request("POST",{kbId:"own",discoverable:"true"}))!.status).toBe(400);
 expect((await request("POST",{kbId:"own",discoverable:true},{origin:"https://evil.test"}))!.status).toBe(403);
 expect((await request("POST",{kbId:"own",discoverable:true},{"x-voxloom-account-id":f.other.userId}))!.status).toBe(409);
 expect((await request("GET",undefined,{authorization:"Bearer x"}))!.status).toBe(401);
 expect(await (await request("POST",{kbId:"own",discoverable:true}))!.json()).toEqual({kb:{kbId:"own",name:"Owned",discoverable:true}});
});

test("default-off discovery never probes private catalogs, even if source is unavailable", async () => {
 const f = await fixture();
 f.offline();
 expect(await f.service.discover(f.owner.userId)).toEqual([]);
});

test("own-source discovery includes unbuilt KBs and returns only metadata", async () => {
 const f = await fixture();
 const upstream = Bun.serve({hostname:"127.0.0.1",port:0,async fetch(request) {
  const body = await request.json() as {id?:number;method:string};
  if (body.id === undefined) return new Response(null,{status:202});
  const result = body.method === "initialize" ? {protocolVersion:"2025-06-18",capabilities:{},serverInfo:{name:"test",version:"1"}} : {content:[{type:"text",text:JSON.stringify({schema:"knowloom.kb-list.v1",status:"completed",knowledge_bases:[{kb_id:"kb_unbuilt",name:"Unbuilt",state:"draft",queryable:false,document_count:0,reason_codes:[],active_job_id:null}]})}]};
  return Response.json({jsonrpc:"2.0",id:body.id,result});
 }});
 cleanup.push(()=>upstream.stop(true));
 const paths = resolvePaths(f.root);
 const tenant = prepareAccountTenant(paths,f.owner.userId).paths;
 mkdirSync(join(tenant.root,"knowloom"),{recursive:true});
 writeFileSync(join(tenant.root,"knowloom","endpoint.json"),JSON.stringify({schema:KNOWLOOM_ENDPOINT_SCHEMA,url:`http://127.0.0.1:${upstream.port}/mcp`,token:"s".repeat(40)}));
 expect(await listOwnerKnowledge(paths,f.owner.userId)).toEqual([{kbId:"kb_unbuilt",name:"Unbuilt"}]);
});

test("disabling an owner during catalog loading prevents offer reads and writes", async () => {
 const f = await fixture();
 const service = new KnowledgeOfferService({registry:f.registry,listOwnKbs:async () => {
  f.registry.accounts().setUserEnabled(f.owner.userId,false);
  return [{kbId:"own",name:"Owned"}];
 }});
 await expect(service.set(f.owner.userId,"own",true)).rejects.toMatchObject({code:"owner_disabled"});
 expect(f.registry.knowledgeOffers().isDiscoverable(f.owner.userId,"own")).toBe(false);
});
