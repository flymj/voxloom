import { Database } from "bun:sqlite"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { chmodSync, mkdirSync } from "node:fs"
import { canonicalJson, loadEngineIdentity, sha256Hex, type EngineIdentity } from "../../src/groups/identity.ts"
import type { TunnelPeer } from "../../src/p2p/relay-client.ts"
import type { AutoChoice, Ceiling, Contact, Network, Role, Snapshot, Task } from "./contracts.ts"
import { initialNetwork, type LegacyNetwork } from "./policy.ts"

export interface Link extends Contact, TunnelPeer { ceiling?: Ceiling; grantVersion?: number; agentId: string; expires: number; proof?: string }
export type Submission = { messageId: string; text: string; contextId: string; taskId?: string }
export interface Work extends Task { pending?: Submission; cancel?: boolean; route?: string }
interface Tables {
  links: Link
  tasks: Work
  executions: { taskId: string; ceiling: Ceiling }
  receipts: { digest: string; taskId: string }
  cancelled: { at: number }
  network: Network
  officialEnabled: { enabled: true }
  autoChoice: { choice: AutoChoice }
  binding: NonNullable<Snapshot["binding"]>
  lastRoute: { route: string }
  instance: { agentId: string; role: Role; engineId: string; publicKey: string }
  invitation: { id: string; expires: number; proofHash: string }
}
export const terminal = (s: Task["state"]) => ["completed", "failed", "cancelled", "rejected"].includes(s)
export function check(test: unknown, reason = "invalid_request"): asserts test {
  if (!test) throw new Error(reason)
}
export function stringValue(value: unknown, max = 4096): string {
  check(typeof value === "string" && value.trim() && value.length <= max && !value.includes("\0"))
  return value
}
export function id(value: unknown): string {
  check(typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value))
  return value
}
export function validateRoute(role: Role, route: string): string {
  if (role === "flybots") check(route === "flybots:inbox", "route_mismatch")
  else {
    const { namespace, workspace, session } = JSON.parse(stringValue(route, 8192))
    check(stringValue(namespace, 512) && stringValue(workspace).startsWith("/") && stringValue(session, 512) &&
      JSON.stringify({ namespace, workspace, session }) === route, "route_mismatch")
  }
  return route
}

// One private DB per app/profile. No Electron renderer or relay opens it.
export class Ledger {
  readonly db: Database
  readonly identity: EngineIdentity
  readonly agentId: string
  constructor(readonly home: string, readonly role: Role, old?: LegacyNetwork) {
    check(role === "aerie" || role === "flybots")
    mkdirSync(home, { recursive: true, mode: 0o700 })
    chmodSync(home, 0o700)
    this.identity = loadEngineIdentity(join(home, "instance-key"))
    const path = join(home, "pm.sqlite")
    this.db = new Database(path, { create: true })
    chmodSync(path, 0o600)
    this.db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;" +
      "CREATE TABLE IF NOT EXISTS records(kind TEXT, k TEXT, value TEXT NOT NULL, PRIMARY KEY(kind,k));" +
      "CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY, at INTEGER, event TEXT, subject TEXT, revision INTEGER, routeHash TEXT)")
    this.agentId = this.atomic(() => {
      const { id: engineId, publicKey } = this.identity
      const previous = this.get("instance")
      if (previous) {
        check(previous.engineId === engineId && previous.publicKey === publicKey && previous.role === role, "identity_mismatch")
        // Only the old implicit default migrates; a known legacy choice and
        // explicitly enabled official setting retain their original mode.
        if (old === undefined && this.get("network")?.mode === "official" && !this.get("officialEnabled")) this.put("network",{mode:"auto"})
        return previous.agentId
      }
      const agentId = "pm_" + randomUUID()
      this.put("instance", { agentId, engineId, publicKey, role })
      const network = initialNetwork(old)
      this.put("network", network)
      if (old !== undefined && network.mode === "official") this.put("officialEnabled",{enabled:true})
      return agentId
    })
  }
  atomic<T>(fn: () => T): T { return this.db.transaction(fn).immediate() }
  get<K extends keyof Tables>(kind: K, key = "-"): Tables[K] | null {
    const row = this.db.query<{value:string},[string,string]>("SELECT value FROM records WHERE kind=? AND k=?").get(kind,key)
    return row ? JSON.parse(row.value) : null
  }
  all<K extends keyof Tables>(kind: K): Tables[K][] {
    return this.db.query<{value:string},[string]>("SELECT value FROM records WHERE kind=? ORDER BY rowid DESC").all(kind).map(row => JSON.parse(row.value))
  }
  put<K extends keyof Tables>(kind: K, value: Tables[K], key = "-") {
    this.db.run("INSERT INTO records VALUES(?,?,?) ON CONFLICT(kind,k) DO UPDATE SET value=excluded.value", [kind,key,JSON.stringify(value)])
  }
  drop(kind: keyof Tables, key = "-") { this.db.run("DELETE FROM records WHERE kind=? AND k=?", [kind,key]) }
  log(event: string, subject: string, rev = 0, route = "") {
    this.db.run("INSERT INTO audit(at,event,subject,revision,routeHash) VALUES(?,?,?,?,?)",
      [Date.now(),event,subject,rev,route ? sha256Hex(route) : ""])
  }
  save(task: Work, event: string) {
    check(task.messages.length <= 128, "history_limit")
    this.put("tasks", task, task.id)
    this.log(event, task.id, task.revision, task.route)
  }
  bound(route: string) {
    const binding = this.get("binding")
    check(binding && binding.route === validateRoute(this.role, route), "route_mismatch")
    return binding
  }
  revoke(link: Link) {
    link.state = "revoked"
    link.grantVersion = (link.grantVersion ?? 0) + 1
    delete link.proof
    this.put("links", link, link.id)
    this.log("revoked", link.id)
    for (const work of this.all("tasks")) {
      if (work.contactId !== link.id || terminal(work.state)) continue
      work.state = "cancelled"
      delete work.pending
      delete work.cancel
      work.revision++
      this.save(work, "access_revoked")
    }
  }
  // Check the original semantic body, never a retry's JSON-RPC id or tunnel id.
  receipt(link: Link, message: Submission): Work | null {
    const seen = this.get("receipts", link.id + "/" + message.messageId)
    if (!seen) return null
    check(seen.digest === sha256Hex(canonicalJson(message)), "message_conflict")
    const work = this.get("tasks", seen.taskId)
    check(work && work.contactId === link.id, "invalid_receipt")
    return work
  }
  record(link: Link, message: Submission, work: Work) {
    this.put("receipts", { digest: sha256Hex(canonicalJson(message)), taskId: work.id }, link.id + "/" + message.messageId)
  }
}
