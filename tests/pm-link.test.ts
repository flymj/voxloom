import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { startCloudRelay } from "../src/p2p/cloud-run.ts"
import { jobs, settle } from "../sdk/pm-link/execution.ts"
import { PmEngine } from "../sdk/pm-link/engine.ts"
import { createPmDesktop } from "../sdk/pm-link/desktop.ts"
import { initialNetwork, OFFICIAL, OFFICIAL_READINESS, OFFICIAL_PROBE_INTERVAL_MS, officialReady, validateNetwork, type ReadinessFetch } from "../sdk/pm-link/policy.ts"
import type { P2pRelayClient, P2pRelayClientOptions } from "../src/p2p/relay-client.ts"
import { inbound, base } from "../sdk/pm-link/protocol.ts"
import type { Command, Role } from "../sdk/pm-link/contracts.ts"

const cleanup: Array<() => unknown> = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })
function folder() {
  const home = mkdtempSync(join(tmpdir(),"pm-fixture-"))
  cleanup.push(() => rmSync(home,{recursive:true,force:true}))
  return home
}
const route = (role: Role, session = "pm") => role === "flybots" ? "flybots:inbox" : JSON.stringify({namespace:"test",workspace:"/synthetic/project",session})
function device(role: Role, home = folder()) {
  const engine = new PmEngine({home,role,readinessFetch: async () => new Response(null,{status:403})})
  cleanup.push(() => engine.close())
  return engine
}
test("official readiness is anonymous, fixed-origin, strict and rejects redirects or unexpected bodies", async () => {
  const seen: Array<[string, RequestInit | undefined]> = []
  const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status,headers:{"content-type":"application/json"}})
  const fetcher: ReadinessFetch = async (input, init) => { seen.push([String(input),init]); return response(OFFICIAL_READINESS) }
  expect(await officialReady(fetcher)).toBe(true)
  expect(seen[0]![0]).toBe("https://voxloom.cloud.run/relay/v1/readiness")
  expect(seen[0]![1]).toMatchObject({method:"GET",redirect:"error",credentials:"omit",headers:{"cache-control":"no-store"}})
  for (const value of [null, {}, {ready:true,protocol:"other",admission:"signed-members.v1"}, {...OFFICIAL_READINESS, url:"https://evil.example"}]) {
    expect(await officialReady(async () => response(value))).toBe(false)
  }
  expect(await officialReady(async () => new Response("hello"))).toBe(false)
  expect(await officialReady(async () => response(OFFICIAL_READINESS,403))).toBe(false)
  expect(await officialReady(async () => { throw new Error("redirect") })).toBe(false)
  expect(await officialReady(async () => new Response("x".repeat(4097),{headers:{"content-type":"application/json"}}))).toBe(false)
})

test("official probes require intent, are rate limited, and never override off or a custom relay", async () => {
  let now = 1_000_000, probes = 0, released = false
  const started: string[] = []
  const e = new PmEngine({home:folder(),role:"aerie",now:()=>now,
    readinessFetch: async () => { probes++; return released ? Response.json(OFFICIAL_READINESS) : new Response(null,{status:403}) },
    clientFactory: (options: P2pRelayClientOptions) => {
      started.push(options.relayUrl)
      return {connected:false,start(){},close(){}} as unknown as P2pRelayClient
    },
  })
  cleanup.push(() => e.close())
  await e.sync()
  expect(probes).toBe(0)
  await exportFrom(e)
  expect(probes).toBe(1)
  await e.sync()
  expect(probes).toBe(1)
  released = true
  now += OFFICIAL_PROBE_INTERVAL_MS
  await e.sync()
  expect(probes).toBe(2)
  expect(started).toEqual([OFFICIAL])
  await e.call({op:"configure",network:{mode:"off"}})
  await e.sync()
  expect(probes).toBe(2)
  await e.call({op:"configure",network:{mode:"custom",url:"https://custom.example",certPin:"ab".repeat(32)}})
  expect(started).toEqual([OFFICIAL,"https://custom.example"])
  expect(e.ledger.get("network")).toEqual({mode:"custom",url:"https://custom.example",certPin:"ab".repeat(32)})
  await e.call({op:"configure",network:{mode:"official"}})
  expect(probes).toBe(3)
  expect(started).toEqual([OFFICIAL,"https://custom.example",OFFICIAL])
})

