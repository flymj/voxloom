import { expect, test } from "bun:test"
import { createHash, X509Certificate } from "node:crypto"
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createEngineIdentity } from "../src/groups/identity.ts"
import { P2pRelayClient } from "../src/p2p/relay-client.ts"

test.each([false,true])("pinned WebSocket: certificate swap=%s", async swap => {
  const dir=mkdtempSync(join(tmpdir(),"pm-pinned-ws-"))
  let server: ChildProcessWithoutNullStreams | undefined, client: P2pRelayClient | undefined
  try {
    const make=(name:string)=>{
      const key=join(dir,name+".key"),cert=join(dir,name+".crt")
      execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=127.0.0.1",
        "-addext","subjectAltName=IP:127.0.0.1","-addext","basicConstraints=critical,CA:FALSE","-keyout",key,"-out",cert],{stdio:"ignore"})
      return {key:readFileSync(key,"utf8"),cert:readFileSync(cert,"utf8")}
    }
    const trusted=make("trusted"), swapped=make("swapped")
    const script=join(dir,"server.cjs")
    writeFileSync(script,`const https=require("node:https"),fs=require("node:fs");
const load=n=>({key:fs.readFileSync(process.argv[2]+"/"+n+".key"),cert:fs.readFileSync(process.argv[2]+"/"+n+".crt")});
const server=https.createServer(load("trusted"));let handshakes=0,upgrades=0,tlsErrors=0;
server.on("secureConnection",()=>{if(++handshakes===1 && process.argv[3]==="swap")server.setSecureContext(load("swapped"))});
server.on("tlsClientError",()=>tlsErrors++);
server.on("upgrade",(_req,socket)=>{upgrades++;socket.destroy()});
server.listen(0,"127.0.0.1",()=>{console.log(JSON.stringify({port:server.address().port}));setTimeout(()=>{console.log(JSON.stringify({handshakes,upgrades,tlsErrors}));server.close()},2200)});`)
    server=spawn("node",[script,dir,swap?"swap":"keep"],{stdio:"pipe"})
    server.stderr.resume()
    const lines=createInterface({input:server.stdout})[Symbol.asyncIterator]()
    const first=await lines.next()
    if(first.done) throw new Error("fixture server failed")
    const port=JSON.parse(first.value).port as number
    const pin=createHash("sha256").update(new X509Certificate(trusted.cert).raw).digest("hex")
    client=new P2pRelayClient({identity:createEngineIdentity(),relayUrl:`https://127.0.0.1:${port}`,
      certPin:pin,trustedLeafPem:trusted.cert,connectTimeoutMs:800})
    client.start()
    await Bun.sleep(1300)
    expect(client.connected).toBe(false)
    client.close();client=undefined
    const last=await lines.next()
    if(last.done) throw new Error("fixture server did not report")
    const {handshakes,upgrades}=JSON.parse(last.value)
    expect(handshakes).toBeGreaterThanOrEqual(1)
    if (swap) expect(upgrades).toBe(0)
    else expect(upgrades).toBeGreaterThanOrEqual(1)
  } finally {
    client?.close()
    server?.kill()
    rmSync(dir,{recursive:true,force:true})
  }
})
