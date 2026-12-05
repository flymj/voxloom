import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PersonalControlStore } from '../src/accounts/personal-tools/control-store.ts';
import { PersonalHttp } from '../src/accounts/personal-tools/http.ts';
import type { PersonalHttpService } from '../src/accounts/personal-tools/http-contract.ts';
import { PluginRegistry } from '../src/plugins/registry.ts';
import { PluginAccountHost } from '../src/plugins/account-host.ts';
import { createPersonalCredentialDirs } from '../src/accounts/personal-tools/credential-dirs.ts';
import { PersonalProcessHost } from '../src/accounts/personal-tools/process-host.ts';
import { writePluginPackage } from './helpers/plugin-package.ts';
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
async function fixture() {
  const mod = await import('../src/accounts/personal-tools/plugin-service.ts').catch(() => ({ PersonalPluginService: undefined }));
  expect(typeof mod.PersonalPluginService).toBe('function');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plugin-http-')));
  cleanups.push(() => { const writable = (p: string) => { chmodSync(p, 0o700); for (const e of readdirSync(p, { withFileTypes: true })) if (e.isDirectory()) writable(join(p,e.name)); }; writable(root); rmSync(root,{recursive:true,force:true}); });
  const store = PersonalControlStore.open(root,{isUserEnabled:()=>true}); cleanups.push(()=>store.close());
  const registry = new PluginRegistry(store.plugins());
  async function add(id: string, version='1.0.0', auth=false, metadata?: { description: string; defaultText: string }) {
    const source=writePluginPackage(root,{id,version,files: auth ? {'auth/adapter.ts': `export function createAuthAdapter(){return {async login(ctx){const step=ctx.publishStep({kind:'browser_authorization',authorizationUrl:'https://example.com/auth',acceptsCallback:true,expiresAt:ctx.deadline});await ctx.consumeInput(step.id,step.revision);return {subjectId:'fixture',displayName:'Fixture',organizationId:null};},async check(){return {status:'verified',identity:{subjectId:'fixture',displayName:'Fixture',organizationId:null},capabilities:[]};},async disconnect(){return {providerRevoked:false};}}}`} : {}});
    const path=join(source,'plugin.json'); const def=JSON.parse(readFileSync(path,'utf8'));
    def.display.name=`${id} ${version}`; def.configFields=[{key:'label',type:'text',label:'Label',required:false,default:'initial'}];
    if(metadata){def.display.description=metadata.description;def.configFields[0].default=metadata.defaultText;}
    if(auth)def.auth={adapter:'auth/adapter.ts',kinds:['browser_authorization'],allowedAuthorizationOrigins:['https://example.com']};
    writeFileSync(path,JSON.stringify(def)); const pkg=await registry.installDirectory(source); await registry.activate(pkg.ref,store.plugins().active(id)?.revision??0); return pkg;
  }
  for(const id of ['a1','github','dws'])await add(id);
  const pkg=await add('fourth','1.0.0',true);
  const host=new PluginAccountHost(store,{dirs:createPersonalCredentialDirs(root),processHost:new PersonalProcessHost({store,assertReady:()=>{throw Error('No processes in fixture');}})});
  cleanups.push(()=>host.drain());
  const grantEvents:string[]=[];
  const service=new mod.PersonalPluginService!(store,{accountHostFor:()=>host,beginDwsGrantChange:async(_owner,slot)=>{grantEvents.push("begin "+slot);return ()=>grantEvents.push("end "+slot);},executionSupport:async()=>({supported:false,reason:'protocol_unsupported'})});
  const user=randomUUID(),other=randomUUID(); let current:string|null=user;
  const http=new PersonalHttp({origin:'https://console.example',auth:{user:()=>current?{userId:current}:null},service:{} as PersonalHttpService,plugins:service});
  async function request(path: string,method='GET',body?:unknown,headers:Record<string,string>={}) {
    return (await http.handle(new Request(`https://console.example/api/auth/v1/${path}`,{method,headers:{cookie:'synthetic',...(method!=='GET'?{origin:'https://console.example','x-voxloom-account-id':current!}:{}),...(body===undefined?{}:{'content-type':'application/json'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})})))!;
  }
  return {root,store,registry,service,host,http,user,other,pkg,add,request,grantEvents,setUser:(id:string|null)=>{current=id;}};
}
async function install(f:Awaited<ReturnType<typeof fixture>>,installed=true,expectedRevision=0,key=randomUUID()) { return f.request('plugins/fourth/installation','PUT',{installed,expectedRevision,idempotencyKey:key}); }
async function start(f:Awaited<ReturnType<typeof fixture>>) {
  const response=await f.request('plugins/fourth/auth','POST',{}); expect(response.status).toBe(201); const session:any=await response.json();
  for(let i=0;i<100;i++){const view=f.host.session(f.user,session.sessionId);if(view.step)return view;await Bun.sleep(5);}throw Error('missing fixture prompt');
}
test('fourth ID catalog isolates owners and install replays without starting auth',async()=>{
  const f=await fixture(); const before=await f.request('plugins');expect(before.status).toBe(200);expect(before.headers.get('cache-control')).toBe('no-store');
  expect(((await before.json()) as any[]).map((x:any)=>x.id)).toEqual(['a1','dws','fourth','github']);
  const key=randomUUID();const first:any=await (await install(f,true,0,key)).json();expect(first.installation).toMatchObject({installed:true,revision:1});expect(first.account).toBeNull();expect(first.activeAuthSessionId).toBeNull();
  await install(f,false,1);expect(((await (await install(f,true,0,key)).json()) as any).installation).toEqual(first.installation);
  expect((await install(f,true,0)).status).toBe(409);
  f.setUser(f.other);expect(((await (await f.request('plugins')).json()) as any[]).find((x:any)=>x.id==='fourth').installation.installed).toBe(false);
  expect(JSON.stringify(await f.service.catalog(f.user))).not.toContain(f.root);
});
test('configuration replaces the map and rejects forged owner and undeclared fields',async()=>{
  const f=await fixture();await install(f);
  expect((await f.request('plugins/fourth/config','PUT',{config:{label:'new'},expectedRevision:1,userId:f.other})).status).toBe(400);
  expect((await f.request('plugins/fourth/config','PUT',{config:{secret:'bad'},expectedRevision:1})).status).toBe(400);
  expect((await f.request('plugins/fourth/config','PUT',{config:{},expectedRevision:1})).status).toBe(200);
  expect(f.store.installations().get(f.user,'fourth').config).toEqual({});
  expect((await f.request('plugins/fourth/config','PUT',{config:{},expectedRevision:1})).status).toBe(409);
});
test('generic auth resumes one owned session, enforces step CAS and retains exact removed metadata',async()=>{
  const f=await fixture();expect((await f.request('plugins/fourth/auth','POST',{})).status).toBe(409);await install(f);
  const s=await start(f);const catalog:any=await (await f.request('plugins')).json();expect(catalog.find((x:any)=>x.id==='fourth').activeAuthSessionId).toBe(s.sessionId);expect(JSON.stringify(catalog)).not.toContain('https://example.com');
  expect((await f.request(`plugin-auth-sessions/${s.sessionId}`)).status).toBe(200);
  f.setUser(f.other);expect((await f.request(`plugin-auth-sessions/${s.sessionId}`)).status).toBe(404);expect((await f.request(`plugin-auth-sessions/${s.sessionId}`,'DELETE')).status).toBe(404);f.setUser(f.user);
  expect((await f.request(`plugin-auth-sessions/${s.sessionId}/input`,'POST',{stepId:s.step!.id,expectedRevision:s.step!.revision+1,value:'answer'})).status).toBe(409);
  expect((await f.request(`plugin-auth-sessions/${s.sessionId}/input`,'POST',{stepId:s.step!.id,expectedRevision:s.step!.revision,value:'answer'})).status).toBe(200);
  for(let i=0;i<100&&f.host.session(f.user,s.sessionId).status!=='connected';i++)await Bun.sleep(5);
  await f.add('fourth','2.0.0',true);await install(f,false,1);f.registry.remove('fourth',2);
  const item=(await f.service.catalog(f.user)).find(x=>x.id==='fourth')!;expect(item.display.name).toBe('fourth 1.0.0');expect(item.availability.global).toBe('removed');expect(item.account?.state).toBe('connected');expect(item.activeAuthSessionId).toBeNull();
  expect((await f.request('plugins/fourth/check','POST',{})).status).toBe(200);expect((await f.request('plugins/fourth/account','DELETE')).status).toBe(200);expect((await install(f,true,2)).status).toBe(503);
});
test('PersonalHttp preserves cookie, Origin, marker and post-effect guards on plugin routes',async()=>{
  const f=await fixture();expect((await f.request('plugins','GET',undefined,{authorization:''})).status).toBe(401);
  expect((await f.request('plugins/fourth/auth','POST',{}, {origin:'https://evil.example'})).status).toBe(403);
  expect((await f.request('plugins/fourth/auth','POST',{}, {'x-voxloom-account-id':f.other})).status).toBe(409);
  const original=f.service.catalog.bind(f.service);f.service.catalog=async user=>{const result=await original(user);f.setUser(f.other);return result;};
  expect((await f.request('plugins')).status).toBe(409);
  f.setUser(null);expect((await f.request('plugins')).status).toBe(401);
});
test('DTO rejects overflows, duplicates, unsafe URLs, private fields and mismatched parent IDs',async()=>{
  const f=await fixture();const {pluginCatalogSchema,pluginAuthSessionSchema}=await import('../src/accounts/personal-tools/plugin-http-contract.ts');
  const item=(await f.service.catalog(f.user))[0]!;
  const valid=structuredClone(item);valid.configFields=[{key:'mode',label:'Mode',required:false,type:'select',options:[{value:'one',label:'One'}],default:'one'}];expect(pluginCatalogSchema.safeParse([valid]).success).toBe(true);
  for(const change of [
    (v:any)=>{v.installation.userId=f.user;},(v:any)=>{v.installation.pluginId='fourth';},
    (v:any)=>{v.installation.revision=Number.MAX_SAFE_INTEGER+1;},(v:any)=>{v.display.name='x'.repeat(4097);},
    (v:any)=>{v.availability.execution={supported:false,reason:'/private/path'};},(v:any)=>{v.availability.dependencies={ready:true,reason:'unavailable'};},
    (v:any)=>{v.configFields[0].options.push({value:'one',label:'Duplicate'});},(v:any)=>{v.configFields[0].default='missing';},
    (v:any)=>{v.configFields[0].options=[];},(v:any)=>{v.configFields[0].options=Array.from({length:257},(_,i)=>({value:String(i),label:'Option'}));},
    (v:any)=>{v.configFields=Array.from({length:65},(_,i)=>({key:`key${i}`,label:'Field',type:'text',required:false}));},
    (v:any)=>{v.installation.config=Object.fromEntries(Array.from({length:65},(_,i)=>[`key${i}`,true]));},
    (v:any)=>{v.authKinds=['device_code','device_code'];},(v:any)=>{v.configFields[0].type='secret';},
  ]){const value=structuredClone(valid);change(value);expect(pluginCatalogSchema.safeParse([value]).success).toBe(false);}
  expect(pluginCatalogSchema.safeParse([item,item]).success).toBe(false);
  expect(pluginCatalogSchema.safeParse(Array.from({length:257},(_,i)=>({...item,id:`plugin-${i}`,installation:{...item.installation,pluginId:`plugin-${i}`}}))).success).toBe(false);
  await install(f);const s=await start(f);expect(pluginAuthSessionSchema.safeParse(s).success).toBe(true);
  for(const url of ['http://example.com/auth','https://user:password@example.com/auth','https://example.com/\nsecret'])expect(pluginAuthSessionSchema.safeParse({...s,step:{...s.step,authorizationUrl:url}}).success).toBe(false);
});
test('cancelled or expired session reads never restart authentication',async()=>{
  const f=await fixture();await install(f);const s=await start(f);
  expect((await f.request(`plugin-auth-sessions/${s.sessionId}`,'DELETE')).status).toBe(204);
  expect(((await (await f.request(`plugin-auth-sessions/${s.sessionId}`)).json()) as any).status).toBe('cancelled');
  for(let i=0;i<2;i++)expect((await f.service.catalog(f.user)).find(x=>x.id==='fourth')!.activeAuthSessionId).toBeNull();
  const next=await start(f);f.store.readAuthSession(f.user,next.sessionId,Date.now()+1_000_000);
  expect(((await (await f.request(`plugin-auth-sessions/${next.sessionId}`)).json()) as any).status).toBe('expired');
  expect((await f.service.catalog(f.user)).find(x=>x.id==='fourth')!.activeAuthSessionId).toBeNull();
});
test('body completion fences a switched owner before mutation and post-effect fencing preserves one committed result',async()=>{
  const f=await fixture();let controller!:ReadableStreamDefaultController<Uint8Array>;
  const stream=new ReadableStream<Uint8Array>({start(value){controller=value;}});
  const pending=f.http.handle(new Request('https://console.example/api/auth/v1/plugins/fourth/installation',{method:'PUT',headers:{origin:'https://console.example','x-voxloom-account-id':f.user,'content-type':'application/json'},body:stream,duplex:'half'} as RequestInit));
  f.setUser(f.other);controller.enqueue(new TextEncoder().encode(JSON.stringify({installed:true,expectedRevision:0,idempotencyKey:randomUUID()})));controller.close();
  expect((await pending)!.status).toBe(409);expect(f.store.installations().get(f.user,'fourth').revision).toBe(0);
  f.setUser(f.user);const original=f.service.setInstalled.bind(f.service);f.service.setInstalled=async(...args)=>{const value=await original(...args);f.setUser(f.other);return value;};
  const result=await install(f);expect(result.status).toBe(409);expect(result.headers.get('cache-control')).toBe('no-store');expect(f.store.installations().get(f.user,'fourth').revision).toBe(1);
});
test('documents-only and disabled availability remain separate from injected executor support',async()=>{
  const f=await fixture();await f.registry.admitDocuments(f.pkg.ref,1);await install(f);
  const item=(await f.service.catalog(f.user)).find(x=>x.id==='fourth')!;expect(item.availability).toEqual({global:'documents_only',dependencies:{ready:true,reason:null},execution:{supported:false,reason:'protocol_unsupported'}});
  expect((await f.request('plugins/fourth/auth','POST',{})).status).toBe(503);
  f.registry.disable('fourth',2);expect((await f.service.catalog(f.user)).find(x=>x.id==='fourth')!.availability.global).toBe('disabled');
  expect((await f.request('plugins/fourth/installation','PUT',{installed:true,expectedRevision:1,idempotencyKey:randomUUID(),owner:f.other})).status).toBe(400);
  expect((await f.request('plugins?owner=other')).status).toBe(400);expect((await f.request('plugins/INVALID/auth','POST',{})).status).toBe(400);
  expect((await f.request('plugins/unknown/installation','PUT',{installed:false,expectedRevision:0,idempotencyKey:randomUUID()})).status).toBe(404);
});
test('damaged selected assets produce only a safe dependency code without elevating admission',async()=>{
  const f=await fixture();const path=join(f.pkg.root,'auth/adapter.ts');chmodSync(path,0o644);writeFileSync(path,'throw Error("private-package-path")');
  const response=await f.request('plugins');expect(response.status).toBe(200);const items=await response.json() as any[];
  expect(items.find(item=>item.id==='fourth').availability).toEqual({global:'enabled',dependencies:{ready:false,reason:'plugin_dependencies_unavailable'},execution:{supported:false,reason:'protocol_unsupported'}});
  expect(JSON.stringify(items)).not.toContain(f.root);expect(JSON.stringify(items)).not.toContain('private-package-path');
});
test('HTTP rejects malformed output and nonempty DELETE bodies without revealing private details',async()=>{
  const f=await fixture();await install(f);const session=await start(f);
  expect((await f.request(`plugin-auth-sessions/${session.sessionId}`,'DELETE',{})).status).toBe(400);
  expect(f.store.liveAuthSession(f.user,'fourth')?.sessionId).toBe(session.sessionId);
  const original=f.service.catalog.bind(f.service);f.service.catalog=async user=>{const items=await original(user);return [...items,items[0]!];};
  const result=await f.request('plugins');expect(result.status).toBe(503);expect(result.headers.get('cache-control')).toBe('no-store');expect(JSON.stringify(await result.json())).not.toContain(f.root);
  expect((await f.request('plugin-auth-sessions/NOT-UUID')).status).toBe(400);
  expect((await f.request('plugins/fourth/auth','GET')).status).toBe(404);
});

test('catalog preserves legitimate multiline metadata and installed defaults without rewriting the package', async () => {
  const f = await fixture();
  const description = 'First paragraph\nSecond paragraph';
  const defaultText = '  first\nsecond\tcolumn\r\nlast\u0085value  ';
  const pkg = await f.add('multiline', '1.0.0', false, { description, defaultText });
  const response = await f.request('plugins');
  expect(response.status).toBe(200);
  const item = (await response.json() as any[]).find(value => value.id === 'multiline');
  expect(item.display.description).toBe(description);
  expect(item.configFields[0].default).toBe(defaultText);
  const installed = await f.request('plugins/multiline/installation', 'PUT', { installed: true, expectedRevision: 0, idempotencyKey: randomUUID() });
  expect(installed.status).toBe(200);
  expect((await installed.json() as any).installation.config.label).toBe(defaultText);
  const catalog = await f.service.catalog(f.user);
  expect(catalog.find(value => value.id === 'multiline')!.installation.config.label).toBe(defaultText);
  expect(f.store.plugins().version(pkg.ref).pkg.definition.display.description).toBe(description);
  expect(f.store.plugins().active('multiline')?.digest).toBe(pkg.ref.digest);
  const configured = defaultText;
  const update = await f.request('plugins/multiline/config', 'PUT', { config: { label: configured }, expectedRevision: 1 });
  expect(update.status).toBe(200);
  expect((await update.json() as any).installation.config.label).toBe(configured);
  expect((await f.service.catalog(f.user)).find(value => value.id === 'multiline')!.installation.config.label).toBe(configured);
  for (const value of ['\0', '\x01', '\b', '\v', '\f', '\x1f', '\x7f', '\ud800']) {
    const rejected = await f.request('plugins/multiline/config', 'PUT', { config: { label: value }, expectedRevision: 2 });
    expect(rejected.status).toBe(400);
  }
  expect(f.store.installations().get(f.user, 'multiline').config.label).toBe(configured);
});
test('ordinary text keeps manifest semantics and 4096 bounds while identities remain strict', async () => {
  const f = await fixture();
  const { pluginCatalogItemSchema, pluginConfigBodySchema, pluginAccountSchema } = await import('../src/accounts/personal-tools/plugin-http-contract.ts');
  const item = (await f.service.catalog(f.user))[0]!;
  const projected = structuredClone(item);
  projected.display.description = 'line one\nline two';
  projected.configFields = [{ key: 'message', type: 'text', label: 'Message\nlabel', required: false, default: '  first\nsecond  ' }];
  projected.installation.config = { message: '  first\nsecond  ' };
  expect(pluginCatalogItemSchema.parse(projected)).toEqual(projected);
  expect(pluginConfigBodySchema.safeParse({ config: { message: 'x'.repeat(4096) }, expectedRevision: 0 }).success).toBe(true);
  for (const value of ['x'.repeat(4097), 7, null, []]) {
    expect(pluginConfigBodySchema.safeParse({ config: { message: value }, expectedRevision: 0 }).success).toBe(false);
    expect(pluginCatalogItemSchema.safeParse({ ...projected, configFields: [{ ...projected.configFields[0], default: value }] }).success).toBe(false);
  }
  for (const description of ['', '  \n  ', 'x'.repeat(4097), false])
    expect(pluginCatalogItemSchema.safeParse({ ...projected, display: { ...projected.display, description } }).success).toBe(false);
  const account = { provider: 'fourth', generation: 1, state: 'connected', identity: { subjectId: 'fixture', displayName: 'First\nSecond', organizationId: null }, checkedAt: 1, capabilities: [] };
  expect(pluginAccountSchema.safeParse(account).success).toBe(false);
});

test("DWS additional authorization uses the selected owner only, returns an independent session and keeps the legacy account",async()=>{
  const f=await fixture();await f.add('dws','2.0.0',true);
  expect((await f.request('plugins/dws/connections','POST',{})).status).toBe(409);
  expect((await f.request('plugins/dws/installation','PUT',{installed:true,expectedRevision:0,idempotencyKey:randomUUID()})).status).toBe(200);
  const first=f.store.claimProvider(f.user,'dws','auth'),candidate=f.store.beginCandidate(first,'first');
  f.store.activateCandidate(first,'first',candidate.generation,{displayName:'甲',subjectId:'one',organizationId:'org-A'},[]);f.store.releaseClaim(first);
  const response=await f.request('plugins/dws/connections','POST',{});expect(response.status).toBe(201);
  const session:any=await response.json();
  const same:any=await (await f.request('plugins/dws/connections','POST',{})).json();expect(same.sessionId).toBe(session.sessionId);
  expect(session.pluginId).toMatch(/^dws-[a-f0-9-]{36}$/);
  for(let i=0;i<100&&!f.host.session(f.user,session.sessionId).step;i++)await Bun.sleep(5);
  const step=f.host.session(f.user,session.sessionId).step!;
  expect((await f.service.catalog(f.user)).find(x=>x.id===session.pluginId)?.activeAuthSessionId).toBe(session.sessionId);
  f.setUser(f.other);expect((await f.request('plugin-auth-sessions/'+session.sessionId)).status).toBe(404);
  expect((await f.service.catalog(f.other)).some(x=>x.id===session.pluginId)).toBe(false);f.setUser(f.user);
  const finish=await f.request('plugin-auth-sessions/'+session.sessionId+'/input','POST',{stepId:step.id,expectedRevision:step.revision,value:'answer'});expect(finish.status).toBe(200);
  for(let i=0;i<100&&f.host.session(f.user,session.sessionId).status!=='connected';i++)await Bun.sleep(5);
  expect(f.host.session(f.user,session.sessionId).status).toBe('connected');
  expect(f.store.accounts(f.user).find(a=>a.provider===session.pluginId)?.identity?.subjectId).toBe('fixture');
  expect((await f.request('plugins/'+session.pluginId+'/account','DELETE')).status).toBe(200);
  expect(f.store.currentBinding(f.user,'dws',candidate.generation).identity?.subjectId).toBe('one');
});


test("concurrent enrollment shares one device attempt and global DWS uninstall fences every slot",async()=>{
  const f=await fixture();await f.add("dws","2.0.0",true);
  const toggle=(installed:boolean,expectedRevision:number)=>f.service.setInstalled(f.user,"dws",{installed,expectedRevision,idempotencyKey:randomUUID()});
  await toggle(true,0);
  const c=f.store.claimProvider(f.user,"dws","auth"),a=f.store.beginCandidate(c,"primary");
  f.store.activateCandidate(c,"primary",a.generation,{subjectId:"old",displayName:"Old",organizationId:"org"},[]);f.store.releaseClaim(c);
  const [first,second]=await Promise.all([f.service.authorizeDwsConnection(f.user),f.service.authorizeDwsConnection(f.user)]);
  expect(second.sessionId).toBe(first.sessionId);expect(f.store.accounts(f.user).filter(x=>x.provider.startsWith("dws-"))).toHaveLength(1);
  expect(()=>f.store.reserveAuthSession(f.user,"dws-"+randomUUID(),1000)).toThrow();
  await toggle(false,1);expect(f.grantEvents).toEqual(["begin dws","begin "+first.pluginId,"end "+first.pluginId,"end dws"]);
  expect(f.store.readAuthSession(f.user,first.sessionId).status).toBe("cancelled");
  expect(()=>f.store.reserveAuthSession(f.user,first.pluginId,1000)).toThrow();
  for(let i=0;i<150&&f.store.hasUnreleasedProviderClaim(f.user,first.pluginId);i++)await Bun.sleep(5);
  expect(f.store.hasUnreleasedProviderClaim(f.user,first.pluginId)).toBe(false);
  await toggle(true,2);expect(f.store.currentBinding(f.user,"dws",a.generation).identity?.subjectId).toBe("old");
  const next=await f.service.authorizeDwsConnection(f.user);expect(next.pluginId).toBe(first.pluginId);expect(next.sessionId).not.toBe(first.sessionId);
  await f.service.cancelAuth(f.user,next.sessionId);
});