test("switching off while a readiness request is pending cannot start the official relay", async () => {
  let release!: (response: Response) => void
  let starts = 0
  const e = new PmEngine({home:folder(),role:"aerie", readinessFetch: () => new Promise(resolve => { release = resolve }),
    clientFactory: () => { starts++; return {connected:false,start(){},close(){}} as unknown as P2pRelayClient }})
  cleanup.push(() => e.close())
  const attempt = e.call({op:"configure",network:{mode:"official"}})
  await Bun.sleep(0)
  const off = e.call({op:"configure",network:{mode:"off"}})
  release(Response.json(OFFICIAL_READINESS))
  await Promise.all([attempt,off])
  expect(starts).toBe(0)
  expect(e.snapshot().network).toEqual({mode:"off"})
})

test("a pending imported contact triggers probing and explicit official selection survives restart", async () => {
  const owner = device("aerie"), home = folder()
  const { invite } = await exportFrom(owner)
  let probes = 0
  const options = {home,role:"flybots" as const,readinessFetch: async () => { probes++; return new Response(null,{status:403}) }}
  let client = new PmEngine(options)
  await client.call({op:"import",invite:invite!})
  expect(probes).toBe(1)
  await client.call({op:"configure",network:{mode:"official"}})
  expect(probes).toBe(2)
  client.close()
  client = new PmEngine(options)
  cleanup.push(() => client.close())
  await client.sync()
  expect(probes).toBe(3)
  expect(client.snapshot().network).toEqual({mode:"official"})
})
function publicInfo(engine: PmEngine) {
  const {engineId,publicKey} = engine.snapshot()
  return {engineId,publicKey}
}
async function network(...devices: PmEngine[]) {
  const members = devices.map(publicInfo)
  const relay = startCloudRelay({host:"127.0.0.1",port:0,members})
  cleanup.push(() => relay.close())
  await Promise.all(devices.map(async d => {
    await d.call({op:"configure",network:{mode:"custom",url:relay.origin}})
    await d.ready()
  }))
  return relay
}
const exportFrom = (d: PmEngine) => d.call({op:"export",name:"Lab PM",route:route(d.ledger.role)})
async function pair(owner: PmEngine, sender: PmEngine) {
  const {invite} = await exportFrom(owner)
  expect(invite).toBeTruthy()
  const info = await sender.call({op:"import",invite:invite!})
  const contactId = info.contacts[0]!.id
  expect(owner.snapshot().contacts[0]?.state).toBe("pending")
  await expect(sender.call({op:"send",contactId,messageId:"m0",text:"unapproved"})).rejects.toThrow("not_authorized")
  await owner.call({op:"grant",contactId,route:route(owner.ledger.role)})
  await sender.sync()
  expect(sender.snapshot().contacts[0]!.state).toBe("active")
  return contactId
}
test("network selection never falls through to official or strips a pin", () => {
  expect(OFFICIAL).toBe("https://voxloom.cloud.run")
  expect(initialNetwork()).toEqual({mode:"official"})
  expect(initialNetwork({enabled:false,url:"https://my.example"})).toEqual({mode:"off"})
  expect(initialNetwork({enabled:true,url:"https://my.example",certPin:"bad"})).toEqual({mode:"off"})
  expect(initialNetwork({enabled:true,url:"https://my.example",certPin:"ab".repeat(32)})).toEqual({mode:"custom",url:"https://my.example",certPin:"ab".repeat(32)})
  expect(() => validateNetwork({mode:"custom",url:OFFICIAL})).toThrow()
  expect(device("aerie").snapshot().connection).toBe("unreleased")
})

