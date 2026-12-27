// Optional cross-repository check on macOS. No registration or production network calls.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { Readable } from "node:stream"
import assert from "node:assert/strict"
import { PmEngine } from "../sdk/pm-link/engine.ts"
import { startCloudRelay } from "../src/p2p/cloud-run.ts"

const dir = mkdtempSync(join(tmpdir(), "pm-interop-"))
const ios = resolve(process.argv[2] ?? "../flybots/ios")
const bin = join(dir, "client")
const owner = new PmEngine({role:"aerie",home:dir})
let relay: ReturnType<typeof startCloudRelay> | undefined
let child: ReturnType<typeof Bun.spawn> | undefined
try {
  const compile = Bun.spawn(["xcrun","swiftc",join(ios,"App/App/PmTransport.swift"),join(ios,"App/App/PmHistory.swift"),
    join(ios,"Tests/PmInterop.swift"),"-o",bin], {stderr:"inherit"})
  assert.equal(await compile.exited,0)
  const swift = Bun.spawn([bin],{stdin:"pipe",stdout:"pipe",stderr:"inherit",cwd:dir,timeout:30000})
  child = swift
  const lines = createInterface({input:Readable.fromWeb(swift.stdout)})[Symbol.asyncIterator]()
  const first = await lines.next()
  assert(!first.done)
  const [engineId,publicKey] = first.value.split(" ")
  assert(engineId && publicKey)
  const pm = owner.snapshot()
  relay = startCloudRelay({members:[{engineId,publicKey},{engineId:pm.engineId,publicKey:pm.publicKey}]})
  await owner.call({op:"configure",network:{mode:"custom",url:relay.origin}})
  await owner.ready()
  const route = JSON.stringify({namespace:"testing",workspace:"/synthetic",session:"pm"})
  const {invite} = await owner.call({op:"export",route,name:"项目 PM / Test"})
  const write = (line:string) => { swift.stdin.write(line+"\n"); swift.stdin.flush() }
  write(relay.origin)
  write(invite!)
  assert.equal((await lines.next()).value,"pending")
  const contactId = owner.snapshot().contacts[0]!.id
  await owner.call({op:"grant",contactId,route})
  write("grant")
  assert.equal((await lines.next()).value,"submitted")
  assert.equal(owner.snapshot().tasks.length,1)
  const taskId = owner.snapshot().tasks[0]!.id
  await owner.call({op:"decide",taskId,route,revision:1,action:"accept"})
  await owner.call({op:"decide",taskId,route,revision:2,action:"complete",text:"Done"})
  write("complete")
  assert.equal((await lines.next()).value,"completed")
  assert.equal(await swift.exited,0)
  console.log("Swift → relay → Aerie PM: paired, encrypted, replayed, completed")
} finally {
  child?.kill()
  owner.close()
  await relay?.close()
  rmSync(dir,{recursive:true,force:true})
}
