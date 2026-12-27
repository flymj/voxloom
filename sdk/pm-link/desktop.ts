import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { join, isAbsolute } from "node:path"
import type { Command, Role, Snapshot, WireCommand, WireSnapshot } from "./contracts"

interface Options {
  home: string
  role: Role
  resources: string
  packaged: boolean
  helperPath?: string
  clipboard: { writeText(value: string): void | Promise<void>; readText(): string | Promise<string> }
  beforeSpawn?: () => void
  showInvitationQr?: (png: string) => void
  legacy?: { enabled: boolean; url?: string; certPin?: string }
}

// Node/Electron-only bridge. A dedicated helper owns the key and sockets.
export function createPmDesktop(options: Options) {
  let child: ChildProcessWithoutNullStreams | undefined
  let seq = 0
  let closed = false
  const pending = new Map<number, { resolve: (value: { snapshot: WireSnapshot; qr?: string }) => void; reject: (err: Error) => void }>()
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
        const { id, snapshot, qr, error } = JSON.parse(line)
        const request = pending.get(id)
        if (!request) return
        pending.delete(id)
        if (error) request.reject(new Error(error))
        else request.resolve({ snapshot, qr })
      } catch { reset(proc) }
    })
    proc.stdin.write(JSON.stringify({ home: options.home, role: options.role, legacy: options.legacy }) + "\n")
    return proc
  }
  async function request(command: WireCommand) {
    if (closed || pending.size >= 32) throw new Error("pm_helper_unavailable")
    const packet = JSON.stringify({ id: ++seq, command })
    if (Buffer.byteLength(packet) > 32768) throw new Error("pm_command_too_large")
    const proc = child ?? start()
    const n = seq
    return new Promise<{snapshot: WireSnapshot; qr?: string}>((resolve, reject) => {
      const timer = setTimeout(() => reset(proc), 30000)
      pending.set(n, {
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: err => { clearTimeout(timer); reject(err) },
      })
      proc.stdin.write(packet + "\n")
    })
  }
  async function call(command: Command): Promise<Snapshot> {
    const internal: WireCommand = command.op === "import"
      ? { op: "import", invite: (await options.clipboard.readText()).trim() }
      : command.op === "copyIdentity" ? { op: "status" } : command
    const { snapshot, qr } = await request(internal)
    const { invite, engineId, publicKey, network, ...safe } = snapshot
    if (command.op === "export" && invite) {
      await options.clipboard.writeText(invite)
      if (qr) options.showInvitationQr?.(qr)
    }
    if (command.op === "copyIdentity") await options.clipboard.writeText(JSON.stringify({ engineId, publicKey }))
    return { ...safe, network: { mode: network.mode } }
  }
  // Restore an existing export even if its PM sheet hasn't been opened since restart.
  void call({ op: "status" }).catch(() => {})
  return { call, close() { closed = true; if (child) reset(child) } }
}