for (const [from,to] of [["aerie","flybots"],["flybots","aerie"],["aerie","aerie"]] as const) {
  test(from + " -> " + to + " over real WS + encrypted tunnels, manual approval and exact recovery",async () => {
    const a = device(from)
    const b = device(to)
    const ownerRoute = route(to)
    await network(a,b)
    const contactId = await pair(b,a)
    const send = {op:"send",contactId,messageId:"original-1",text:"Synthetic request"} as const
    const started = await a.call(send)
    const t = started.tasks[0]!
    expect(t.state).toBe("submitted")
    expect(b.snapshot().tasks[0]?.id).toBe(t.id)
    expect(b.snapshot().tasks[0]?.messages[0]?.messageId).toBe("original-1")
    await a.call(send)
    await expect(a.call({...send,text:"changed"})).rejects.toThrow("message_conflict")
    expect(b.snapshot().tasks).toHaveLength(1)
    const accept = {op:"decide",taskId:t.id,route:ownerRoute,action:"accept",revision:1} as const
    await expect(b.call({...accept,route:ownerRoute+"x"})).rejects.toThrow()
    await b.call(accept)
    await expect(b.call(accept)).rejects.toThrow("stale_decision")
    await b.call({...accept,action:"progress",revision:2,text:"In progress"})
    await b.call({...accept,action:"question",revision:3,text:"Which version?"})
    await a.sync()
    expect(a.snapshot().tasks[0]?.state).toBe("input")
    const answer = {...send,taskId:t.id,messageId:"follow-up",text:"v2"}
    await a.call(answer)
    await a.call(answer)
    expect(b.snapshot().tasks[0]?.revision).toBe(5)
    a.close()
    await b.call({...accept,action:"complete",revision:5,text:"v2 complete"})
    const bInfo = publicInfo(b)
    const bHome = b.ledger.home
    b.close()
    const restored = device(to,bHome)
    expect(publicInfo(restored)).toEqual(bInfo)
    expect(statSync(join(bHome,"instance-key")).mode & 0o777).toBe(0o600)
    const reconnect = device(from,a.ledger.home)
    await Promise.all([reconnect.ready(),restored.ready()])
    await reconnect.sync()
    const done = reconnect.snapshot().tasks[0]!
    expect([done.state,done.id,done.contextId]).toEqual(["completed",t.id,t.contextId])
    expect(done.messages.map(m=>m.text)).toEqual(["Synthetic request","In progress","Which version?","v2","v2 complete"])
    expect(JSON.stringify(done)).not.toContain("/synthetic/")
    await reconnect.call(send)
    expect(restored.snapshot().tasks).toHaveLength(1)
    await restored.call({op:"revoke",contactId,route:ownerRoute})
    await reconnect.sync()
    expect(reconnect.snapshot().contacts[0]?.state).toBe("revoked")
    await expect(reconnect.call(send)).rejects.toThrow("not_authorized")
  })
}

test("dropped response and simultaneous replay produce one receipt, wrong principal cannot read task",async () => {
  const a = device("aerie"), b = device("aerie"), c = device("flybots")
  await network(a,b,c)
  const contactId = await pair(b,a)
  const invoke = (peer: PmEngine,method: string,params: object) => inbound(b.ledger,new Request("https://p2p.local" + base + b.ledger.agentId,{
    method:"POST",headers:{"content-type":"application/json","a2a-version":"1.0"},
    body:JSON.stringify({op:"rpc",contactId,rpc:{jsonrpc:"2.0",id:crypto.randomUUID(),method,params}})
  }),publicInfo(peer))
  const message = {messageId:"lost",contextId:"original",role:"ROLE_USER",parts:[{text:"request"}]}
  const responses = await Promise.all([invoke(a,"SendMessage",{message}),invoke(a,"SendMessage",{message})])
  expect(responses.map(r=>r.status)).toEqual([200,200])
  expect(b.snapshot().tasks).toHaveLength(1)
  const id = b.snapshot().tasks[0]!.id
  expect((await invoke(a,"SendMessage",{message:{...message,contextId:"other"}})).status).toBe(409)
  expect((await invoke(c,"GetTask",{id})).status).toBe(403)
  expect((await invoke(a,"Approve",{id})).status).toBe(400)
  expect((await invoke(a,"SendMessage",{message:{...message,role:"host_user"}})).status).toBe(400)
  expect((await invoke(a,"SendMessage",{message:{...message,workspace:"/tmp"}})).status).toBe(400)
  expect(b.snapshot().tasks[0]?.state).toBe("submitted")
  await b.call({op:"disable"})
  expect((await invoke(a,"GetTask",{id})).status).toBe(403)
  expect(b.snapshot().tasks[0]?.state).toBe("cancelled")
})

