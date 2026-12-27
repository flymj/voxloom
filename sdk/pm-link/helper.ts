import { createInterface } from "node:readline"
import { isAbsolute } from "node:path"
import { jobs, settle } from "./execution.ts"
import QRCode from "qrcode"
import { PmEngine } from "./engine.ts"

// One helper per desktop profile. No listener, arbitrary fetch, local shell or runtime API.
process.umask(0o077)
let engine: PmEngine | undefined
let timer: ReturnType<typeof setInterval> | undefined
function stop() {
  if (timer) clearInterval(timer)
  engine?.close()
  process.exit(0)
}
process.on("SIGTERM",stop)
process.on("SIGINT",stop)
process.stdout.on("error",stop)
const lines = createInterface({ input:process.stdin })
for await (const line of lines) {
  let id: number | undefined
  try {
    if (Buffer.byteLength(line) > 2 * 1024 * 1024) throw new Error("oversize")
    const packet = JSON.parse(line)
    if (!engine) {
      if (!isAbsolute(packet.home)) throw new Error("invalid_profile")
      engine = new PmEngine({home:packet.home,role:packet.role,legacy:packet.legacy})
      timer = setInterval(() => { void engine?.sync().catch(() => {}) },15000)
      continue
    }
    id = packet.id
    if (!Number.isSafeInteger(id)) throw new Error("invalid_request")
    if (packet.op === "jobs" || packet.op === "settle") {
      if (engine.ledger.role !== "aerie") throw new Error("not_authorized")
      if (packet.op === "settle") settle(engine.ledger,packet.taskId,packet.result)
      process.stdout.write(JSON.stringify({ id, jobs: packet.op === "jobs" ? jobs(engine.ledger) : [] }) + "\n")
      continue
    }
    const snapshot = await engine.call(packet.command)
    const qr = snapshot.invite ? await QRCode.toDataURL(snapshot.invite, { margin: 4, scale: 5 }).catch(() => undefined) : undefined
    process.stdout.write(JSON.stringify({ id, snapshot, qr }) + "\n")
  } catch (cause) {
    if (!engine) process.exit(1)
    const error = cause instanceof Error && /^[a-z_]{1,64}$/.test(cause.message) ? cause.message : "pm_operation_failed"
    process.stdout.write(JSON.stringify({ id, error }) + "\n")
  }
}
stop()
