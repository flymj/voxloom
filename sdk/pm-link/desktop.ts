import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { join, isAbsolute } from "node:path"
import type { Command, ExecutionJob, ExecutionResult, Role, Snapshot, WireCommand, WireSnapshot } from "./contracts"
import { networkView } from "./contracts"

interface Options {
  home: string
  role: Role
  resources: string
  packaged: boolean
  helperPath?: string
  clipboard: { writeText(value: string): void | Promise<void>; readText(): string | Promise<string> }
  execute?: (job: ExecutionJob, authorized: () => boolean) => Promise<ExecutionResult>
  beforeSpawn?: () => void
  showInvitationQr?: (png: string) => void
  onRevoked?: (event: { contactId?: string; taskId?: string; all?: boolean }) => void
  legacy?: { enabled: boolean; url?: string; certPin?: string }
}

// Node/Electron-only bridge. A dedicated helper owns the key and sockets.
export function createPmDesktop(options: Options) {
  let child: ChildProcessWithoutNullStreams | undefined
  let seq = 0
  let closed = false
  type Response = { snapshot: WireSnapshot; qr?: string; jobs?: ExecutionJob[] }
  const pending = new Map<number, { resolve: (value: Response) => void; reject: (err: Error) => void }>()
  function reset(proc: ChildProcessWithoutNullStreams) {
    if (proc !== child) return
    child = undefined
    for (const request of pending.values()) request.reject(new Error("pm_helper_stopped"))
    pending.clear()
    proc.kill()
  }
  function start() {
    if (!options.packaged && (!options.helperPath || !isAbsolute(options.helperPath))) throw new Error("pm_helper_path")
    options.beforeSpawn?.()
    const proc = spawn(options.packaged ? join(options.resources, "pm-link") : "bun",
      options.packaged ? [] : [options.helperPath!], {
        stdio: "pipe",
        env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
      })
    child = proc
    proc.stderr.resume()
    proc.once("exit", () => reset(proc))
    proc.once("error", () => reset(proc))
    proc.stdin.on("error", () => reset(proc))
    createInterface({ input: proc.stdout }).on("line", line => {
      if (proc !== child) return
      try {
        const { id, snapshot, qr, error, jobs } = JSON.parse(line)
        const request = pending.get(id)
        if (!request) return
        pending.delete(id)
        if (error) request.reject(new Error(error))
        else request.resolve({ snapshot, qr, jobs })
      } catch { reset(proc) }
    })
    proc.stdin.write(JSON.stringify({ home: options.home, role: options.role, legacy: options.legacy }) + "\n")
    return proc
  }
  function request(command: WireCommand) { return exchange({ command }) }
  async function exchange(body: { command: WireCommand } | { op: "jobs" } | { op: "settle"; taskId: string; result: ExecutionResult }) {
    if (closed || pending.size >= 32) throw new Error("pm_helper_unavailable")
    const packet = JSON.stringify({ id: ++seq, ...body })
    if (Buffer.byteLength(packet) > ("command" in body ? 32768 : 2 * 1024 * 1024)) throw new Error("pm_command_too_large")
    const proc = child ?? start()
    const n = seq
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => reset(proc), 30000)
      pending.set(n, {
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: err => { clearTimeout(timer); reject(err) },
      })
      proc.stdin.write(packet + "\n")
    })
  }
  const running = new Map<string, { valid: boolean; contactId: string; cancel: boolean }>()
  const stalled = new Set<string>()
  let reading = false
  let offset = 0
  async function pump() {
    if (closed || reading || !options.execute) return
    reading = true
    try {
      const jobs = (await exchange({op:"jobs"})).jobs ?? []
      if (closed) return
      for (const [id, item] of running) if (!jobs.some(j => j.taskId === id && j.cancel === item.cancel)) item.valid = false
      for (const id of stalled) if (!jobs.some(j => j.taskId === id)) stalled.delete(id)
      if (!jobs.length) return
      // A waiting task cannot starve subsequent tasks.
      offset %= jobs.length
      const batch = [...jobs.slice(offset), ...jobs.slice(0,offset)]
      for (const job of batch) {
        if (running.size >= 4) break
        const {taskId,contactId,cancel} = job
        if (running.has(taskId)) continue
        const current = {valid:true,contactId,cancel}
        running.set(taskId,current)
        offset++
        const valid = () => !closed && current.valid
        void Promise.resolve().then(() => options.execute!(job, valid)).then(async result => {
          if (valid()) await exchange({op:"settle",taskId,result})
          stalled.delete(taskId)
        }).catch(() => stalled.add(taskId)).finally(() => running.delete(taskId))
      }
    } finally { reading = false }
  }
  const timer = options.role === "aerie" && options.execute ? setInterval(() => void pump().catch(() => {}), 2000) : undefined
  timer?.unref()
  async function call(command: Command): Promise<Snapshot> {
    // Native consent is separate. Never trust a renderer's asserted TypeScript type.
    if (command.op === "delegate") throw new Error("native_confirmation_required")
    if (!["status","sync","export","disable","configure","import","copyIdentity","grant","revoke","send","decide","cancel","stop"].includes(command.op)) throw new Error("unsupported_command")
    for (const [id,item] of running) {
      if (command.op === "disable" || command.op === "revoke" && command.contactId === item.contactId ||
          command.op === "stop" && command.taskId === id) item.valid = false
    }
    if (command.op === "disable") options.onRevoked?.({ all: true })
    else if (command.op === "revoke") options.onRevoked?.({ contactId: command.contactId })
    else if (command.op === "stop") options.onRevoked?.({ taskId: command.taskId })
    const internal: WireCommand = command.op === "import"
      ? { op: "import", invite: (await options.clipboard.readText()).trim() }
      : command.op === "copyIdentity" ? { op: "status" } : command
    const { snapshot, qr } = await request(internal)
    const { invite, engineId, publicKey, network, selectedNetwork, ...safe } = snapshot
    if (command.op === "export" && invite) {
      await options.clipboard.writeText(invite)
      if (qr) options.showInvitationQr?.(qr)
    }
    if (command.op === "copyIdentity") await options.clipboard.writeText(JSON.stringify({ engineId, publicKey }))
    return { ...safe, network: networkView(network, selectedNetwork),
      ...(stalled.size ? {warning:"PM execution paused. Check the original project, local Runtime and model. Retrying automatically."} : {}) }
  }
  async function authorize(grant: Extract<WireCommand,{op:"authorize"}>) {
    if (!options.execute || options.role !== "aerie" || grant.op !== "authorize") throw new Error("not_authorized")
    await request(grant)
    return call({op:"status"})
  }
  // Restore an existing export even if its PM sheet hasn't been opened since restart.
  void call({ op: "status" }).catch(() => {})
  return { call, authorize, close() { closed = true; if (timer) clearInterval(timer); if (child) reset(child) } }
}