test("offline outbox, cancel before delivery, network change, terminal refusal",async () => {
  const a = device("flybots"), b = device("aerie")
  await network(a,b)
  const contactId = await pair(b,a)
  await a.call({op:"configure",network:{mode:"off"}})
  const send = {op:"send",contactId,messageId:"one",text:"synthetic"} as const
  const queued = await a.call(send)
  expect(queued.tasks[0]!.state).toBe("queued")
  await a.call({op:"cancel",taskId:queued.tasks[0]!.id})
  await a.call({...send,messageId:"two"})
  expect(b.snapshot().tasks).toHaveLength(0)
  await network(a,b)
  await a.sync()
  expect(b.snapshot().tasks).toHaveLength(1)
  const accepted = b.snapshot().tasks[0]!
  expect(accepted.messages[0]!.messageId).toBe("two")
  await b.call({op:"decide",taskId:accepted.id,action:"decline",revision:1,route:route("aerie")})
  await a.sync()
  expect(a.snapshot().tasks.map(t=>t.state).sort()).toEqual(["cancelled","rejected"])
  expect((await exportFrom(b)).binding?.agentId).toBe(b.ledger.agentId)
  await expect(b.call({op:"export",name:"new",route:route("aerie","other")})).rejects.toThrow("route_mismatch")
})

test("two real helper processes restore Mac state through the Node stdio bridge",async () => {
  let clipboardText = "", qr = "", spawns = 0
  const clipboard = { readText: () => clipboardText, writeText: (text:string) => {clipboardText=text} }
  const open = (role:Role,home:string) => {
    const compiled = process.env.PM_TEST_COMPILED === "1"
    const resources = join(import.meta.dir,role === "aerie" ? "../../aerie/aerie-desktop/build/native" : "../../flybots/.package")
    const adapter = createPmDesktop({role,home,clipboard,beforeSpawn:()=>{spawns++},showInvitationQr:png=>{qr=png},resources,packaged:compiled,helperPath:join(import.meta.dir,"../sdk/pm-link/helper.ts")})
    cleanup.push(()=>adapter.close())
    return adapter
  }
  const home = folder()
  const a = open("aerie",home), b = open("flybots",folder())
  const status:Command = {op:"status"}
  const members = []
  for (const app of [a,b]) {
    const safe = await app.call({op:"copyIdentity"})
    expect(safe).not.toHaveProperty("engineId")
    expect(safe).not.toHaveProperty("publicKey")
    members.push(JSON.parse(clipboardText))
  }
  expect(spawns).toBe(2)
  const relay = startCloudRelay({members,port:0,host:"127.0.0.1"})
  cleanup.push(()=>relay.close())
  for (const adapter of [a,b]) {
    await adapter.call({op:"configure",network:{mode:"custom",url:relay.origin}})
    for (let i=0; i<60 && (await adapter.call(status)).connection!=="online"; i++) await Bun.sleep(20)
    expect((await adapter.call(status)).connection).toBe("online")
  }
  const result = await a.call({op:"export",name:"Lab",route:route("aerie")})
  expect(result).not.toHaveProperty("invite")
  expect(result.network).toEqual({mode:"custom"})
  expect(qr.startsWith("data:image/png;base64,")).toBe(true)
  const pending = await b.call({op:"import"})
  const contactId = pending.contacts[0]!.id
  await a.call({op:"grant",contactId,route:route("aerie")})
  await b.call({op:"sync"})
  await b.call({op:"send",contactId,messageId:"a",text:"hello"})
  const task = (await a.call(status)).tasks[0]!
  a.close()
  const returnA = open("aerie",home)
  expect((await returnA.call(status)).tasks[0]?.id).toBe(task.id)
  const decide = {op:"decide",route:route("aerie"),taskId:task.id} as const
  await returnA.call({...decide,revision:1,action:"accept"})
  await returnA.call({...decide,revision:2,action:"complete",text:"confirmed"})
  for (let i=0; i<60 && (await b.call({op:"sync"})).tasks[0]?.state!=="completed";i++) await Bun.sleep(20)
  expect((await b.call(status)).tasks[0]?.messages.at(-1)?.text).toBe("confirmed")
},10000)

test("an invitation binds one device and a new binding never inherits old tasks",async () => {
  const owner = device("aerie"), caller = device("flybots"), other = device("aerie")
  await network(owner,caller,other)
  const invite = (await exportFrom(owner)).invite!
  const first = (await caller.call({op:"import",invite})).contacts[0]!
  const second = (await other.call({op:"import",invite})).contacts[0]!
  expect(second.state).toBe("revoked")
  expect(owner.snapshot().contacts).toHaveLength(1)
  await owner.call({op:"grant",route:route("aerie"),contactId:first.id})
  await caller.sync()
  await caller.call({op:"send",messageId:"scope",contactId:first.id,text:"Project one"})
  const old = owner.snapshot()
  expect(old.tasks[0]?.state).toBe("submitted")
  await owner.call({op:"disable"})
  const next = await owner.call({op:"export",route:route("aerie","new"),name:"New project"})
  expect(next.binding?.agentId).toBe(old.binding?.agentId)
  expect(next.tasks).toHaveLength(0)
  await caller.sync()
  expect(caller.snapshot().contacts[0]?.state).toBe("revoked")
})

test("unused invitations rotate and expired requests cannot be granted offline",async () => {
  const owner = device("aerie"), caller = device("flybots")
  await network(owner,caller)
  const original = (await exportFrom(owner)).invite!
  const current = (await exportFrom(owner)).invite!
  expect((await caller.call({op:"import",invite:original})).contacts[0]?.state).toBe("revoked")
  await caller.call({op:"import",invite:current})
  const request = owner.ledger.all("links")[0]!
  expect(request.state).toBe("pending")
  await owner.call({op:"configure",network:{mode:"off"}})
  owner.ledger.put("links",{...request,expires:Date.now()-1},request.id)
  await expect(owner.call({op:"grant",contactId:request.id,route:route("aerie")})).rejects.toThrow("invite_expired")
  await owner.sync()
  expect(owner.snapshot().contacts[0]?.state).toBe("revoked")
})

test("pending replies and cancellation survive a restart without inventing remote messages",async () => {
  const owner = device("aerie"), caller = device("flybots")
  await network(owner,caller)
  const contactId = await pair(owner,caller)
  const {tasks} = await caller.call({op:"send",contactId,messageId:"request",text:"Check"})
  const taskId = tasks[0]!.id
  const decide = {op:"decide",route:route("aerie"),taskId} as const
  await owner.call({...decide,revision:1,action:"accept"})
  await owner.call({...decide,revision:2,action:"question",text:"Which?"})
  await caller.sync()
  await caller.call({op:"configure",network:{mode:"off"}})
  const reply = await caller.call({op:"send",contactId,taskId,messageId:"reply",text:"Not delivered"})
  expect(reply.tasks[0]!.delivery).toBe("pending")
  expect((await caller.call({op:"cancel",taskId})).tasks[0]!.delivery).toBe("cancelling")
  caller.close()
  const back = device("flybots",caller.ledger.home)
  expect(back.snapshot().network.mode).toBe("off")
  await network(owner,back)
  await back.sync()
  expect(back.snapshot().tasks[0]?.state).toBe("cancelled")
  expect(back.snapshot().tasks[0]?.messages).toEqual(owner.snapshot().tasks[0]?.messages)
  expect(owner.snapshot().tasks[0]?.messages).toHaveLength(2)
})

for (const from of ["flybots","aerie"] as const) {
  test(from + " directs a granted PM; only new tasks run and no local handles leave the owner",async () => {
    const owner = device("aerie"), caller = device(from)
    await network(owner,caller)
    const contactId = await pair(owner,caller)
    const send = {op:"send",contactId,messageId:"new-request",text:"Fix and test"} as const
    await caller.call({...send,messageId:"old"})
    expect(jobs(owner.ledger)).toHaveLength(0)
    const grant = {op:"authorize",contactId,route:route("aerie"),ceiling:"full_access",fingerprint:caller.snapshot().fingerprint} as const
    await expect(owner.call({...grant,route:route("aerie","other")})).rejects.toThrow("route_mismatch")
    await expect(owner.call({...grant,fingerprint:"wrong"})).rejects.toThrow("not_authorized")
    await owner.call(grant)
    expect(jobs(owner.ledger)).toHaveLength(0)
    await expect(owner.call(grant)).rejects.toThrow("not_authorized")
    await caller.call(send)
    await caller.call(send)
    const [job] = jobs(owner.ledger)
    expect(jobs(owner.ledger)).toHaveLength(1)
    expect(job).toMatchObject({contactId,route:grant.route,ceiling:"full_access",messageId:send.messageId,cancel:false})
    const id = job!.taskId
    await expect(owner.call({op:"decide",route:grant.route,taskId:id,action:"complete",revision:1,text:"fake"})).rejects.toThrow("pm_managed")
    const update = {state:"approval",sessionId:"private-runtime-session",runId:"private-run",text:"private tool output"} as const
    settle(owner.ledger,id,update)
    settle(owner.ledger,id,update)
    await caller.sync()
    const pending = caller.snapshot().tasks[0]!
    expect(pending.id).toBe(id)
    expect(pending.messages).toHaveLength(2)
    expect(pending.messages.at(-1)?.text).toContain("tool approval")
    expect(JSON.stringify(pending)).not.toContain("private")
    owner.close()
    const back = device("aerie",owner.ledger.home)
    await back.ready()
    expect(jobs(back.ledger)).toEqual([job!])
    settle(back.ledger,id,{...update,state:"completed",text:"Done. Bearer synthetic-token"})
    settle(back.ledger,id,{...update,state:"completed",text:"duplicate"})
    await caller.sync()
    expect(jobs(back.ledger)).toHaveLength(0)
    const final = caller.snapshot().tasks[0]!
    expect(final).toMatchObject({id,contextId:job!.contextId,state:"completed"})
    expect(final.messages.at(-1)?.text).toBe("Done. Bearer [redacted]")
    expect(final.messages[0]?.messageId).toBe(send.messageId)
    expect(JSON.stringify(final)).not.toContain("private")
    expect(back.snapshot().tasks[1]?.state).toBe("submitted")
  })
}

for (const op of ["stop","cancel","revoke","disable"] as const) {
  test(op + " reconciles cancellation and drops an in-flight answer",async () => {
    const owner = device("aerie"), caller = device("flybots")
    await network(owner,caller)
    const contactId = await pair(owner,caller)
    const bound = route("aerie")
    await owner.call({op:"authorize",contactId,route:bound,ceiling:"request_approval",fingerprint:caller.snapshot().fingerprint})
    await caller.call({op:"send",contactId,messageId:"go",text:"Run"})
    const job = jobs(owner.ledger)[0]!
    const taskId = job.taskId
    if (op === "cancel") await caller.call({op,taskId})
    else if (op === "revoke") await owner.call({op,route:bound,contactId})
    else if (op === "stop") await owner.call({op,route:bound,taskId,revision:1})
    else await owner.call({op})
    expect(jobs(owner.ledger)).toEqual([{...job,cancel:true}])
    settle(owner.ledger,taskId,{state:"completed",text:"late answer"})
    expect(jobs(owner.ledger)).toHaveLength(1)
    settle(owner.ledger,taskId,{state:"cancelled"})
    expect(jobs(owner.ledger)).toHaveLength(0)
    expect(owner.snapshot().tasks[0]?.state).toBe("cancelled")
    expect(JSON.stringify(owner.snapshot())).not.toContain("late answer")
  })
}
